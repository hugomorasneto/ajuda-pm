
import { mapImportedStory } from './importedStory'

export function parseTextList(value) {
  if (!value) return []
  return String(value).split('\n').map((item) => item.trim()).filter(Boolean)
}

export function mapStoryArtifact(story) {
  if (!story) return null
  if (story.import_source || story.imported) return mapImportedStory(story)
  return {
    title: story.title ?? '',
    objective: story.objective ?? '',
    user_story: story.user_story ?? '',
    acceptance_criteria: parseTextList(story.acceptance_criteria),
    business_rules: parseTextList(story.business_rules),
    gaps: parseTextList(story.gaps),
    qa_checklist: parseTextList(story.qa_checklist),
    notes: story.generation_notes ?? '',
    generation_meta: {
      output_language: story.generation_language ?? null,
      quality_score: story.generation_quality_score ?? null,
      quality_version: story.generation_quality_version ?? null,
    },
    storedStatus: story.status ?? 'generated',
    refinementInstruction: story.regeneration_instruction,
    updatedAt: story.updated_at,
    editSnapshot: {
      title: story.title ?? null,
      user_story: story.user_story ?? null,
      acceptance_criteria: story.acceptance_criteria ?? null,
    },
  }
}
