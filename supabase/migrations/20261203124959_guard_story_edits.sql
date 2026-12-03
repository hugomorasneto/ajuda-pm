-- Compare the fields being edited so unrelated status and content changes can coexist.
create function public.update_user_story_if_current(
  p_story_id uuid,
  p_changes jsonb,
  p_expected jsonb
)
returns setof public.user_stories
language plpgsql
set search_path = ''
as $$
begin
  if jsonb_typeof(p_changes) is distinct from 'object'
    or jsonb_typeof(p_expected) is distinct from 'object'
    or p_changes = '{}'::jsonb then
    raise exception 'Alterações da história inválidas.' using errcode = '22023';
  end if;

  if exists (
    select 1 from jsonb_object_keys(p_changes) as fields(field)
    where field not in ('title', 'user_story', 'acceptance_criteria', 'project_id')
      or not (p_expected ? field)
  ) then
    raise exception 'Campos da história inválidos.' using errcode = '22023';
  end if;

  return query
    update public.user_stories as s set
      title = case when p_changes ? 'title' then p_changes->>'title' else s.title end,
      user_story = case when p_changes ? 'user_story' then p_changes->>'user_story' else s.user_story end,
      acceptance_criteria = case when p_changes ? 'acceptance_criteria' then p_changes->>'acceptance_criteria' else s.acceptance_criteria end,
      project_id = case when p_changes ? 'project_id' then (p_changes->>'project_id')::uuid else s.project_id end
    where s.id = p_story_id
      and s.user_id = auth.uid()
      and (not (p_changes ? 'title') or s.title is not distinct from p_expected->>'title')
      and (not (p_changes ? 'user_story') or s.user_story is not distinct from p_expected->>'user_story')
      and (not (p_changes ? 'acceptance_criteria') or s.acceptance_criteria is not distinct from p_expected->>'acceptance_criteria')
      and (not (p_changes ? 'project_id') or s.project_id is not distinct from (p_expected->>'project_id')::uuid)
    returning s.*;
end;
$$;

revoke all on function public.update_user_story_if_current(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.update_user_story_if_current(uuid, jsonb, jsonb) to authenticated;
