import PlanningPokerDeck from './PlanningPokerDeck'
import { formatRemainingTime, isRoundTimerExpired } from '../../utils/planningPokerUtils'

export default function PlanningPokerPractice({ session, facilitator, participant, values, selected, now, busy, onAction, t }) {
  const voting = session.warmup_phase === 'voting'
  const expired = isRoundTimerExpired(session.warmup_ends_at, now)
  const canVote = participant?.status === 'joined' && participant.role !== 'observer'
  const distribution = Object.entries(session.warmup_distribution ?? {})
  let prompt = t('room_vote_distribution')
  if (voting) {
    prompt = t(canVote ? 'room_choose_card' : 'you_re_an_observer')
    if (selected) prompt = t('practice_selected', { p1: selected === '?' ? t('room_unsure') : selected })
    if (expired) prompt = t('time_is_up_wait_for_the_cards')
  }
  return (
    <section className="panel planning-poker-room__table" aria-labelledby="practice-title">
      <div className="planning-poker-room__story-focus">
        <p className="projects-page__eyebrow">{t('practice_case')}</p>
        <h2 id="practice-title">{t('practice_title')}</h2>
        <p>{t('practice_description')}</p>
      </div>
      <strong role="status">{prompt}</strong>
      {voting ? (
        <>
          <span>{t('timer')} · {formatRemainingTime(session.warmup_ends_at, now, t)}</span>
          <p>{t('practice_privacy')}</p>
          {canVote && <PlanningPokerDeck values={values} selected={selected} disabled={busy || expired}
            onVote={value => onAction('vote', value)} t={t} />}
          {facilitator && <button type="button" className="btn btn-primary btn-small" disabled={busy}
            onClick={() => onAction('reveal')}>{t('practice_reveal')}</button>}
        </>
      ) : (
        <>
          {distribution.length ? <ul>{distribution.map(([card, count]) => (
            <li key={card}>{t('room_card_count', { p1: card === '?' ? t('room_unsure') : card, p2: count })}</li>
          ))}</ul> : <p>{t('practice_no_votes')}</p>}
          <p>{t('room_discussion_question')}</p>
          {facilitator && <button type="button" className="btn btn-primary btn-small" disabled={busy}
            onClick={() => onAction('finish')}>{t('practice_finish')}</button>}
        </>
      )}
    </section>
  )
}
