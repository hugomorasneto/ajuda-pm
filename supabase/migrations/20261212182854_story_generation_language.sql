-- Add generation evidence to the authorized version, without classifying existing data.
alter table public.user_stories
  add column generation_language text check (generation_language in ('pt-BR', 'en')),
  add column generation_notes text,
  add column generation_quality_score smallint check (generation_quality_score between 0 and 100),
  add column generation_quality_version text;

create function public.preserve_story_generation_metadata()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if row(new.generation_language, new.generation_notes, new.generation_quality_score, new.generation_quality_version)
    is distinct from row(old.generation_language, old.generation_notes, old.generation_quality_score, old.generation_quality_version)
  then
    raise exception 'Generation metadata is immutable' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger preserve_story_generation_metadata
before update of generation_language, generation_notes, generation_quality_score, generation_quality_version
on public.user_stories for each row execute function public.preserve_story_generation_metadata();

-- This entry point also makes an Edge deployment fail closed when the migration is absent.
create function public.reserve_story_generation_v2(
  p_user_id uuid, p_request_id uuid, p_fingerprint text, p_project_id uuid,
  p_previous_version_id uuid, p_base_updated_at timestamptz, p_output_language text
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_result jsonb;
  v_base public.user_stories%rowtype;
begin
  if p_output_language is not null and p_output_language not in ('pt-BR', 'en') then
    return jsonb_build_object('code', 'UNSUPPORTED_LANGUAGE');
  end if;
  -- Recheck project access even for replay, without requiring the parent to still exist.
  if not public.can_generate_story_for(p_user_id, p_project_id, null) then
    return jsonb_build_object('code', 'TARGET_UNAVAILABLE');
  end if;
  v_result := public.reserve_story_generation(
    p_user_id, p_request_id, p_fingerprint, p_project_id, p_previous_version_id
  );
  if v_result->>'code' = 'SAVED' then
    if not public.can_generate_story_for(p_user_id, (v_result->'story'->>'project_id')::uuid, null) then
      return jsonb_build_object('code', 'TARGET_UNAVAILABLE');
    end if;
    return v_result;
  end if;
  if v_result->>'code' <> 'RESERVED' or p_previous_version_id is null then
    return v_result;
  end if;
  select * into v_base from public.user_stories
  where id = p_previous_version_id and user_id = p_user_id
    and project_id is not distinct from p_project_id
  for share;
  if not found or (p_output_language is not null and v_base.updated_at is distinct from p_base_updated_at) or
    (v_base.generation_language is not null and v_base.generation_language <> coalesce(p_output_language, 'pt-BR')) then
    perform public.release_story_generation(p_user_id, p_request_id, (v_result->>'attempt_id')::uuid);
    if v_base.id is null then return jsonb_build_object('code', 'TARGET_UNAVAILABLE'); end if;
    if p_output_language is not null and v_base.updated_at is distinct from p_base_updated_at then return jsonb_build_object('code', 'BASE_CHANGED'); end if;
    return jsonb_build_object('code', 'LANGUAGE_MISMATCH');
  end if;
  return v_result || jsonb_build_object('base', jsonb_build_object(
    'title', v_base.title, 'objective', v_base.objective, 'user_story', v_base.user_story,
    'acceptance_criteria', v_base.acceptance_criteria, 'business_rules', v_base.business_rules,
    'gaps', v_base.gaps, 'qa_checklist', v_base.qa_checklist, 'notes', v_base.generation_notes
  ));
end;
$$;

revoke all on function public.reserve_story_generation_v2(uuid, uuid, text, uuid, uuid, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.reserve_story_generation_v2(uuid, uuid, text, uuid, uuid, timestamptz, text)
  to service_role;

create or replace function public.save_story_generation(
  p_user_id uuid, p_request_id uuid, p_attempt_id uuid, p_input jsonb, p_output jsonb
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_project_id uuid := (p_input->>'project_id')::uuid;
  v_previous_version_id uuid := (p_input->>'previous_version_id')::uuid;
  v_group_id uuid;
  v_version integer := 1;
  v_story public.user_stories%rowtype;
  v_usage jsonb;
  v_base public.user_stories%rowtype;
  v_language text := p_output->'generation_meta'->>'output_language';
begin
  perform pg_advisory_xact_lock(hashtextextended('story_generation:' || p_user_id::text, 0));

  -- Lock the reservation through the insert so a concurrent release cannot
  -- remove it between checking the lease and committing the charge.
  perform 1 from public.user_story_generation_requests
  where user_id = p_user_id and request_id = p_request_id and attempt_id = p_attempt_id
    and completed_at is null and lease_until > clock_timestamp()
  for update;
  if not found then
    return jsonb_build_object('code', 'RESERVATION_EXPIRED');
  end if;

  -- Serialize with administrative changes to the account's limit.
  perform 1 from public.profiles where id = p_user_id for share;
  v_usage := public.story_generation_usage_for(p_user_id);
  if (v_usage->>'usage_count')::bigint >= (v_usage->>'effective_limit')::integer then
    return jsonb_build_object('code', 'QUOTA_EXHAUSTED', 'usage', v_usage);
  end if;

  if v_project_id is not null then
    perform 1 from public.project_members
    where project_id = v_project_id and user_id = p_user_id
    for key share;
    if not found then
      return jsonb_build_object('code', 'TARGET_UNAVAILABLE');
    end if;
  end if;
  if v_previous_version_id is not null then
    select * into v_base from public.user_stories
    where id = v_previous_version_id and user_id = p_user_id
      and project_id is not distinct from v_project_id
    for share;
    if not found then
      return jsonb_build_object('code', 'TARGET_UNAVAILABLE');
    end if;
    if v_base.generation_language is not null and v_base.generation_language is distinct from coalesce(v_language, 'pt-BR') then
      return jsonb_build_object('code', 'LANGUAGE_MISMATCH');
    end if;
    if v_language is not null and v_base.updated_at is distinct from (p_input->>'base_updated_at')::timestamptz then
      return jsonb_build_object('code', 'BASE_CHANGED');
    end if;
    v_group_id := v_base.story_group_id;
    select max(version_number) + 1 into v_version from public.user_stories
    where story_group_id = v_group_id and user_id = p_user_id;
  end if;

  insert into public.user_stories (
    user_id, project_id, story_group_id, version_number, previous_version_id,
    regeneration_instruction, input_context, input_requirements, title, objective,
    user_story, acceptance_criteria, business_rules, gaps, qa_checklist,
    generation_language, generation_notes, generation_quality_score, generation_quality_version
  ) values (
    p_user_id, v_project_id, coalesce(v_group_id, gen_random_uuid()), v_version,
    v_previous_version_id, p_input->>'regeneration_instruction', p_input->>'input_context',
    p_input->>'input_requirements', p_output->>'title', p_output->>'objective',
    p_output->>'user_story', p_output->>'acceptance_criteria', p_output->>'business_rules',
    p_output->>'gaps', p_output->>'qa_checklist',
    v_language, case when v_language is not null then nullif(p_output->>'notes', '') end,
    case when v_language is not null then (p_output->'generation_meta'->>'quality_score')::smallint end,
    case when v_language is not null then p_output->'generation_meta'->>'quality_version' end
  ) returning * into v_story;

  update public.user_story_generation_requests
  set story_id = v_story.id, completed_at = v_story.created_at, attempt_id = null,
      lease_until = null, generation_meta = p_output->'generation_meta'
  where user_id = p_user_id and request_id = p_request_id;
  return jsonb_build_object('code', 'SAVED', 'story', to_jsonb(v_story));
end;
$$;
