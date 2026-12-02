import { describe, expect, it } from 'vitest'
import { parseLinearCsv } from './linearCsv'
import { getImportedStoryEdits, mapImportedStory } from './importedStory'

describe('Linear CSV reader', () => {
  const header = 'ID, Title, Description, Status,Parent issue,Labels,URL,Assignee'

  it('preserves quoted fields, empty values, parent IDs and original newline styles', () => {
    const csv = '\uFEFF' + header + '\r\n'
      + 'ORB-1,"  Integração, ""aspas""  "," primeira\r\n\nlinha\rfim  ",Revisão,ORB-99,"A, B",,account@example.test\r\n'
      + '\r\nORB-2,Revisar,"",,,"",,'
    expect(parseLinearCsv(csv)).toEqual([
      {
        id: 'ORB-1', title: '  Integração, "aspas"  ', description: ' primeira\r\n\nlinha\rfim  ',
        status: 'Revisão', parent: 'ORB-99', labels: 'A, B', url: '',
      },
      { id: 'ORB-2', title: 'Revisar', description: '', status: '', parent: '', labels: '', url: '' },
    ])
  })

  it.each([
    ['ID,Title,Description,Status', 'empty_csv'],
    ['ID,Title,Description', 'invalid_headers'],
    ['ID,Title,Description,Status,ID', 'invalid_headers'],
    ['ID,Title,Description,Status\nORB-1,X,"open,Y', 'invalid_csv'],
    ['ID,Title,Description,Status\nORB-1,"X"Z,Body,Y', 'invalid_csv'],
    ['ID,Title,Description,Status\nORB-1,X,Missing status', 'invalid_csv'],
    ['ID,Title,Description,Status\nORB-1,X,\u0000,Y', 'invalid_csv'],
    ['ID,Title,Description,Status\n' + 'ORB-1,X,Body,Y\n'.repeat(2001), 'too_many_rows'],
  ])('rejects malformed input with a localizable code', (file, expected) => {
    expect(() => parseLinearCsv(file)).toThrow(expected)
  })
})

describe('imported story editing', () => {
  it('edits only the title when story and criteria retain their original text', () => {
    const result = mapImportedStory({
      title: '  Antes  ', user_story: '   Texto\r\n\n  ', acceptance_criteria: '  - [ ] A\r\n\r\n',
    })
    expect(result.acceptance_criteria.join('\n')).toBe('  - [ ] A\r\n\r\n')
    expect(getImportedStoryEdits(result, { ...result, title: '  Depois  ' })).toEqual({ title: '  Depois  ' })
  })

  it('permits an empty story and empty criteria and does not introduce generated text', () => {
    const result = mapImportedStory({ title: 'Tarefa', user_story: '', acceptance_criteria: null })
    expect(result.objective).toBe('')
    expect(result.acceptance_criteria).toEqual([])
    expect(getImportedStoryEdits(result, { ...result, title: 'Tarefa revisada' })).toEqual({ title: 'Tarefa revisada' })
    expect(getImportedStoryEdits(result, { ...result, acceptance_criteria: ['  - [ ] A', '', '  - [ ] B'] }))
      .toEqual({ acceptance_criteria: '  - [ ] A\n\n  - [ ] B' })
  })
})
