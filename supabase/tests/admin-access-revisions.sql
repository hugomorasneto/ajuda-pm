-- Run after the disposable quota fixture, with a separate transaction on each save.
insert into auth.users values
  ('aa000000-0000-0000-0000-000000000004', 'first-admin@example.test'),
  ('aa000000-0000-0000-0000-000000000005', 'second-admin@example.test');
update public.profiles set role = 'admin'
where id in ('aa000000-0000-0000-0000-000000000004', 'aa000000-0000-0000-0000-000000000005');

select updated_at as initial_revision
from public.profiles where id = 'aa000000-0000-0000-0000-000000000001' \gset
select set_config('test.admin_access_revision', :'initial_revision', false);

set role authenticated;
select set_config('request.jwt.claims', '{"sub":"aa000000-0000-0000-0000-000000000004","role":"authenticated"}', false);
select id from public.admin_update_user_access_if_current(
  'aa000000-0000-0000-0000-000000000001', :'initial_revision', 'free', 30, 'First save'
);

select set_config('request.jwt.claims', '{"sub":"aa000000-0000-0000-0000-000000000005","role":"authenticated"}', false);
do $$
begin
  perform public.admin_update_user_access_if_current(
    'aa000000-0000-0000-0000-000000000001',
    current_setting('test.admin_access_revision')::timestamptz, 'premium', 50, 'Stale save'
  );
  raise exception 'Stale save succeeded';
exception when serialization_failure then
  null;
end $$;

select set_config('request.jwt.claims', '{"sub":"aa000000-0000-0000-0000-000000000002","role":"authenticated"}', false);
do $$
begin
  perform public.admin_update_user_access_if_current(
    'aa000000-0000-0000-0000-000000000001',
    current_setting('test.admin_access_revision')::timestamptz, 'premium', 50, 'Unauthorized save'
  );
  raise exception 'Non-admin save succeeded';
exception when insufficient_privilege then
  null;
end $$;

reset role;
do $$
begin
  if not exists (
    select 1 from public.profiles
    where id = 'aa000000-0000-0000-0000-000000000001' and plan = 'free' and forge_limit_override = 30
  ) or not exists (
    select 1 from public.profiles
    where id = 'aa000000-0000-0000-0000-000000000002' and plan = 'free' and forge_limit_override is null
  ) or (
    select count(*) from public.admin_user_access_logs
    where target_user_id = 'aa000000-0000-0000-0000-000000000001' and notes = 'First save'
  ) <> 1 or exists (
    select 1 from public.admin_user_access_logs where notes in ('Stale save', 'Unauthorized save')
  ) then
    raise exception 'Access state or audit changed unexpectedly';
  end if;
end $$;

-- Leave the quota fixture at its original effective limit for the REST tests.
update public.profiles set forge_limit_override = null
where id = 'aa000000-0000-0000-0000-000000000001';
select 'admin access conflict, authorization and audit passed';
