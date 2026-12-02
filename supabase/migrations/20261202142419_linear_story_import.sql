begin;

create schema if not exists story_import_private;
revoke all on schema story_import_private from public, anon, authenticated;
grant usage on schema story_import_private to authenticated;

alter table public.user_stories add column import_source jsonb;
grant update (title, user_story, acceptance_criteria) on public.user_stories to authenticated;

create policy imported_stories_require_project_membership on public.user_stories
as restrictive for select to authenticated
using (import_source is null or (project_id is not null and public.is_project_member(project_id)));

create table story_import_private.origins (
  project_id uuid not null references public.projects(id) on delete cascade,
  provider text not null,
  origin_scope text not null,
  primary key (project_id, provider)
);

create table story_import_private.identities (
  project_id uuid not null references public.projects(id) on delete cascade,
  provider text not null,
  origin_scope text not null,
  external_id text not null,
  story_group_id uuid not null unique,
  primary key (project_id, provider, origin_scope, external_id)
);

create table story_import_private.receipts (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  provider text not null,
  origin_scope text not null,
  created_at timestamptz not null default now(),
  request_hash bytea not null,
  results jsonb not null
);

create index linear_import_identity_by_card
on story_import_private.identities (project_id, provider, external_id);

alter table story_import_private.origins enable row level security;
alter table story_import_private.identities enable row level security;
alter table story_import_private.receipts enable row level security;
revoke all on all tables in schema story_import_private from public, anon, authenticated;

-- Recheck the current version after waiting for a concurrent import. The lock
-- coordinates writes that otherwise start from different versions of a group.
create function story_import_private.lock_current_story(p_project_id uuid, p_group_id uuid)
returns public.user_stories
language plpgsql
set search_path = ''
as $$
declare
  v_story public.user_stories%rowtype;
begin
  loop
    select * into v_story from public.user_stories
    where project_id = p_project_id and story_group_id = p_group_id
    order by version_number desc, created_at desc, id desc limit 1
    for no key update;
    exit when not found or v_story.id = (select id from public.user_stories
      where project_id = p_project_id and story_group_id = p_group_id
      order by version_number desc, created_at desc, id desc limit 1);
  end loop;
  return v_story;
end;
$$;

-- Match Markdown headings outside fenced code. The offsets point into the
-- original text, including CRLF, blank lines and nested Markdown.
create function story_import_private.linear_sections(p_description text)
returns jsonb
language plpgsql immutable
set search_path = ''
as $$
declare
  v_line text[];
  v_heading text[];
  v_marker text;
  v_fence text;
  v_setext text;
  v_level integer;
  v_title text;
  v_start integer;
  v_address integer := 1;
  v_paragraph_start integer;
  v_paragraph_title text;
  v_headings jsonb[] := '{}';
  v_result jsonb;
begin
  for v_line in
    select regexp_matches(p_description, $rx$([^\r\n]*)(\r\n|\r|\n|$)$rx$, 'g')
  loop
    v_level := null;
    v_marker := substring(v_line[1] from '^ {0,3}(`{3,}|~{3,})');
    if v_fence is not null then
      if left(v_marker, 1) = left(v_fence, 1) and length(v_marker) >= length(v_fence)
        and substr(ltrim(v_line[1]), length(v_marker) + 1) ~ '^[[:blank:]]*$' then
        v_fence := null;
      end if;
    elsif v_marker is not null then
      v_fence := v_marker;
      v_paragraph_start := null;
    else
      v_heading := regexp_match(v_line[1], '^ {0,3}(#{1,6})([[:blank:]]+(.*)|$)');
      v_setext := substring(v_line[1] from '^ {0,3}(=+|-+)[[:blank:]]*$');
      if v_heading is not null then
        v_level := length(v_heading[1]);
        v_start := v_address;
        v_title := regexp_replace(coalesce(v_heading[3], ''), '[[:blank:]]+#+[[:blank:]]*$', '');
        v_paragraph_start := null;
      elsif v_setext is not null and v_paragraph_start is not null then
        v_level := case when left(v_setext, 1) = '=' then 1 else 2 end;
        v_start := v_paragraph_start;
        v_title := v_paragraph_title;
        v_paragraph_start := null;
      elsif v_line[1] ~ $rx$^[[:blank:]]*$|^ {4}|^\t|^ {0,3}(>|<|[-+*][[:blank:]]|[0-9]{1,9}[.)][[:blank:]]|([-*_][[:blank:]]*){3,})$rx$ then
        v_paragraph_start := null;
      elsif v_paragraph_start is null then
        v_paragraph_start := v_address;
        v_paragraph_title := v_line[1];
      else
        v_paragraph_title := null;
      end if;
    end if;
    if v_level is not null then
      v_headings := array_append(v_headings, jsonb_build_object(
        'level', v_level, 'start', v_start, 'body', v_address + length(v_line[1] || v_line[2]),
        'label', lower(rtrim(btrim(v_title, E' \t'), ':'))
      ));
    end if;
    v_address := v_address + length(v_line[1] || v_line[2]);
  end loop;

  with headings as (
    select item.ordinality, item.value, (item.value->>'level')::integer as level,
      case item.value->>'label'
        when 'contexto' then 'input_context'
        when 'context' then 'input_context'
        when 'história' then 'user_story'
        when 'história de usuário' then 'user_story'
        when 'story' then 'user_story'
        when 'user story' then 'user_story'
        when 'objetivo' then 'objective'
        when 'objective' then 'objective'
        when 'regras de negócio' then 'business_rules'
        when 'regras' then 'business_rules'
        when 'business rules' then 'business_rules'
        when 'rules' then 'business_rules'
        when 'requisitos' then 'input_requirements'
        when 'requirements' then 'input_requirements'
        when 'critérios de aceite' then 'acceptance_criteria'
        when 'checklist de critérios de aceite' then 'acceptance_criteria'
        when 'acceptance criteria' then 'acceptance_criteria'
        when 'acceptance criteria checklist' then 'acceptance_criteria'
      end as field
    from unnest(v_headings) with ordinality as item(value, ordinality)
  ), bounded as (
    select *,
      min((value->>'start')::integer) filter (where level = 1) over next_headings as next1,
      min((value->>'start')::integer) filter (where level = 2) over next_headings as next2,
      min((value->>'start')::integer) filter (where level = 3) over next_headings as next3,
      min((value->>'start')::integer) filter (where level = 4) over next_headings as next4,
      min((value->>'start')::integer) filter (where level = 5) over next_headings as next5,
      min((value->>'start')::integer) filter (where level = 6) over next_headings as next6
    from headings
    window next_headings as (order by ordinality desc rows between unbounded preceding and 1 preceding)
  ), bodies as (
    select heading.field, substr(p_description, (heading.value->>'body')::integer,
      least(v_address, next1, case when level >= 2 then next2 end, case when level >= 3 then next3 end,
        case when level >= 4 then next4 end, case when level >= 5 then next5 end, case when level >= 6 then next6 end)
        - (heading.value->>'body')::integer) as body
    from bounded heading
    where heading.field is not null
  ), matches as (
    select field, count(*) as count, min(body) as body from bodies group by field
  )
  select jsonb_build_object(
    'fields', coalesce(jsonb_object_agg(field, body) filter (where count = 1), '{}'),
    'ambiguous', coalesce(jsonb_agg(field order by field) filter (where count > 1), '[]')
  ) into v_result
  from matches;
  return v_result;
end;
$$;

create function story_import_private.linear_row(p_row jsonb, p_scope text)
returns jsonb
language plpgsql immutable
set search_path = ''
as $$
declare
  v_id text := upper(btrim(p_row->>'id'));
  v_title text := coalesce(p_row->>'title', '');
  v_description text := coalesce(p_row->>'description', '');
  v_status text := lower(btrim(coalesce(p_row->>'status', '')));
  v_url text := nullif(btrim(p_row->>'url'), '');
  v_issues text[] := '{}';
  v_result text := 'new';
  v_sections jsonb;
begin
  if v_id is null or v_id !~ '^[A-Z0-9_]{1,50}-[0-9]{1,20}$|^[A-F0-9]{8}(-[A-F0-9]{4}){3}-[A-F0-9]{12}$' then
    v_id := null;
    v_issues := array_append(v_issues, 'invalid_id');
  end if;
  if v_title !~ '[^[:space:]]' then
    v_issues := array_append(v_issues, 'missing_title');
  end if;
  if v_id is null or 'missing_title' = any(v_issues) then
    v_result := 'incomplete';
  elsif v_status in ('cancelado', 'cancelada', 'canceled', 'cancelled') then
    v_result := 'canceled';
  end if;
  if v_status not in ('pronto para planning', 'cancelado', 'cancelada', 'canceled', 'cancelled') then
    v_issues := array_append(v_issues, 'unknown_status');
  end if;
  if coalesce(p_row->>'team', '') !~ '[^[:space:]]' then
    v_issues := array_append(v_issues, 'missing_team');
  end if;
  if v_description !~ '[^[:space:]]' then
    v_issues := array_append(v_issues, 'missing_description');
  end if;
  if v_url is not null and (v_id is null or v_url !~ (
    '^https://linear[.]app/' || p_scope || '/issue/' || v_id || '(/([a-zA-Z0-9_~-]|%[0-9A-Fa-f]{2})+)?/?$'
  ) or v_url ~* '%(2e|2f|5c)') then
    v_url := null;
    v_issues := array_append(v_issues, 'invalid_url');
  end if;

  v_sections := story_import_private.linear_sections(v_description);
  if coalesce(v_sections->'fields'->>'acceptance_criteria', '') !~ '[^[:space:]]' then
    v_issues := array_append(v_issues, 'missing_criteria');
  end if;
  if not (v_sections->'fields' ? 'user_story') then
    v_issues := array_append(v_issues, 'description_as_story');
  end if;
  return jsonb_build_object(
    'state', v_result,
    'warnings', to_jsonb(v_issues),
    'destination', case when v_status = 'pronto para planning' then 'ready_for_estimation' else 'created' end,
    'fields', v_sections->'fields',
    'ambiguous', v_sections->'ambiguous',
    'source', jsonb_strip_nulls(jsonb_build_object(
      'provider', 'linear', 'scope', p_scope, 'id', v_id, 'title', v_title,
      'description', v_description, 'status', p_row->>'status', 'team', p_row->>'team',
      'project_id', p_row->>'project_id', 'project', p_row->>'project',
      'labels', p_row->>'labels', 'cycle_number', p_row->>'cycle_number', 'cycle_name', p_row->>'cycle_name',
      'parent', p_row->>'parent', 'url', v_url
    ))
  );
end;
$$;

create function story_import_private.linear_origin(p_project_id uuid)
returns text
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not public.can_manage_project(p_project_id) then
    raise exception 'IMPORT_FORBIDDEN' using errcode = '42501';
  end if;
  return (select origin_scope from story_import_private.origins
    where project_id = p_project_id and provider = 'linear');
end;
$$;

create function public.get_linear_story_import_origin(p_project_id uuid)
returns text
language sql stable security invoker
set search_path = ''
as $$ select story_import_private.linear_origin(p_project_id); $$;

-- The same row validation and classification serve both preview and commit.
-- A null request ID is a read-only preview. An ID is reused on transport retries.
create function story_import_private.linear_batch(
  p_project_id uuid, p_scope text, p_rows jsonb, p_request_id uuid,
  p_expected_scope text, p_updates jsonb, p_include_canceled boolean
)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_scope text := lower(btrim(p_scope));
  v_hash bytea;
  v_saved_scope text;
  v_commit boolean := p_request_id is not null;
  v_receipt story_import_private.receipts%rowtype;
  v_row record;
  v_group uuid;
  v_latest public.user_stories%rowtype;
  v_previous public.user_stories%rowtype;
  v_item jsonb;
  v_source jsonb;
  v_fields jsonb;
  v_previous_fields jsonb;
  v_id text;
  v_state text;
  v_destination text;
  v_column text;
  v_column_default boolean;
  v_token text;
  v_requested text;
  v_can_replace boolean;
  v_local_edit boolean;
  v_wrote_story boolean := false;
  v_results jsonb[] := '{}';
begin
  v_saved_scope := story_import_private.linear_origin(p_project_id);
  if v_scope is null or v_scope !~ '^[a-z0-9][a-z0-9-]{0,79}$'
    or jsonb_typeof(p_rows) is distinct from 'array'
    or jsonb_typeof(p_updates) is distinct from 'object' then
    raise exception 'INVALID_IMPORT_BATCH' using errcode = '22023';
  end if;
  if jsonb_array_length(p_rows) not between 1 and 2000
    or octet_length(p_rows::text) > 12582912
    or exists (select 1 from jsonb_array_elements(p_rows) row where jsonb_typeof(row) <> 'object') then
    raise exception 'INVALID_IMPORT_BATCH' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_rows) row cross join lateral jsonb_each(row) field
    where field.key not in ('id', 'title', 'description', 'team', 'status', 'project_id', 'project',
      'labels', 'cycle_number', 'cycle_name', 'parent', 'url') or jsonb_typeof(field.value) <> 'string'
  ) or exists (
    select 1 from jsonb_each(p_updates) choice
    where not (case when choice.key ~ '^[1-9][0-9]{0,3}$'
      then choice.key::integer <= jsonb_array_length(p_rows) else false end)
      or jsonb_typeof(choice.value) <> 'string' or (choice.value #>> '{}') !~ '^[0-9a-f]{64}$'
  ) then
    raise exception 'INVALID_IMPORT_BATCH' using errcode = '22023';
  end if;

  if v_commit then
    v_hash := sha256(convert_to(jsonb_build_array(v_scope, p_rows, p_expected_scope, p_updates, p_include_canceled)::text, 'UTF8'));
    perform pg_advisory_xact_lock(hashtextextended('linear_import:' || p_project_id::text, 0));
    v_saved_scope := story_import_private.linear_origin(p_project_id);
    select * into v_receipt from story_import_private.receipts where id = p_request_id;
    if found then
      if v_receipt.project_id <> p_project_id or v_receipt.user_id is distinct from v_actor
        or v_receipt.request_hash <> v_hash then
        raise exception 'IMPORT_REQUEST_CONFLICT' using errcode = '22023';
      end if;
      return jsonb_build_object('rows', v_receipt.results, 'receipt_id', v_receipt.id, 'created_at', v_receipt.created_at);
    end if;
    if v_saved_scope is distinct from p_expected_scope and v_saved_scope is distinct from v_scope then
      raise exception 'IMPORT_ORIGIN_CHANGED' using errcode = '40001';
    end if;
    -- Use the existing author's generation lock before locking a current version.
    perform pg_advisory_xact_lock(hashtextextended('story_generation:' || v_actor::text, 0));
  end if;

  for v_row in
    with mapped as (
      select item.ordinality, story_import_private.linear_row(item.value, v_scope) as data
      from jsonb_array_elements(p_rows) with ordinality item
    )
    select *, count(*) over (partition by data->'source'->>'id') as occurrences
    from mapped
    order by ordinality
  loop
    v_item := v_row.data;
    v_source := v_item->'source';
    v_fields := v_item->'fields';
    v_state := v_item->>'state';
    v_id := v_source->>'id';
    v_destination := v_item->>'destination';
    v_token := null;
    v_can_replace := false;
    v_local_edit := false;
    v_column := null;
    v_column_default := null;

    if v_id is not null and v_row.occurrences > 1 then
      v_state := 'duplicate';
    elsif v_state = 'canceled' and p_include_canceled then
      v_state := 'new';
      v_item := jsonb_set(v_item, '{warnings}', (v_item->'warnings') || '"canceled_source"'::jsonb);
    end if;
    if v_state = 'new' then
      select story_group_id into v_group from story_import_private.identities
      where project_id = p_project_id and provider = 'linear' and origin_scope = v_scope and external_id = v_id;
      if found then
        select * into v_latest from public.user_stories
        where project_id = p_project_id and story_group_id = v_group
        order by version_number desc, created_at desc, id desc limit 1;
        if v_commit and v_latest.user_id = v_actor and p_updates ? v_row.ordinality::text then
          v_latest := story_import_private.lock_current_story(p_project_id, v_group);
        end if;
        select * into v_previous from public.user_stories
        where project_id = p_project_id and story_group_id = v_group and import_source is not null
        order by version_number desc, created_at desc, id desc limit 1;

        if v_latest.id is null or v_previous.id is null then
          v_state := 'unavailable';
        else
          v_source := v_previous.import_source || v_source;
          v_state := case when v_previous.import_source = v_source then 'already' else 'changed' end;
          v_destination := v_latest.estimation_status;
          select col.name, col.is_default into v_column, v_column_default
          from public.project_kanban_story_positions pos
          join public.project_kanban_columns col on col.id = pos.column_id
          where pos.project_id = p_project_id and pos.story_group_key = v_group;
          v_can_replace := v_state = 'changed' and v_latest.user_id = v_actor;
          if v_can_replace then
            v_token := encode(sha256(convert_to(jsonb_build_array(to_jsonb(v_latest), v_source)::text, 'UTF8')), 'hex');
            v_previous_fields := story_import_private.linear_sections(v_previous.import_source->>'description')->'fields';
            v_local_edit := v_latest.id <> v_previous.id or
              row(v_latest.title, v_latest.input_context, v_latest.input_requirements, v_latest.user_story,
                  v_latest.objective, v_latest.business_rules, v_latest.acceptance_criteria)
              is distinct from
              row(v_previous.import_source->>'title',
                  coalesce(v_previous_fields->>'input_context', ''), coalesce(v_previous_fields->>'input_requirements', ''),
                  coalesce(v_previous_fields->>'user_story', v_previous.import_source->>'description'),
                  v_previous_fields->>'objective', v_previous_fields->>'business_rules',
                  v_previous_fields->>'acceptance_criteria');
          end if;
        end if;
      elsif exists (
        select 1 from story_import_private.identities where project_id = p_project_id
          and provider = 'linear' and external_id = v_id
      ) then
        -- A different typed scope for an existing ID merits manual review.
        v_state := 'scope_conflict';
      end if;
    end if;

    if v_state in ('new', 'already', 'changed') and v_column is null then
      select col.name, col.is_default into v_column, v_column_default
      from public.project_kanban_columns col
      where col.project_id = p_project_id and col.is_default and col.status_base = v_destination;
    end if;

    v_requested := p_updates->>v_row.ordinality::text;
    if v_commit and v_requested is not null and (not v_can_replace or v_token is distinct from v_requested) then
      raise exception 'IMPORT_VERSION_CHANGED' using errcode = '40001';
    end if;

    if v_commit and (v_state = 'new' or v_requested is not null) then
      if v_state = 'new' then
        v_group := gen_random_uuid();
        insert into story_import_private.identities values (p_project_id, 'linear', v_scope, v_id, v_group);
      end if;
      insert into public.user_stories (
        project_id, user_id, story_group_id, version_number, previous_version_id, status,
        estimation_status, import_source, title, input_context, input_requirements, objective,
        user_story, acceptance_criteria, business_rules, gaps, qa_checklist
      ) values (
        p_project_id, v_actor, v_group,
        case when v_state = 'new' then 1 else v_latest.version_number + 1 end,
        case when v_state = 'changed' then v_latest.id end,
        case when v_state = 'new' then 'reviewed' else v_latest.status end,
        v_destination, v_source, v_source->>'title',
        coalesce(v_fields->>'input_context', ''), coalesce(v_fields->>'input_requirements', ''),
        v_fields->>'objective', coalesce(v_fields->>'user_story', v_source->>'description'),
        v_fields->>'acceptance_criteria', v_fields->>'business_rules',
        case when v_state = 'changed' then v_latest.gaps end,
        case when v_state = 'changed' then v_latest.qa_checklist end
      );
      v_state := case when v_state = 'new' then 'imported' else 'updated' end;
      v_wrote_story := true;
    end if;

    if v_commit then
      v_results := array_append(v_results, jsonb_build_object(
        'row', v_row.ordinality, 'id', v_id, 'state', v_state));
    else
      v_results := array_append(v_results, v_item || jsonb_build_object(
        'row', v_row.ordinality, 'state', v_state, 'destination', v_destination,
        'source', v_source,
        'column', v_column, 'column_default', v_column_default,
        'token', v_token, 'local_edit', v_local_edit,
        'previous', case when v_state = 'changed' then v_previous.import_source end,
        'current', case when v_local_edit then jsonb_build_object(
          'title', v_latest.title, 'user_story', v_latest.user_story, 'acceptance_criteria', v_latest.acceptance_criteria,
          'input_context', v_latest.input_context, 'input_requirements', v_latest.input_requirements,
          'objective', v_latest.objective, 'business_rules', v_latest.business_rules
        ) end
      ));
    end if;
  end loop;

  if v_commit then
    if v_wrote_story then
      insert into story_import_private.origins values (p_project_id, 'linear', v_scope)
      on conflict (project_id, provider) do update set origin_scope = excluded.origin_scope
      where origins.origin_scope is distinct from excluded.origin_scope;
    end if;
    insert into story_import_private.receipts (id, project_id, user_id, provider, origin_scope, request_hash, results)
    values (p_request_id, p_project_id, v_actor, 'linear', v_scope, v_hash, to_jsonb(v_results))
    returning * into v_receipt;
    return jsonb_build_object('rows', v_results, 'receipt_id', v_receipt.id, 'created_at', v_receipt.created_at);
  end if;
  return jsonb_build_object('rows', v_results, 'saved_scope', v_saved_scope);
end;
$$;

create function public.linear_story_import_batch(
  p_project_id uuid, p_scope text, p_rows jsonb, p_request_id uuid default null,
  p_expected_scope text default null, p_updates jsonb default '{}', p_include_canceled boolean default false
)
returns jsonb
language sql security invoker
set search_path = ''
as $$
  select story_import_private.linear_batch(
    p_project_id, p_scope, p_rows, p_request_id, p_expected_scope, p_updates, p_include_canceled
  );
$$;

revoke all on all functions in schema story_import_private from public, anon, authenticated;
revoke all on function public.get_linear_story_import_origin(uuid) from public, anon, authenticated;
revoke all on function public.linear_story_import_batch(uuid, text, jsonb, uuid, text, jsonb, boolean) from public, anon, authenticated;
grant execute on function story_import_private.linear_origin(uuid) to authenticated;
grant execute on function story_import_private.linear_batch(uuid, text, jsonb, uuid, text, jsonb, boolean) to authenticated;
grant execute on function public.get_linear_story_import_origin(uuid) to authenticated;
grant execute on function public.linear_story_import_batch(uuid, text, jsonb, uuid, text, jsonb, boolean) to authenticated;

create function story_import_private.guard_imported_story_edit()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  if old.import_source is distinct from new.import_source then
    raise exception 'IMMUTABLE_IMPORT_SOURCE' using errcode = '42501';
  end if;
  if not exists (select 1 from story_import_private.identities where story_group_id = old.story_group_id) then
    return new;
  end if;
  if row(new.story_group_id, new.user_id, new.version_number, new.previous_version_id)
    is distinct from row(old.story_group_id, old.user_id, old.version_number, old.previous_version_id)
    or (old.project_id is distinct from new.project_id and
        exists (select 1 from public.projects where id = old.project_id)) then
    raise exception 'IMMUTABLE_IMPORT_IDENTITY' using errcode = '42501';
  end if;
  if row(new.title, new.user_story, new.acceptance_criteria, new.input_context, new.input_requirements,
          new.objective, new.business_rules, new.gaps, new.qa_checklist)
    is distinct from
     row(old.title, old.user_story, old.acceptance_criteria, old.input_context, old.input_requirements,
          old.objective, old.business_rules, old.gaps, old.qa_checklist)
    and exists (select 1 from public.user_stories
      where story_group_id = old.story_group_id and version_number > old.version_number) then
    raise exception 'IMPORT_VERSION_CHANGED' using errcode = '40001';
  end if;
  return new;
end;
$$;

create trigger guard_imported_story_edit
before update on public.user_stories
for each row execute function story_import_private.guard_imported_story_edit();

create function story_import_private.guard_imported_planning_selection()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_story public.user_stories%rowtype;
begin
  select story.* into v_story
  from public.user_stories story
  join story_import_private.identities source on source.story_group_id = story.story_group_id
  where story.id = new.user_story_id
  for no key update of story;
  if not found then return new; end if;

  if v_story.estimation_status is distinct from 'ready_for_estimation'
    or exists (select 1 from public.user_stories
      where project_id = v_story.project_id and story_group_id = v_story.story_group_id
        and version_number > v_story.version_number)
    or exists (
      select 1 from public.planning_poker_session_stories item
      join public.user_stories story on story.id = item.user_story_id
      join public.planning_poker_sessions session on session.id = item.session_id
      where story.story_group_id = v_story.story_group_id
        and story.project_id = v_story.project_id and item.status in ('pending', 'voting')
        and session.status in ('draft', 'active', 'voting', 'revealed')
    ) then
    raise exception 'IMPORT_PLANNING_SELECTION_CHANGED' using errcode = '40001';
  end if;
  return new;
end;
$$;

create trigger guard_imported_planning_selection
before insert on public.planning_poker_session_stories
for each row execute function story_import_private.guard_imported_planning_selection();

-- A vote stays attached to the version selected for the round. If a newer
-- version appeared meanwhile, carry its completed estimation status forward.
create function story_import_private.sync_imported_estimation()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_original public.user_stories%rowtype;
  v_current public.user_stories%rowtype;
begin
  select story.* into v_original
  from public.user_stories story
  join story_import_private.identities source on source.story_group_id = story.story_group_id
  where story.id = new.user_story_id;
  if not found then return new; end if;

  v_current := story_import_private.lock_current_story(v_original.project_id, v_original.story_group_id);
  if v_current.id <> v_original.id then
    update public.user_stories set estimation_status = 'estimated'
    where id = v_current.id and estimation_status <> 'estimated';
  end if;
  return new;
end;
$$;

create trigger sync_imported_estimation
after update of status on public.planning_poker_session_stories
for each row when (new.status = 'estimated' and old.status is distinct from new.status)
execute function story_import_private.sync_imported_estimation();

revoke all on function story_import_private.guard_imported_story_edit() from public, anon, authenticated;
revoke all on function story_import_private.guard_imported_planning_selection() from public, anon, authenticated;
revoke all on function story_import_private.sync_imported_estimation() from public, anon, authenticated;

create or replace function public.move_project_kanban_story(
  p_project_id uuid,
  p_story_id uuid,
  p_column_id uuid,
  p_position integer default null
)
returns setof public.user_stories
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_column public.project_kanban_columns%rowtype;
  v_story public.user_stories%rowtype;
  v_latest_story public.user_stories%rowtype;
  v_story_group_key uuid;
  v_position integer := coalesce(p_position, 0);
begin
  if not public.project_kanban_can_move(p_project_id) then
    raise exception 'Apenas membros ativos do projeto podem mover histórias no Kanban.';
  end if;

  select * into v_column
  from public.project_kanban_columns
  where id = p_column_id
    and project_id = p_project_id;

  if not found then
    raise exception 'Coluna não encontrada neste projeto.';
  end if;

  select * into v_story
  from public.user_stories
  where id = p_story_id
    and project_id = p_project_id;

  if not found then
    raise exception 'História não encontrada neste projeto.';
  end if;

  v_story_group_key := coalesce(v_story.story_group_id, v_story.id);

  v_latest_story := story_import_private.lock_current_story(p_project_id, v_story_group_key);

  insert into public.project_kanban_story_positions (project_id, story_group_key, column_id, position)
  values (p_project_id, v_story_group_key, p_column_id, v_position)
  on conflict on constraint project_kanban_story_positions_pkey do update
    set column_id = excluded.column_id,
        position = excluded.position;

  return query
    update public.user_stories
    set estimation_status = v_column.status_base
    where id = v_latest_story.id
    returning *;
end;
$$;

-- Choose the current version before applying the estimation filter.
drop function public.search_user_story_groups(uuid, text, timestamptz, text, text, integer, integer, text, uuid);

create or replace function public.search_user_story_groups(
  p_user_id uuid,
  p_search text default null,
  p_since timestamptz default null,
  p_status text default null,
  p_estimation_status text default null,
  p_limit integer default 10,
  p_offset integer default 0,
  p_project_filter text default 'all',
  p_project_id uuid default null
)
returns table (
  id uuid,
  user_id uuid,
  story_group_id uuid,
  version_number integer,
  previous_version_id uuid,
  regeneration_instruction text,
  title text,
  created_at timestamptz,
  input_context text,
  input_requirements text,
  objective text,
  user_story text,
  acceptance_criteria text,
  business_rules text,
  gaps text,
  qa_checklist text,
  status text,
  project_id uuid,
  estimation_status text,
  project_name text,
  versions_count bigint,
  total_count bigint,
  imported boolean
)
language sql
stable
set search_path = ''
as $$
  with filtered as (
    select
      us.*,
      p.name as project_name,
      coalesce(us.story_group_id, us.id) as group_key
    from public.user_stories us
    left join public.projects p on p.id = us.project_id
    where p_user_id = auth.uid()
      and (
        us.user_id = p_user_id
        or (
          coalesce(nullif(trim(p_project_filter), ''), 'all') = 'project'
          and p_project_id is not null
          and us.project_id = p_project_id
        )
      )
      and (p_since is null or us.created_at >= p_since)
      and (p_status is null or p_status = 'all' or us.status = p_status)
      and (
        coalesce(nullif(trim(p_project_filter), ''), 'all') = 'all'
        or (p_project_filter = 'none' and us.project_id is null)
        or (p_project_filter = 'project' and p_project_id is not null and us.project_id = p_project_id)
      )
      and (
        nullif(trim(coalesce(p_search, '')), '') is null
        or us.title ilike '%' || trim(p_search) || '%'
        or us.input_context ilike '%' || trim(p_search) || '%'
        or us.input_requirements ilike '%' || trim(p_search) || '%'
        or us.user_story ilike '%' || trim(p_search) || '%'
        or coalesce(us.acceptance_criteria, '') ilike '%' || trim(p_search) || '%'
        or coalesce(p.name, '') ilike '%' || trim(p_search) || '%'
      )
  ),
  latest_groups as (
    select distinct on (filtered.group_key)
      filtered.*,
      count(*) over (partition by filtered.group_key) as versions_count
    from filtered
    order by filtered.group_key, filtered.version_number desc, filtered.created_at desc, filtered.id desc
  ),
  counted as (
    select
      latest_groups.*,
      count(*) over () as total_count
    from latest_groups
    where p_estimation_status is null or p_estimation_status = 'all'
      or latest_groups.estimation_status = p_estimation_status
    order by latest_groups.created_at desc, latest_groups.version_number desc
  )
  select
    counted.id,
    counted.user_id,
    counted.story_group_id,
    counted.version_number,
    counted.previous_version_id,
    counted.regeneration_instruction,
    counted.title,
    counted.created_at,
    counted.input_context,
    counted.input_requirements,
    counted.objective,
    counted.user_story,
    counted.acceptance_criteria,
    counted.business_rules,
    counted.gaps,
    counted.qa_checklist,
    counted.status,
    counted.project_id,
    counted.estimation_status,
    counted.project_name,
    counted.versions_count,
    counted.total_count,
    counted.import_source is not null
  from counted
  limit greatest(1, least(coalesce(p_limit, 10), 50))
  offset greatest(0, coalesce(p_offset, 0));
$$;

revoke all on function public.search_user_story_groups(
  uuid, text, timestamptz, text, text, integer, integer, text, uuid
) from public, anon;

grant execute on function public.search_user_story_groups(
  uuid,
  text,
  timestamptz,
  text,
  text,
  integer,
  integer,
  text,
  uuid
) to authenticated;

commit;
