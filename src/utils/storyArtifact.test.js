import { describe, expect, it } from 'vitest'
import { getResolvedQualityScore } from '../components/workspace/qualityScoreUtils'
import { mapStoryArtifact } from './storyArtifact'
import { buildStoryJiraLike, buildStoryMarkdown } from './storyExport'
import { resolveStoryNotes } from './storyFormat'

const row = {
  title: 'Move an appointment',
  user_story: 'As a receptionist, I want to move a booking, so that the patient can attend.',
  acceptance_criteria: 'Keep the original booking.\nReject a conflicting time.',
  generation_language: 'en',
  generation_quality_score: 90,
  generation_quality_version: 'story-v2',
  generation_notes: 'Verify local time.',
  regeneration_instruction: 'Detalhe o conflito.',
  updated_at: '2026-12-12T12:10:35.321987+00:00',
}

describe('saved story artifacts', () => {
  it('keeps generated notes, the original score and the exact base revision on reopen', () => {
    const result = mapStoryArtifact(row)
    expect(result.updatedAt).toBe(row.updated_at)
    expect(result.generation_meta.output_language).toBe('en')
    expect(result.acceptance_criteria).toHaveLength(2)
    expect(getResolvedQualityScore(result)).toBe(90)
    expect(resolveStoryNotes(result)).toBe(row.generation_notes)
    expect(buildStoryMarkdown(result)).toContain(row.generation_notes)
    expect(buildStoryJiraLike(result)).toContain(row.generation_notes)
    expect(buildStoryMarkdown(result)).not.toContain(row.regeneration_instruction)
  })

  it('distinguishes zero from an unknown legacy score and keeps absent fields empty', () => {
    expect(getResolvedQualityScore(mapStoryArtifact({ ...row, generation_quality_score: 0 }))).toBe(0)
    const legacy = mapStoryArtifact({ user_story: 'Existing text' })
    expect(legacy.generation_meta.output_language).toBeNull()
    expect(legacy.generation_meta.quality_score).toBeNull()
    expect(getResolvedQualityScore(legacy)).toBeGreaterThan(0)
    expect(legacy.acceptance_criteria).toEqual([])
    expect(legacy.qa_checklist).toEqual([])
    expect(legacy.objective).toBe('')
  })

  it('preserves imported text and source instead of interpreting it as a generated result', () => {
    const source = { id: 'ABC-32' }
    const result = mapStoryArtifact({ ...row, import_source: source, user_story: '  Issue text  ' })
    expect(result.importSource).toBe(source)
    expect(result.user_story).toBe('  Issue text  ')
    expect(result.generation_meta).toBeUndefined()
  })
})
