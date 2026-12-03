-- Keep the legacy RPC available during rollout. New clients submit the timestamp they read.
create function public.admin_update_user_access_if_current(
  p_user_id uuid,
  p_expected_updated_at timestamptz,
  p_plan text,
  p_forge_limit_override integer default null,
  p_notes text default null
)
returns table (
  id uuid,
  email text,
  plan text,
  role text,
  forge_limit_override integer,
  access_notes text,
  access_updated_by uuid,
  updated_at timestamptz,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated_at timestamptz;
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'Apenas administradores podem alterar acesso de usuários.' using errcode = '42501';
  end if;

  select pr.updated_at into v_updated_at
  from public.profiles pr
  where pr.id = p_user_id
  for update;

  if not found then
    raise exception 'Usuário não encontrado.' using errcode = 'P0002';
  end if;

  if v_updated_at is distinct from p_expected_updated_at then
    raise exception 'O acesso mudou desde que foi aberto.' using errcode = '40001';
  end if;

  return query
  select * from public.admin_update_user_access(p_user_id, p_plan, p_forge_limit_override, p_notes);
end;
$$;

revoke all on function public.admin_update_user_access_if_current(uuid, timestamptz, text, integer, text)
  from public, anon, authenticated;
grant execute on function public.admin_update_user_access_if_current(uuid, timestamptz, text, integer, text)
  to authenticated;
