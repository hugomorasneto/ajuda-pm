import { useState } from 'react'

export default function PlanningPokerFollowup({ facilitator, busy, onDefer, t }) {
  const [question, setQuestion] = useState('')
  return (
    <section className="planning-poker-room__followup" aria-labelledby="followup-prompt">
      <h3 id="followup-prompt">{t('followup_prompt')}</h3>
      {facilitator && <details>
        <summary>{t('followup_defer')}</summary>
        <form onSubmit={event => { event.preventDefault(); onDefer(question.trim()) }}>
          <label className="projects-page__field">
            <span>{t('followup_label')}</span>
            <textarea value={question} required maxLength={280} rows={2} onChange={event => setQuestion(event.target.value)} />
          </label>
          <button type="submit" className="btn btn-secondary btn-small" disabled={busy || !question.trim()}>{t('followup_submit')}</button>
        </form>
      </details>}
    </section>
  )
}
