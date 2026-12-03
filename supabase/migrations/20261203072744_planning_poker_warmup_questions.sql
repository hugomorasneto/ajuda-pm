-- Practice belongs to the room. Its ballots never enter story or estimate history.
alter table public.planning_poker_sessions
  add column warmup_phase text check (warmup_phase in ('voting', 'revealed', 'finished')),
  add column warmup_ends_at timestamptz,
  add column warmup_distribution jsonb;

alter table public.planning_poker_session_stories
  add column followup_question text check (char_length(followup_question) between 1 and 280);

create table public.planning_poker_practice_votes (
  session_id uuid not null references public.planning_poker_sessions on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  card text not null,
  primary key (session_id, user_id)
);
alter table public.planning_poker_practice_votes enable row level security;
revoke all on public.planning_poker_practice_votes from public, anon, authenticated;
grant select on public.planning_poker_practice_votes to authenticated;
create policy own_practice_card on public.planning_poker_practice_votes for select to authenticated
  using (user_id = (select auth.uid()) and public.can_view_planning_session(session_id));

create function public.planning_poker_practice(p_session_id uuid, p_action text, p_card text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  room public.planning_poker_sessions%rowtype;
  distribution jsonb;
begin
  if auth.uid() is null or not public.can_view_planning_session(p_session_id) then
    raise exception 'Sala indisponível.';
  end if;
  select * into strict room from public.planning_poker_sessions where id = p_session_id for update;
  if room.status in ('completed','canceled') then raise exception 'Sala encerrada.'; end if;
  if p_action = 'vote' then
    if room.warmup_phase is distinct from 'voting' or clock_timestamp() >= room.warmup_ends_at
      or p_card is null or not (room.scoring_values ? p_card)
      or not public.is_project_member(room.project_id)
      or not exists (select from public.planning_poker_participants where session_id = room.id
        and user_id = auth.uid() and status = 'joined' and role <> 'observer') then
      raise exception 'Voto indisponível.';
    end if;
    insert into public.planning_poker_practice_votes values (room.id, auth.uid(), p_card)
    on conflict (session_id, user_id) do update set card = excluded.card;
    -- The existing room subscription also refreshes the voter's other open tabs.
    update public.planning_poker_sessions set updated_at = now() where id = room.id;
    return;
  end if;
  if not public.can_facilitate_planning_session(room.id) then raise exception 'Ação reservada à facilitação.'; end if;
  case p_action
    when 'start' then
      if room.warmup_phase is not null or exists (select from public.planning_poker_rounds where session_id = room.id)
        or exists (select from public.planning_poker_session_stories where session_id = room.id and status <> 'pending')
        then raise exception 'Aquecimento indisponível.'; end if;
      update public.planning_poker_sessions set warmup_phase = 'voting', warmup_ends_at = clock_timestamp() + interval '60 seconds'
      where id = room.id;
    when 'reveal' then
      if room.warmup_phase is distinct from 'voting' then raise exception 'Aquecimento indisponível.'; end if;
      select coalesce(jsonb_object_agg(card, total), '{}') into distribution from (
        select card, count(*) as total from public.planning_poker_practice_votes where session_id = room.id group by card
      ) tallies;
      update public.planning_poker_sessions set warmup_phase = 'revealed', warmup_distribution = distribution where id = room.id;
    when 'finish' then
      if room.warmup_phase is distinct from 'revealed' then raise exception 'Revele as cartas do aquecimento.'; end if;
      delete from public.planning_poker_practice_votes where session_id = room.id;
      update public.planning_poker_sessions set warmup_phase = 'finished', warmup_distribution = null, warmup_ends_at = null,
        presented_story_id = (select id from public.planning_poker_session_stories where session_id = room.id order by position limit 1)
      where id = room.id;
    else raise exception 'Ação desconhecida.';
  end case;
end;
$$;

create function public.cleanup_planning_practice() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.planning_poker_practice_votes where session_id = new.id;
  new.warmup_phase := 'finished';
  new.warmup_distribution := null;
  new.warmup_ends_at := null;
  return new;
end;
$$;
create trigger cleanup_planning_practice before update of status on public.planning_poker_sessions
for each row when (new.status in ('completed','canceled') and old.warmup_phase in ('voting','revealed'))
execute function public.cleanup_planning_practice();

-- Existing story RPCs lock the session first. Reject a competing tab's start/skip atomically.
create function public.guard_story_during_practice() returns trigger
language plpgsql set search_path = '' as $$
begin
  if exists (select from public.planning_poker_sessions where id = new.session_id and warmup_phase in ('voting','revealed')) then
    raise exception 'Conclua o aquecimento antes de iniciar as histórias.';
  end if;
  return new;
end;
$$;
create trigger guard_story_during_practice before update of status on public.planning_poker_session_stories
for each row when (old.status is distinct from new.status) execute function public.guard_story_during_practice();

create function public.defer_planning_poker_question(p_round_id uuid, p_question text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  item public.planning_poker_rounds%rowtype;
  question text := regexp_replace(p_question, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  next_story uuid;
begin
  select * into item from public.planning_poker_rounds where id = p_round_id;
  if auth.uid() is null or not public.can_facilitate_planning_session(item.session_id) then
    raise exception 'Ação reservada à facilitação.';
  end if;
  perform 1 from public.planning_poker_sessions where id = item.session_id for update;
  if question is null or char_length(question) not between 1 and 280
    or not exists (select from public.planning_poker_sessions s where s.id = item.session_id
      and coalesce(s.presented_story_id, (select ss.id from public.planning_poker_session_stories ss
        where ss.session_id = s.id order by (ss.status = 'voting') desc, ss.position limit 1)) = item.session_story_id)
    or not exists (select from public.planning_poker_session_stories where id = item.session_story_id and status = 'voting')
    or not exists (select from public.planning_poker_rounds where id = item.id and status = 'revealed')
    or exists (select from public.planning_poker_rounds where session_story_id = item.session_story_id and round_number > item.round_number)
    or not exists (select from public.planning_poker_votes where round_id = item.id and vote_kind = 'unknown') then
    raise exception 'Confira a pergunta e a rodada atual.';
  end if;
  perform public.skip_planning_poker_story(item.session_story_id);
  update public.planning_poker_session_stories set followup_question = question where id = item.session_story_id;
  select id into next_story from public.planning_poker_session_stories
    where session_id = item.session_id and status = 'pending' order by position limit 1;
  if next_story is not null then perform public.present_planning_poker_story(next_story); end if;
  return item.session_story_id;
end;
$$;

-- A voter can recover only their own active ballot after reload or in another tab.
create function public.my_planning_poker_card(p_round_id uuid) returns text
language sql stable security definer set search_path = '' as $$
  select case v.vote_kind when 'abstain' then 'Abster-se' when 'unknown' then '?' else v.vote_value end
  from public.planning_poker_votes v join public.planning_poker_rounds r on r.id = v.round_id
  where v.round_id = p_round_id and v.user_id = auth.uid() and r.status = 'voting'
    and public.can_view_planning_session(v.session_id);
$$;
revoke all on function public.guard_story_during_practice() from public, anon, authenticated;
revoke all on function public.cleanup_planning_practice() from public, anon, authenticated;
revoke all on function public.planning_poker_practice(uuid,text,text), public.defer_planning_poker_question(uuid,text),
  public.my_planning_poker_card(uuid) from public, anon;
grant execute on function public.planning_poker_practice(uuid,text,text), public.defer_planning_poker_question(uuid,text),
  public.my_planning_poker_card(uuid) to authenticated;
