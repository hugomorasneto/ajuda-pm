export default function PlanningPokerDeck({ values, selected, disabled, onVote, allowAbstention, t }) {
  return (
    <div className="planning-poker-room__cards" role="group" aria-label={t('estimation_cards')} id="planning-deck">
      {values.map(value => (
        <button key={value} type="button"
          className={`planning-poker-room__card${value === '?' ? ' planning-poker-room__card--muted' : ''}`}
          aria-pressed={selected === value} disabled={disabled} onClick={() => onVote(value)}>
          {value === '?' ? t('room_unsure') : value}
        </button>
      ))}
      {allowAbstention && (
        <button type="button" className="planning-poker-room__card planning-poker-room__card--muted"
          aria-pressed={selected === 'Abster-se'} disabled={disabled} onClick={() => onVote('Abster-se', 'abstain')}>
          {t('abstain')}
        </button>
      )}
    </div>
  )
}
