function asSourceLines(text) {
  return text ? text.split('\n') : []
}

export function mapImportedStory(story) {
  return {
    title: story.title,
    objective: story.objective ?? '',
    user_story: story.user_story,
    acceptance_criteria: asSourceLines(story.acceptance_criteria),
    business_rules: asSourceLines(story.business_rules),
    gaps: asSourceLines(story.gaps),
    qa_checklist: asSourceLines(story.qa_checklist),
    storedStatus: story.status,
    importSource: story.import_source,
    updatedAt: story.updated_at,
  }
}

export function getImportedStoryEdits(result, draft) {
  const changes = {}
  if (draft.title !== result.title) changes.title = draft.title
  if (draft.user_story !== result.user_story) changes.user_story = draft.user_story
  const criteria = draft.acceptance_criteria.join('\n')
  if (criteria !== result.acceptance_criteria.join('\n')) changes.acceptance_criteria = criteria || null
  return changes
}
