export const MAX_LINEAR_CSV_BYTES = 2 * 1024 * 1024
const MAX_CARDS = 2000

const columns = {
  id: 'id', title: 'title', description: 'description', team: 'team', status: 'status',
  'project id': 'project_id', project: 'project', labels: 'labels', 'cycle number': 'cycle_number',
  'cycle name': 'cycle_name', 'parent issue': 'parent', url: 'url', 'issue url': 'url',
}

function readCsv(text) {
  const records = []
  let row = []
  let field = ''
  let state = 'start'

  const endField = () => {
    row.push(field)
    field = ''
    state = 'start'
  }
  const endRow = () => {
    endField()
    if (row.length > 1 || row[0] !== '') records.push(row)
    row = []
    if (records.length > MAX_CARDS + 1) throw new Error('too_many_rows')
  }

  for (let index = text.startsWith('\uFEFF') ? 1 : 0; index < text.length; index += 1) {
    const character = text[index]
    if (state === 'quoted') {
      if (character !== '"') field += character
      else if (text[index + 1] === '"') {
        field += '"'
        index += 1
      } else state = 'closed'
    } else if (character === ',') endField()
    else if (character === '\r' || character === '\n') {
      endRow()
      if (character === '\r' && text[index + 1] === '\n') index += 1
    } else if (state === 'start' && character === '"') state = 'quoted'
    else {
      if (state === 'closed' || character === '"') throw new Error('invalid_csv')
      field += character
      state = 'unquoted'
    }
  }
  if (state === 'quoted') throw new Error('invalid_csv')
  if (row.length || state !== 'start') endRow()
  return records
}

export function parseLinearCsv(text) {
  if (text.includes('\0')) throw new Error('invalid_csv')
  const [header = [], ...records] = readCsv(text)
  const keys = header.map((name) => Object.hasOwn(columns, name.trim().toLowerCase())
    ? columns[name.trim().toLowerCase()] : undefined)
  const recognized = keys.filter(Boolean)
  if (!['id', 'title', 'description', 'status'].every((key) => recognized.includes(key))
    || new Set(recognized).size !== recognized.length) throw new Error('invalid_headers')
  if (!records.length) throw new Error('empty_csv')

  return records.map((record) => {
    if (record.length !== header.length) throw new Error('invalid_csv')
    return Object.fromEntries(keys.flatMap((key, index) => key ? [[key, record[index]]] : []))
  })
}
