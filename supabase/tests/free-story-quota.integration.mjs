import assert from 'node:assert/strict'
const free = 'aa000000-0000-0000-0000-000000000001'
const other = 'aa000000-0000-0000-0000-000000000002'
const pro = 'aa000000-0000-0000-0000-000000000003'
const project = 'ab000000-0000-0000-0000-000000000001'
const base = 'http://prodforge-quota-test-rest:3000'
const nativeFetch = globalThis.fetch
let ready = false
for (let attempt = 0; attempt < 30; attempt++) {
  try {
    const response = await nativeFetch(base)
    await response.text()
    ready = true
    break
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}
assert.ok(ready, 'Local PostgREST did not become ready')
const encode = (text) => btoa(text).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
const secret = await crypto.subtle.importKey('raw', new TextEncoder().encode('prodforge-quota-test-only-jwt-secret-2026'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
async function token(role, sub) {
  const data = [JSON.stringify({ alg: 'HS256', typ: 'JWT' }), JSON.stringify({ role, sub })].map(encode).join('.')
  const signature = await crypto.subtle.sign('HMAC', secret, new TextEncoder().encode(data))
  return data + '.' + encode(String.fromCharCode(...new Uint8Array(signature)))
}
const tokens = new Map(await Promise.all([free, other, pro].map(async (id) => [id, await token('authenticated', id)])))
const service = await token('service_role')
Deno.env.set('SUPABASE_URL', base)
Deno.env.set('SUPABASE_ANON_KEY', 'test-anon-key')
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', service)
Deno.env.set('GEMINI_API_KEY', 'local-fake-provider-key')
let handle
Deno.serve = (callback) => { handle = callback }
let providerCalls = 0
let providerEntered
let resumeProvider
let sleepProvider = false
globalThis.fetch = async (url, init) => {
  if (url === base + '/auth/v1/user') {
    const auth = init.headers.Authorization
    const identity = [...tokens.entries()].find(([, value]) => auth === 'Bearer ' + value)?.[0]
    return identity ? Response.json({ id: identity }) : Response.json({}, { status: 401 })
  }
  if (url.startsWith(base + '/rest/v1/')) {
    return nativeFetch(url.replace('/rest/v1/', '/'), init)
  }
  if (new URL(url).hostname === 'generativelanguage.googleapis.com') {
    providerCalls++
    const providerRequest = JSON.parse(init.body)
    const prompt = providerRequest.contents[0].parts[0].text
    if (providerRequest.systemInstruction) {
      const config = providerRequest.generationConfig
      assert.equal(config.thinkingConfig.thinkingLevel, 'MEDIUM')
      const properties = config.responseJsonSchema.properties
      for (const field of ['acceptance_criteria', 'business_rules', 'gaps', 'qa_checklist']) {
        assert.ok(properties[field].description)
      }
      const english = providerRequest.systemInstruction.parts[0].text.includes('in English.')
      const translated = english && !prompt.includes('WRONG_LANGUAGE')
      const values = translated ? {
        title: 'Reschedule a confirmed appointment',
        objective: 'Retain the original booking until the new time is confirmed.',
        user_story: 'As a receptionist, I want to reschedule a confirmed appointment, so that the patient can attend.',
        acceptance_criteria: ['When the new time is available, move the booking.', 'If the new time is taken, keep the original booking.', 'Show the confirmed time to the receptionist.'],
        qa_checklist: ['When the new time is taken, verify the original booking.', 'Verify the new appointment time after success.', 'Verify that a rejected request keeps the confirmation.'],
        business_rules: ['Keep the original booking until the new time is confirmed.'],
        gaps: ['Should the patient receive a notification?'],
        notes: 'Confirm the wording with the receptionist.',
      } : {
        title: 'Reagendar uma consulta confirmada',
        objective: 'Manter a reserva original até confirmar o novo horário.',
        user_story: 'Como recepcionista, quero reagendar uma consulta, para que o paciente possa comparecer.',
        acceptance_criteria: ['Quando o horário estiver disponível, reagendar a consulta.', 'Se o horário estiver ocupado, manter a consulta original.', 'Exibir o horário confirmado.'],
        qa_checklist: ['Quando houver conflito, verificar a reserva original.', 'Verificar o horário após concluir o reagendamento.', 'Confirmar que a rejeição preserva a consulta anterior.'],
        business_rules: [],
        gaps: [],
        notes: 'Revisar o texto com a recepção.',
      }
      if (prompt.includes('COMPETIR_V2')) values.gaps.push('How is a conflict communicated?')
      if (prompt.includes('EXTRA_DEADLINE')) values.acceptance_criteria.push('Apply the change immediately.')
      if (prompt.includes('EXTRA_UI')) values.qa_checklist.push('Check the error message.')
      if (prompt.includes('NO_CRITERIA')) values.acceptance_criteria = []
      if (prompt.includes('COMPETIR_V2')) {
        providerEntered()
        await new Promise((resolve) => { resumeProvider = resolve })
      }
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(values) }] } }] })
    }
    if (sleepProvider && prompt.includes('COMPETIR')) {
      providerEntered()
      await new Promise((resolve) => { resumeProvider = resolve })
    }
    assert.equal(providerRequest.generationConfig.thinkingConfig, undefined)
    const text = prompt.includes('FAIL_GEMINI') ? 'invalid provider response' : JSON.stringify({
      title: 'Recuperação de acesso',
      objective: 'Garantir recuperação segura de acesso.',
      user_story: 'Como cliente, quero recuperar acesso, para utilizar minha conta.',
      acceptance_criteria: ['Exibir a confirmação.', 'Enviar o link.', 'Registrar o resultado.'],
      notes: 'Validar com QA.',
    })
    return Response.json({ candidates: [{ content: { parts: [{ text }] } }] })
  }
  throw new Error('Unexpected network request')
}
await import('file:///workspace/supabase/functions/generate-user-story/index.ts')
const direct = (actor, path, body, method = 'POST') => nativeFetch(base + path, {
  method, headers: { Authorization: 'Bearer ' + actor, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})
async function usage(id) {
  const response = await direct(tokens.get(id), '/rpc/get_story_generation_usage', {})
  assert.equal(response.status, 200)
  return response.json()
}
function draft(context, more = {}) {
  return { request_id: crypto.randomUUID(), input_context: context, input_requirements: '', ...more }
}
async function generate(id, input, status, code) {
  const request = new Request('http://local.test/functions/v1/generate-user-story', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + (tokens.get(id) ?? 'invalid-token') },
    body: JSON.stringify(input),
  })
  const response = await handle(request)
  const body = await response.json()
  assert.equal(response.status, status, JSON.stringify(body))
  if (code) assert.equal(body.code, code, JSON.stringify(body))
  return body
}
assert.equal((await usage(free)).usage_count, 9)
assert.equal((await usage(other)).usage_count, 0)
assert.equal((await usage(pro)).effective_limit, null)
await generate(undefined, draft('Unauthenticated'), 401)
await generate(free, draft('Invalid project', { project_id: project }), 409, 'TARGET_UNAVAILABLE')
const directInsert = await direct(tokens.get(free), '/user_stories', {
  user_id: free, input_context: 'Bypass', input_requirements: '', title: 'Conteudo', user_story: 'Conteudo',
})
assert.equal(directInsert.status, 403)
assert.ok(!(await direct(tokens.get(free), '/rpc/reserve_story_generation', {
  p_user_id: other, p_request_id: crypto.randomUUID(), p_fingerprint: 'test', p_project_id: null, p_previous_version_id: null,
})).ok)
assert.ok(!(await direct(tokens.get(free), '/rpc/reserve_story_generation_v2', {
  p_user_id: pro, p_request_id: crypto.randomUUID(), p_fingerprint: 'test-v2', p_project_id: null,
  p_previous_version_id: null, p_base_updated_at: null, p_output_language: 'en',
})).ok)
assert.equal(providerCalls, 0)
await generate(free, draft('FAIL_GEMINI'), 502, 'PROVIDER_UNAVAILABLE')
assert.equal((await usage(free)).usage_count, 9)
await generate(free, draft('FAIL_DB'), 503, 'SAVE_FAILED')
assert.equal((await usage(free)).usage_count, 9)
const forbiddenRows = await direct(service, '/user_stories?input_context=eq.FAIL_DB', undefined, 'GET')
assert.deepEqual(await forbiddenRows.json(), [])
assert.equal(providerCalls, 2)

const inProvider = new Promise((resolve) => { providerEntered = resolve })
sleepProvider = true
const winningDraft = draft('COMPETIR')
const winningRequest = generate(free, winningDraft, 200)
await inProvider
await Promise.all([
  generate(free, draft('Segunda aba'), 409, 'GENERATION_IN_PROGRESS'),
  generate(free, winningDraft, 409, 'GENERATION_IN_PROGRESS'),
])
assert.equal(providerCalls, 3)
resumeProvider()
const saved = await winningRequest
assert.equal((await usage(free)).usage_count, 10)
const replay = await generate(free, winningDraft, 200)
assert.equal(replay.story.id, saved.story.id)
assert.equal(replay.generation_meta.quality_score, saved.generation_meta.quality_score)
await generate(free, { ...winningDraft, input_context: 'Mudança de conteúdo' }, 409, 'REQUEST_CONFLICT')
await generate(free, draft('Tentativa onze'), 403, 'QUOTA_EXHAUSTED')
assert.equal(providerCalls, 3)
const edit = await direct(tokens.get(free), '/user_stories?id=eq.' + saved.story.id, { title: 'Edição manual' }, 'PATCH')
assert.equal(edit.status, 204)
assert.equal((await usage(free)).usage_count, 10)
const deleted = await direct(service, '/user_stories?id=eq.' + saved.story.id, undefined, 'DELETE')
assert.equal(deleted.status, 204)
await generate(free, winningDraft, 409, 'STORY_REMOVED')
assert.equal((await usage(free)).usage_count, 10)

const first = await generate(other, draft('Projeto da conta', { project_id: project, user_id: free }), 200)
assert.equal(first.story.user_id, other)
assert.equal(first.story.version_number, 1)
const second = await generate(other, draft('Projeto da conta', {
  project_id: project, previous_version_id: first.story.id, regeneration_instruction: 'Refinar critérios.',
}), 200)
assert.equal(second.story.story_group_id, first.story.story_group_id)
assert.equal(second.story.version_number, 2)
assert.equal(second.story.previous_version_id, first.story.id)
assert.equal(second.story.regeneration_instruction, 'Refinar critérios.')
assert.equal((await usage(other)).usage_count, 2)
for (let i = 0; i < 11; i++) {
  await generate(pro, draft('Geração Pro ' + i), 200)
}
assert.equal((await usage(pro)).usage_count, 11)
const override = await direct(service, '/profiles?id=eq.' + other, { forge_limit_override: 2 }, 'PATCH')
assert.equal(override.status, 204)
await generate(other, draft('Tentativa acima do limite personalizado'), 403, 'QUOTA_EXHAUSTED')
assert.equal((await usage(other)).effective_limit, 2)
const pendingId = crypto.randomUUID()
const initialReservation = await direct(service, '/rpc/reserve_story_generation', {
  p_user_id: pro, p_request_id: pendingId, p_fingerprint: 'expired', p_project_id: null, p_previous_version_id: null,
})
const initialAttempt = (await initialReservation.json()).attempt_id
assert.ok(initialAttempt)
await direct(service, '/user_story_generation_requests?request_id=eq.' + pendingId, { lease_until: '2024-01-01' }, 'PATCH')
const renewedReservation = await direct(service, '/rpc/reserve_story_generation', {
  p_user_id: pro, p_request_id: pendingId, p_fingerprint: 'expired', p_project_id: null, p_previous_version_id: null,
})
const renewedAttempt = (await renewedReservation.json()).attempt_id
assert.ok(renewedAttempt)
assert.notEqual(initialAttempt, renewedAttempt)
const staleSave = await direct(service, '/rpc/save_story_generation', {
  p_user_id: pro, p_request_id: pendingId, p_attempt_id: initialAttempt, p_input: {}, p_output: {},
})
assert.equal((await staleSave.json()).code, 'RESERVATION_EXPIRED')
await direct(service, '/rpc/release_story_generation', { p_user_id: pro, p_request_id: pendingId, p_attempt_id: initialAttempt })
const activeReservation = await direct(service, '/rpc/reserve_story_generation', {
  p_user_id: pro, p_request_id: pendingId, p_fingerprint: 'expired', p_project_id: null, p_previous_version_id: null,
})
assert.equal((await activeReservation.json()).code, 'GENERATION_IN_PROGRESS')
await generate(pro, draft('Independent Pro request'), 200)
await direct(service, '/rpc/release_story_generation', { p_user_id: pro, p_request_id: pendingId, p_attempt_id: renewedAttempt })
function bilingualDraft(context, outputLanguage = 'en', fields = {}) {
  return {
    schema_version: 2,
    request_id: crypto.randomUUID(),
    output_language: outputLanguage,
    input: {
      input_context: context,
      input_requirements: '',
      input_adjustment: '',
      regeneration_instruction: null,
      project_id: null,
      previous_version_id: null,
      ...fields,
    },
  }
}

const beforeBilingual = (await usage(pro)).usage_count
const beforeProvider = providerCalls
const clinical = bilingualDraft('Reagendar uma consulta confirmada mantendo a reserva original se o horário estiver indisponível.')
await generate(pro, { ...clinical, output_language: 'EN' }, 400, 'UNSUPPORTED_LANGUAGE')
await generate(pro, { ...clinical, input_context: 'Ambiguous legacy envelope' }, 400, 'INVALID_INPUT')
await generate(pro, { ...clinical, schema_version: 3 }, 400, 'INVALID_INPUT')
await generate(pro, { ...clinical, input: { ...clinical.input, user_id: free } }, 400, 'INVALID_INPUT')
assert.equal(providerCalls, beforeProvider)
await generate(pro, bilingualDraft('EXTRA_DEADLINE'), 502, 'INVALID_GENERATION')
await generate(pro, bilingualDraft('EXTRA_UI'), 502, 'INVALID_GENERATION')
await generate(pro, bilingualDraft('NO_CRITERIA'), 502, 'INVALID_GENERATION')
await generate(pro, bilingualDraft('WRONG_LANGUAGE'), 502, 'LANGUAGE_MISMATCH')
assert.equal((await usage(pro)).usage_count, beforeBilingual)

const english = await generate(pro, clinical, 200)
assert.equal(english.schema_version, 2)
assert.equal(english.story.generation_language, 'en')
assert.match(english.user_story, /^As a receptionist/)
assert.equal(english.story.generation_notes, english.notes)
assert.equal(english.story.generation_quality_score, english.generation_meta.quality_score)
assert.equal(english.generation_meta.quality_version, 'story-v2')
assert.equal(english.generation_meta.replayed, false)
assert.equal((await usage(pro)).usage_count, beforeBilingual + 1)
const afterEnglish = providerCalls
const englishReplay = await generate(pro, clinical, 200)
assert.equal(englishReplay.story.id, english.story.id)
assert.deepEqual(englishReplay.acceptance_criteria, english.acceptance_criteria)
assert.equal(englishReplay.notes, english.notes)
assert.equal(englishReplay.generation_meta.replayed, true)
assert.equal(englishReplay.generation_meta.model_used, english.generation_meta.model_used)
await generate(pro, { ...clinical, output_language: 'pt-BR' }, 409, 'REQUEST_CONFLICT')
const refinementFields = {
  previous_version_id: english.story.id,
  base_updated_at: english.story.updated_at,
  input_adjustment: 'Adicione o caso de conflito.',
  regeneration_instruction: 'Adicione o caso de conflito.',
}
await generate(pro, bilingualDraft('Refinar', 'pt-BR', refinementFields), 409, 'LANGUAGE_MISMATCH')
// Restore capacity after testing the administrative override so the authorization check is reached.
assert.equal((await direct(service, '/profiles?id=eq.' + other, { forge_limit_override: null }, 'PATCH')).status, 204)
await generate(other, bilingualDraft('Refinar', 'en', refinementFields), 409, 'TARGET_UNAVAILABLE')
await generate(pro, draft('Refinar', { previous_version_id: english.story.id }), 409, 'LANGUAGE_MISMATCH')
assert.equal(providerCalls, afterEnglish)

await generate(pro, bilingualDraft('Refinar', 'en', refinementFields), 422, 'UNCHANGED_REFINEMENT')
assert.equal((await usage(pro)).usage_count, beforeBilingual + 1)
const blockedEdit = await direct(tokens.get(pro), '/user_stories?id=eq.' + english.story.id, { generation_language: 'pt-BR' }, 'PATCH')
assert.equal(blockedEdit.status, 403)
const crossAccount = await direct(tokens.get(free), '/user_stories?id=eq.' + english.story.id, undefined, 'GET')
assert.deepEqual(await crossAccount.json(), [])
const beforeRefine = (await usage(pro)).usage_count
const pendingRefinement = bilingualDraft('COMPETIR_V2', 'en', refinementFields)
const refining = new Promise((resolve) => { providerEntered = resolve })
const pendingReply = generate(pro, pendingRefinement, 409, 'BASE_CHANGED')
await refining
await generate(pro, pendingRefinement, 409, 'GENERATION_IN_PROGRESS')
const parentEdit = await direct(tokens.get(pro), '/user_stories?id=eq.' + english.story.id, { title: 'Edited title' }, 'PATCH')
assert.equal(parentEdit.status, 204)
resumeProvider()
await pendingReply
assert.equal((await usage(pro)).usage_count, beforeRefine)
const editedReplay = await generate(pro, clinical, 200)
assert.equal(editedReplay.title, 'Edited title')

const fresh = await generate(pro, bilingualDraft('Preserve the original booking.', 'pt-BR'), 200)
assert.match(fresh.user_story, /^Como recepcionista/)
assert.equal(fresh.story.generation_language, 'pt-BR')
assert.deepEqual(fresh.business_rules, [])
const refined = await generate(pro, bilingualDraft('Refinar', 'en', {
  ...refinementFields, base_updated_at: editedReplay.story.updated_at, draft_changes: { title: 'Draft title' },
}), 200)
assert.equal(refined.story.previous_version_id, english.story.id)
assert.equal(refined.story.regeneration_instruction, refinementFields.regeneration_instruction)
assert.equal(refined.story.version_number, 2)
assert.equal(refined.story.generation_language, 'en')

console.log('PASS: bilingual validation, persisted artifact, replay, immutable metadata, account isolation and stale refinement.')
console.log('PASS: historical usage, authentication and permissions, provider and save failures, concurrency, replay, 10/11, manual edit, deletion, account isolation, regeneration, Pro and administrative override.')
