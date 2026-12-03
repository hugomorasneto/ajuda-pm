import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useCopy } from '../../i18n/context'

const markdownPlugins = [remarkGfm]
const markdownComponents = {
  // The room already supplies the heading hierarchy and does not load remote images from a ticket.
  h1: 'h4', h2: 'h4', h3: 'h4',
  img: ({ alt }) => alt || null,
}

function CaseMarkdown({ children }) {
  return <Markdown skipHtml remarkPlugins={markdownPlugins} components={markdownComponents}>{children}</Markdown>
}

export default function PlanningPokerCase({ story, presentation = false }) {
  const t = useCopy('planning')
  if (!story) return null

  const rawCriteria = story.acceptance_criteria
  const listMarker = /^\s*(?:[-*+] |\d+[.)] )/
  const criteria = Array.isArray(rawCriteria) ? rawCriteria : (rawCriteria ?? '').split(/\r?\n/)
  const criteriaText = typeof rawCriteria === 'string' && (story.import_provider || listMarker.test(rawCriteria))
    ? rawCriteria
    : criteria.filter((line) => line.trim()).map((line) => listMarker.test(line)
      ? line
      : `- ${line.replaceAll('\n', '\n  ')}`).join('\n')
  const sections = [
    ['case_body', story.user_story],
    ['case_context', story.input_context],
    ['case_objective', story.objective],
    ['case_rules', story.business_rules],
    ['case_requirements', story.input_requirements],
    ['case_acceptance', criteriaText],
  ].filter(([, content]) => content?.trim())
  const original = story.import_description?.trim()

  return (
    <div className={`planning-poker-case${presentation ? ' planning-poker-case--presentation' : ''}`}>
      {sections.map(([label, content]) => (
        <section key={label}>
          <h3>{t(label)}</h3>
          <CaseMarkdown>{content.trim()}</CaseMarkdown>
        </section>
      ))}
      {original && !sections.some(([, content]) => content.trim() === original) ? (
        <details className="planning-poker-room__result-details">
          <summary>{t('case_original')}</summary>
          <CaseMarkdown>{original}</CaseMarkdown>
        </details>
      ) : null}
    </div>
  )
}
