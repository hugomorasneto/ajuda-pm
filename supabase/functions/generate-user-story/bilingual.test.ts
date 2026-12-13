import assert from 'node:assert/strict'
import { parseBilingualRequest, repeatsBase, validateBilingualArtifact } from './bilingual.ts'

const command = {
  schema_version: 2,
  request_id: 'f7f68b4d-6ec8-45d3-81dd-5612f934d916',
  output_language: 'en',
  input: {
    input_context: 'Reagendar uma consulta.',
    input_requirements: '',
    input_adjustment: '',
    regeneration_instruction: null,
    previous_version_id: null,
    project_id: null,
  },
}

const artifact = {
  title: 'Move an appointment',
  objective: 'Keep a confirmed booking.',
  user_story: 'As an administrator, I want to move the booking, so that the patient can attend.',
  acceptance_criteria: [
    'When the new slot is taken, keep the reservation.',
    'If the time is free, move the booking.',
    'Display the confirmed date.',
  ],
  qa_checklist: ['Check the time.', 'Verify the date.', 'Test a conflicting request.'],
  business_rules: [],
  gaps: [],
  notes: '',
}

Deno.test('the envelope rejects ambiguous contracts, untrusted fields and languages before reservation', () => {
  assert.equal(parseBilingualRequest(command).language, 'en')
  for (const output_language of [undefined, null, '', [], 'EN', 'en-US', 'pt', 'en ']) {
    assert.equal(parseBilingualRequest({ ...command, output_language }).error, 'UNSUPPORTED_LANGUAGE')
  }
  for (const extra of [{ input_context: 'legacy' }, { role: 'premium' }, { schema_version: '2' }, { user_id: 'other' }]) {
    assert.equal(parseBilingualRequest({ ...command, ...extra }).error, 'INVALID_INPUT')
  }
  for (const extra of [{ draft_changes: {} }, { previous_version_id: command.request_id },
    { project_id: 'invalid' }, { input_context: '  ' }, { generation_meta: {} }]) {
    assert.equal(parseBilingualRequest({ ...command, input: { ...command.input, ...extra } }).error, 'INVALID_INPUT')
  }
})

Deno.test('equivalent draft orders have the same identity and only editable fields are accepted', () => {
  const refine = (draft_changes: object) => parseBilingualRequest({ ...command, input: {
    ...command.input, previous_version_id: command.request_id,
    base_updated_at: '2026-12-12T15:01:02.456789+00:00', draft_changes,
  } })
  const a = refine({ title: 'Booking', user_story: 'New text' })
  const b = refine({ user_story: 'New text', title: 'Booking' })
  assert.equal(a.error, undefined)
  assert.equal(JSON.stringify(a.input), JSON.stringify(b.input))
  assert.equal(refine({ objective: 'Invalid' }).error, 'INVALID_INPUT')
})

Deno.test('preserves English roles and contractions, cleans internally broken lines and ignores absence markers', () => {
  const result = validateBilingualArtifact({
    ...artifact, gaps: ['N/A', 'None.', 'Who confirms\nthe change?'], business_rules: ['nenhum'],
  }, 'en')
  assert.equal(result.artifact?.user_story, artifact.user_story)
  assert.equal(result.qualityScore, 100)
  assert.equal(result.cleaned, true)
  assert.deepEqual(result.artifact?.gaps, ['Who confirms the change?'])
  assert.deepEqual(result.artifact?.business_rules, [])
  assert.equal(validateBilingualArtifact({
    ...artifact, user_story: artifact.user_story.replace('I want', 'I’d like'),
  }, 'en').error, undefined)
})

Deno.test('compares input rows with list output before charging a refinement', () => {
  const base = {
    ...artifact, notes: null, title: '  MOVE AN APPOINTMENT ',
    acceptance_criteria: artifact.acceptance_criteria.join('\n'),
  }
  assert.equal(repeatsBase(artifact, base), true)
  assert.equal(repeatsBase({ ...artifact, gaps: ['Which party confirms the change?'] }, base), false)
})

Deno.test('rejects invalid lists, duplicates, wrong language and generic titles without padding', () => {
  for (const acceptance_criteria of [[], ['A', 'B', 'C'], ['Only one.', 'Only one', 'Only one!'], [null], 'invalid']) {
    assert.equal(validateBilingualArtifact({ ...artifact, acceptance_criteria }, 'en').error, 'INVALID_GENERATION')
  }
  assert.equal(validateBilingualArtifact({ ...artifact, title: 'General adjustments' }, 'en').error, 'INVALID_GENERATION')
  assert.equal(validateBilingualArtifact(artifact, 'pt-BR').error, 'LANGUAGE_MISMATCH')
  assert.equal(validateBilingualArtifact({ ...artifact,
    objective: 'Quando o horário estiver indisponível, o sistema deve manter a reserva original.',
  }, 'en').error, 'LANGUAGE_MISMATCH')
})

Deno.test('guards against unrequested timing and error messages in both languages without blocking explicit instructions', () => {
  const output = { ...artifact, qa_checklist: [...artifact.qa_checklist, 'Verify that an error message appears immediately.'] }
  for (const source of ['Revisar a alteração.', 'Show a message.', 'Apply immediately.']) {
    assert.equal(validateBilingualArtifact(output, 'en', source).error, 'INVALID_GENERATION')
  }
  for (const source of ['Exibir mensagem imediatamente.', 'Show an error message right away.']) {
    assert.equal(validateBilingualArtifact(output, 'en', source).error, undefined)
  }
  const pt = {
    ...artifact, title: 'Reservar consulta', objective: 'Garantir um horário.',
    user_story: 'Como paciente, quero reservar uma consulta, para garantir um horário.',
    qa_checklist: ['Validar disponibilidade.', 'Verificar data.', 'Exibir mensagem de erro imediatamente.'],
    acceptance_criteria: ['Escolher o horário.', 'Exibir a data.', 'Reservar a consulta.'],
  }
  assert.equal(validateBilingualArtifact(pt, 'pt-BR', 'Reserve a time.').error, 'INVALID_GENERATION')
  assert.equal(validateBilingualArtifact(pt, 'pt-BR', 'Show an error message instantly.').error, undefined)
})

Deno.test('preserves review steps and avoids assigning a clock origin to an unspecified window', () => {
  const source = 'A editora revisa o texto e aprova a publicação.'
  assert.equal(validateBilingualArtifact(artifact, 'en', source).error, 'INVALID_GENERATION')
  const reviewed = { ...artifact, acceptance_criteria: ['Review the text before approval.', ...artifact.acceptance_criteria] }
  assert.equal(validateBilingualArtifact(reviewed, 'en', source).error, undefined)
  const timed = { ...artifact, objective: 'Respond within 48 hours of receipt.' }
  assert.equal(validateBilingualArtifact(timed, 'en', 'Responder em 48 horas.').error, 'INVALID_GENERATION')
  assert.equal(validateBilingualArtifact(timed, 'en', 'Responder em 48 horas após receber o aviso.').error, undefined)
  assert.equal(validateBilingualArtifact({ ...artifact, objective: 'Respond within 48 hours.' }, 'en',
    'Responder em 48 horas.').error, undefined)
})

Deno.test('shortens unsupported expiry qualifiers only for one matching window and preserves stated origins', () => {
  const timed = { ...artifact,
    objective: 'The offer expires 2 days after creation.',
    acceptance_criteria: [...artifact.acceptance_criteria, 'Use the offer within 2 days of receipt.'],
  }
  const normalized = validateBilingualArtifact(timed, 'en', 'The offer expires in 2 days.')
  assert.equal(normalized.cleaned, true)
  assert.equal(normalized.artifact?.objective, 'The offer expires after 2 days.')
  assert.equal(normalized.artifact?.acceptance_criteria.at(-1), 'Use the offer within 2 days.')
  assert.equal(validateBilingualArtifact(timed, 'en', 'Expires in 3 days.').error, 'INVALID_GENERATION')
  assert.equal(validateBilingualArtifact(timed, 'en', 'Expires in 2 days or 3 days.').error, 'INVALID_GENERATION')
  assert.equal(validateBilingualArtifact(timed, 'en', 'Expires 2 days after creation.').cleaned, false)
  const pt = { ...artifact, title: 'Validade da oferta', objective: 'Usar a oferta dentro do prazo de 4 horas após a emissão.',
    user_story: 'Como cliente, quero usar a oferta, para receber o desconto.',
    acceptance_criteria: ['Caso a oferta tenha sido emitida há mais de 4 horas.', 'Recusar a oferta vencida.', 'Usar a oferta válida.'],
    qa_checklist: ['Verificar a oferta com mais de 4 horas de emissão.', 'Confirmar a validade.', 'Validar o desconto.'],
  }
  const result = validateBilingualArtifact(pt, 'pt-BR', 'Oferta vencida em 4 horas.').artifact
  assert.equal(result?.objective, 'Usar a oferta dentro do prazo de 4 horas.')
  assert.equal(result?.acceptance_criteria[0], 'Caso a oferta tenha mais de 4 horas.')
  assert.equal(result?.qa_checklist[0], 'Verificar a oferta com mais de 4 horas.')
})
