-- Share the presented story in the session even before opening a round.
alter table public.planning_poker_sessions
  add column presented_story_id uuid references public.planning_poker_session_stories(id) on delete set null;

create index idx_planning_poker_sessions_presented_story
  on public.planning_poker_sessions (presented_story_id)
  where presented_story_id is not null;

-- The vote RLS policy invokes this helper as the signed-in reader.
create or replace function public.planning_poker_round_is_revealed(p_round_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.planning_poker_rounds
    where id = p_round_id and status in ('revealed', 'closed') and revealed_at is not null
    and public.can_view_planning_session(session_id)
  );
$$;

revoke all on function public.planning_poker_round_is_revealed(uuid) from public, anon;
grant execute on function public.planning_poker_round_is_revealed(uuid) to authenticated;

create or replace function public.present_planning_poker_story(p_session_story_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session_id uuid;
  v_session public.planning_poker_sessions%rowtype;
begin
  select s.session_id into v_session_id
  from public.planning_poker_session_stories s
  where s.id = p_session_story_id;

  if auth.uid() is null or v_session_id is null
    or not public.can_facilitate_planning_session(v_session_id) then
    raise exception 'Apenas o facilitador pode apresentar uma história.';
  end if;

  select * into strict v_session from public.planning_poker_sessions
  where id = v_session_id for update;

  if v_session.status in ('completed', 'canceled') or exists (
    select 1 from public.planning_poker_rounds
    where session_id = v_session.id and status = 'voting'
    and session_story_id <> p_session_story_id
  ) then
    raise exception 'Encerre a votação atual antes de apresentar outra história.';
  end if;

  update public.planning_poker_sessions
  set presented_story_id = p_session_story_id
  where id = v_session.id and presented_story_id is distinct from p_session_story_id;

  return p_session_story_id;
end;
$$;

revoke all on function public.present_planning_poker_story(uuid) from public, anon;
grant execute on function public.present_planning_poker_story(uuid) to authenticated;

create or replace function public.start_planning_poker_round(
  p_session_story_id uuid,
  p_vote_time_limit_seconds integer default null
)
returns setof public.planning_poker_rounds
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session_story public.planning_poker_session_stories%rowtype;
  v_session public.planning_poker_sessions%rowtype;
  v_round public.planning_poker_rounds%rowtype;
  v_round_number integer;
  v_limit_seconds integer;
begin
  select * into v_session_story
  from public.planning_poker_session_stories ppss
  where ppss.id = p_session_story_id;

  if not found then
    raise exception 'História da sessão não encontrada.';
  end if;

  if not public.can_facilitate_planning_session(v_session_story.session_id) then
    raise exception 'Apenas o facilitador pode iniciar uma rodada.';
  end if;

  select * into strict v_session
  from public.planning_poker_sessions pps
  where pps.id = v_session_story.session_id for update;

  select * into strict v_session_story
  from public.planning_poker_session_stories where id = p_session_story_id;

  if v_session.status in ('completed', 'canceled') or v_session_story.status in ('estimated', 'skipped') then
    raise exception 'Esta história já foi estimada.';
  end if;

  select coalesce(max(ppr.round_number), 0) + 1 into v_round_number
  from public.planning_poker_rounds ppr
  where ppr.session_story_id = p_session_story_id;

  v_limit_seconds := coalesce(p_vote_time_limit_seconds, v_session.vote_time_limit_seconds);

  if v_limit_seconds is not null and v_limit_seconds not between 15 and 3600 then
    raise exception 'O tempo de votação deve ficar entre 15 segundos e 60 minutos.';
  end if;

  select * into v_round from public.planning_poker_rounds
  where session_id = v_session.id and status = 'voting';

  if found then
    if v_round.session_story_id = p_session_story_id then
      return next v_round;
      return;
    end if;
    raise exception 'Encerre a votação atual antes de apresentar outra história.';
  end if;

  insert into public.planning_poker_rounds (
    session_id,
    session_story_id,
    round_number,
    status,
    started_by,
    started_at,
    ends_at
  )
  values (
    v_session.id,
    p_session_story_id,
    v_round_number,
    'voting',
    auth.uid(),
    now(),
    case
      when v_limit_seconds is null then null
      else now() + make_interval(secs => v_limit_seconds)
    end
  )
  returning * into v_round;

  update public.planning_poker_session_stories ppss
  set status = 'voting'
  where ppss.id = p_session_story_id;

  update public.planning_poker_sessions pps
  set
    status = 'voting',
    presented_story_id = p_session_story_id,
    started_at = coalesce(pps.started_at, now())
  where pps.id = v_session.id;

  return query
    select *
    from public.planning_poker_rounds ppr
    where ppr.id = v_round.id;
end;
$$;

create or replace function public.cast_planning_poker_vote(
  p_round_id uuid,
  p_vote_value text,
  p_vote_kind text default 'estimate'
)
returns setof public.planning_poker_vote_status
language plpgsql
security definer
set search_path = public
as $$
declare
  v_round public.planning_poker_rounds%rowtype;
  v_session public.planning_poker_sessions%rowtype;
  v_participant public.planning_poker_participants%rowtype;
  v_vote_kind text := coalesce(nullif(trim(p_vote_kind), ''), 'estimate');
  v_vote_value text := trim(coalesce(p_vote_value, ''));
  v_vote_numeric numeric;
  v_existing_vote_id uuid;
begin
  select * into v_round
  from public.planning_poker_rounds ppr
  where ppr.id = p_round_id;

  if not found then
    raise exception 'Rodada de votação não encontrada.';
  end if;

  select * into v_session
  from public.planning_poker_sessions pps
  where pps.id = v_round.session_id;

  if not public.is_project_member(v_session.project_id) then
    raise exception 'Apenas membros do projeto podem votar nesta sessão.';
  end if;

  -- Use the same lock as starting and revealing. Re-read after acquiring it.
  select * into strict v_session from public.planning_poker_sessions
  where id = v_round.session_id for update;

  select * into strict v_round from public.planning_poker_rounds
  where id = p_round_id;

  if v_session.status <> 'voting' or v_round.status <> 'voting' then
    raise exception 'Esta rodada não está aberta para votação.';
  end if;

  if v_round.ends_at is not null and clock_timestamp() >= v_round.ends_at then
    raise exception 'Tempo de votação encerrado.';
  end if;

  select * into v_participant
  from public.planning_poker_participants ppp
  where ppp.session_id = v_session.id
    and ppp.user_id = auth.uid();

  if not found then
    insert into public.planning_poker_participants (
      session_id,
      user_id,
      role,
      status,
      last_seen_at
    )
    values (
      v_session.id,
      auth.uid(),
      'participant',
      'joined',
      now()
    )
    returning * into v_participant;
  end if;

  if v_participant.status <> 'joined' or v_participant.role = 'observer' then
    raise exception 'Observadores não podem votar.';
  end if;

  if v_vote_kind not in ('estimate', 'abstain', 'unknown') then
    raise exception 'Tipo de voto inválido.';
  end if;

  if v_vote_kind = 'abstain' then
    if not v_session.allow_abstention then
      raise exception 'Esta sessão não permite abstenção.';
    end if;

    v_vote_value := 'Abster-se';
    v_vote_numeric := null;
  elsif v_vote_kind = 'unknown' or v_vote_value = '?' then
    v_vote_kind := 'unknown';
    v_vote_value := '?';
    v_vote_numeric := null;
  else
    if v_vote_value = '' then
      raise exception 'Selecione uma carta para votar.';
    end if;

    if not exists (
      select 1
      from jsonb_array_elements_text(v_session.scoring_values) as scale(value)
      where scale.value = v_vote_value
    ) then
      raise exception 'Carta inválida para a escala desta sessão.';
    end if;

    if v_vote_value ~ '^[0-9]+(\.[0-9]+)?$' then
      v_vote_numeric := v_vote_value::numeric;
    else
      v_vote_numeric := null;
    end if;
  end if;

  select ppv.id into v_existing_vote_id
  from public.planning_poker_votes ppv
  where ppv.round_id = p_round_id
    and ppv.participant_id = v_participant.id;

  if v_existing_vote_id is not null and not v_session.allow_revote then
    raise exception 'Esta sessão não permite alterar o voto.';
  end if;

  insert into public.planning_poker_votes (
    session_id,
    session_story_id,
    round_id,
    participant_id,
    user_id,
    vote_value,
    vote_numeric,
    vote_kind
  )
  values (
    v_round.session_id,
    v_round.session_story_id,
    v_round.id,
    v_participant.id,
    auth.uid(),
    v_vote_value,
    v_vote_numeric,
    v_vote_kind
  )
  on conflict (round_id, participant_id) do update
    set
      vote_value = excluded.vote_value,
      vote_numeric = excluded.vote_numeric,
      vote_kind = excluded.vote_kind;

  update public.planning_poker_participants ppp
  set last_seen_at = now()
  where ppp.id = v_participant.id;

  return query
    select *
    from public.planning_poker_vote_status ppvs
    where ppvs.round_id = p_round_id
      and ppvs.participant_id = v_participant.id;
end;
$$;

create or replace function public.reveal_planning_poker_round(p_round_id uuid)
returns setof public.planning_poker_rounds
language plpgsql
security definer
set search_path = public
as $$
declare
  v_round public.planning_poker_rounds%rowtype;
  v_session public.planning_poker_sessions%rowtype;
  v_expected_votes integer;
  v_submitted_votes integer;
begin
  select * into v_round
  from public.planning_poker_rounds ppr
  where ppr.id = p_round_id;

  if not found then
    raise exception 'Rodada de votação não encontrada.';
  end if;

  if not public.can_facilitate_planning_session(v_round.session_id) then
    raise exception 'Apenas o facilitador pode revelar os votos.';
  end if;

  select * into v_session
  from public.planning_poker_sessions pps
  where pps.id = v_round.session_id for update;

  select * into strict v_round from public.planning_poker_rounds
  where id = p_round_id;

  if v_session.status <> 'voting' or v_round.status <> 'voting' then
    raise exception 'Apenas rodadas em votação podem ser reveladas.';
  end if;

  if v_session.reveal_votes_after_all and (v_round.ends_at is null or clock_timestamp() < v_round.ends_at) then
    select count(*)::integer into v_expected_votes
    from public.planning_poker_participants ppp
    where ppp.session_id = v_round.session_id
      and ppp.status = 'joined'
      and ppp.role in ('facilitator', 'participant');

    select count(*)::integer into v_submitted_votes
    from public.planning_poker_vote_status ppvs
    where ppvs.round_id = v_round.id
      and ppvs.has_voted;

    if v_submitted_votes < v_expected_votes then
      raise exception 'A revelação está configurada para acontecer somente após todos votarem.';
    end if;
  end if;

  update public.planning_poker_rounds ppr
  set
    status = 'revealed',
    revealed_at = now()
  where ppr.id = p_round_id;

  update public.planning_poker_sessions pps
  set status = 'revealed'
  where pps.id = v_round.session_id;

  return query
    select *
    from public.planning_poker_rounds ppr
    where ppr.id = p_round_id;
end;
$$;

-- Closing operations share the session lock so they cannot invalidate another active round.
create or replace function public.seal_planning_poker_estimate(
  p_session_story_id uuid,
  p_final_estimate text default null
)
returns setof public.planning_poker_results
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session_story public.planning_poker_session_stories%rowtype;
  v_round public.planning_poker_rounds%rowtype;
  v_final_estimate text := nullif(trim(coalesce(p_final_estimate, '')), '');
  v_final_estimate_numeric numeric;
  v_average numeric;
  v_median numeric;
  v_lowest numeric;
  v_highest numeric;
  v_divergence numeric;
  v_vote_count integer;
  v_abstention_count integer;
  v_unknown_count integer;
  v_mode_vote text;
  v_result public.planning_poker_results%rowtype;
begin
  select * into v_session_story
  from public.planning_poker_session_stories ppss
  where ppss.id = p_session_story_id;

  if not found then
    raise exception 'História da sessão não encontrada.';
  end if;

  if not public.can_facilitate_planning_session(v_session_story.session_id) then
    raise exception 'Apenas o facilitador pode selar a estimativa.';
  end if;

  perform 1 from public.planning_poker_sessions
  where id = v_session_story.session_id for update;

  if not public.can_facilitate_planning_session(v_session_story.session_id) then
    raise exception 'Esta sessão já foi encerrada.';
  end if;

  if exists (
    select 1 from public.planning_poker_rounds
    where session_id = v_session_story.session_id and status = 'voting'
  ) then
    raise exception 'Encerre a votação atual antes de apresentar outra história.';
  end if;

  select * into v_round
  from public.planning_poker_rounds ppr
  where ppr.session_story_id = p_session_story_id
    and ppr.status = 'revealed'
  order by ppr.round_number desc
  limit 1;

  if not found then
    raise exception 'Revele uma rodada antes de selar a estimativa.';
  end if;

  select
    avg(ppv.vote_numeric),
    (percentile_cont(0.5) within group (order by ppv.vote_numeric))::numeric,
    min(ppv.vote_numeric),
    max(ppv.vote_numeric),
    (count(*) filter (where ppv.vote_kind = 'estimate'))::integer,
    (count(*) filter (where ppv.vote_kind = 'abstain'))::integer,
    (count(*) filter (where ppv.vote_kind = 'unknown'))::integer
    into
      v_average,
      v_median,
      v_lowest,
      v_highest,
      v_vote_count,
      v_abstention_count,
      v_unknown_count
  from public.planning_poker_votes ppv
  where ppv.round_id = v_round.id;

  select ppv.vote_value into v_mode_vote
  from public.planning_poker_votes ppv
  where ppv.round_id = v_round.id
    and ppv.vote_kind = 'estimate'
  group by ppv.vote_value
  order by count(*) desc, ppv.vote_value
  limit 1;

  v_divergence := case
    when v_lowest is null or v_highest is null then null
    else v_highest - v_lowest
  end;

  if v_final_estimate is null then
    v_final_estimate := coalesce(
      public.planning_poker_format_numeric(v_median),
      v_mode_vote,
      '?'
    );
  end if;

  if v_final_estimate ~ '^[0-9]+(\.[0-9]+)?$' then
    v_final_estimate_numeric := v_final_estimate::numeric;
  else
    v_final_estimate_numeric := null;
  end if;

  insert into public.planning_poker_results (
    session_id,
    session_story_id,
    final_round_id,
    final_estimate,
    final_estimate_numeric,
    average,
    median,
    lowest_vote,
    highest_vote,
    divergence,
    vote_count,
    abstention_count,
    unknown_count,
    accepted_by
  )
  values (
    v_round.session_id,
    p_session_story_id,
    v_round.id,
    v_final_estimate,
    v_final_estimate_numeric,
    v_average,
    v_median,
    v_lowest,
    v_highest,
    v_divergence,
    coalesce(v_vote_count, 0),
    coalesce(v_abstention_count, 0),
    coalesce(v_unknown_count, 0),
    auth.uid()
  )
  on conflict (session_story_id) do update
    set
      final_round_id = excluded.final_round_id,
      final_estimate = excluded.final_estimate,
      final_estimate_numeric = excluded.final_estimate_numeric,
      average = excluded.average,
      median = excluded.median,
      lowest_vote = excluded.lowest_vote,
      highest_vote = excluded.highest_vote,
      divergence = excluded.divergence,
      vote_count = excluded.vote_count,
      abstention_count = excluded.abstention_count,
      unknown_count = excluded.unknown_count,
      accepted_by = excluded.accepted_by
  returning * into v_result;

  update public.planning_poker_session_stories ppss
  set
    status = 'estimated',
    final_estimate = v_final_estimate,
    final_estimate_numeric = v_final_estimate_numeric,
    estimated_by = auth.uid(),
    estimated_at = now()
  where ppss.id = p_session_story_id;

  update public.user_stories us
  set estimation_status = 'estimated'
  where us.id = v_session_story.user_story_id;

  update public.planning_poker_rounds ppr
  set
    status = 'closed',
    closed_at = now()
  where ppr.id = v_round.id;

  update public.planning_poker_sessions pps
  set status = case
    when exists (
      select 1
      from public.planning_poker_session_stories ppss
      where ppss.session_id = pps.id
        and ppss.status in ('pending', 'voting')
    ) then 'active'
    else 'completed'
  end,
  completed_at = case
    when exists (
      select 1
      from public.planning_poker_session_stories ppss
      where ppss.session_id = pps.id
        and ppss.status in ('pending', 'voting')
    ) then pps.completed_at
    else now()
  end
  where pps.id = v_round.session_id;

  return query
    select *
    from public.planning_poker_results ppr
    where ppr.id = v_result.id;
end;
$$;

create or replace function public.skip_planning_poker_story(p_session_story_id uuid)
returns setof public.planning_poker_session_stories
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session_story public.planning_poker_session_stories%rowtype;
begin
  select * into v_session_story
  from public.planning_poker_session_stories ppss
  where ppss.id = p_session_story_id;

  if not found then
    raise exception 'História da sessão não encontrada.';
  end if;

  if not public.can_facilitate_planning_session(v_session_story.session_id) then
    raise exception 'Apenas o facilitador pode pular uma história.';
  end if;

  perform 1 from public.planning_poker_sessions
  where id = v_session_story.session_id for update;

  if not public.can_facilitate_planning_session(v_session_story.session_id) then
    raise exception 'Esta sessão já foi encerrada.';
  end if;

  if exists (
    select 1 from public.planning_poker_rounds
    where session_id = v_session_story.session_id and status = 'voting'
    and session_story_id <> p_session_story_id
  ) then
    raise exception 'Encerre a votação atual antes de apresentar outra história.';
  end if;

  select * into strict v_session_story from public.planning_poker_session_stories
  where id = p_session_story_id;

  if v_session_story.status = 'estimated' then
    raise exception 'Esta história já foi estimada.';
  end if;

  update public.planning_poker_rounds ppr
  set
    status = case when ppr.status = 'voting' then 'canceled' else ppr.status end,
    closed_at = case when ppr.status = 'voting' then now() else ppr.closed_at end
  where ppr.session_story_id = p_session_story_id
    and ppr.status = 'voting';

  update public.planning_poker_session_stories ppss
  set status = 'skipped'
  where ppss.id = p_session_story_id;

  update public.planning_poker_sessions pps
  set status = case
    when exists (
      select 1
      from public.planning_poker_session_stories pending_story
      where pending_story.session_id = pps.id
        and pending_story.status in ('pending', 'voting')
    ) then 'active'
    else 'completed'
  end,
  completed_at = case
    when exists (
      select 1
      from public.planning_poker_session_stories pending_story
      where pending_story.session_id = pps.id
        and pending_story.status in ('pending', 'voting')
    ) then pps.completed_at
    else now()
  end
  where pps.id = v_session_story.session_id;

  return query
    select *
    from public.planning_poker_session_stories ppss
    where ppss.id = p_session_story_id;
end;
$$;

create or replace function public.complete_planning_poker_session(p_session_id uuid)
returns setof public.planning_poker_sessions
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.can_facilitate_planning_session(p_session_id) then
    raise exception 'Apenas o facilitador pode finalizar a sessão.';
  end if;

  perform 1 from public.planning_poker_sessions
  where id = p_session_id for update;

  if not public.can_facilitate_planning_session(p_session_id) then
    raise exception 'Esta sessão já foi encerrada.';
  end if;

  update public.planning_poker_rounds ppr
  set
    status = case when ppr.status = 'voting' then 'canceled' else ppr.status end,
    closed_at = case when ppr.status = 'voting' then now() else ppr.closed_at end
  where ppr.session_id = p_session_id
    and ppr.status = 'voting';

  update public.planning_poker_sessions pps
  set
    status = 'completed',
    completed_at = now()
  where pps.id = p_session_id;

  return query
    select *
    from public.planning_poker_sessions pps
    where pps.id = p_session_id;
end;
$$;
