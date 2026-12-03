-- The deadline from the facilitator's screen is the expected version.
create or replace function public.extend_planning_poker_round(
  p_round_id uuid,
  p_expected_ends_at timestamptz
)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session_id uuid;
  v_session_status text;
  v_round public.planning_poker_rounds%rowtype;
begin
  select session_id into v_session_id
  from public.planning_poker_rounds where id = p_round_id;

  if auth.uid() is null or v_session_id is null
    or not public.can_facilitate_planning_session(v_session_id) then
    raise exception 'Apenas o facilitador pode estender a votação.';
  end if;

  select status into strict v_session_status
  from public.planning_poker_sessions where id = v_session_id for update;

  select * into strict v_round
  from public.planning_poker_rounds where id = p_round_id;

  if v_session_status <> 'voting' or v_round.status <> 'voting' then
    raise exception 'Esta rodada não está aberta para votação.';
  end if;

  if v_round.ends_at is null or p_expected_ends_at is null then
    raise exception 'Esta rodada não tem tempo de votação definido.';
  end if;

  if clock_timestamp() >= v_round.ends_at then
    raise exception 'Tempo de votação encerrado.';
  end if;

  if v_round.ends_at <> p_expected_ends_at then
    raise exception 'O prazo da votação já mudou.';
  end if;

  update public.planning_poker_rounds
  set ends_at = v_round.ends_at + interval '30 seconds'
  where id = p_round_id
  returning ends_at into v_round.ends_at;

  return v_round.ends_at;
end;
$$;

revoke all on function public.extend_planning_poker_round(uuid, timestamptz) from public, anon;
grant execute on function public.extend_planning_poker_round(uuid, timestamptz) to authenticated;
