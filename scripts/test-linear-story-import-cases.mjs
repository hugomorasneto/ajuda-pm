import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { devices, expect } from '@playwright/test'
import { createClient } from '@supabase/supabase-js'
import { parseLinearCsv } from '../src/utils/linearCsv.js'

const api = 'http://127.0.0.1:54321'
const csvHeaders = ['ID', 'Team', 'Title', 'Description', 'Status', 'Project ID', 'Project', 'Labels',
  'Cycle Number', 'Cycle Name', 'Parent issue', 'URL']
const project = '526df4d0-9f27-43e1-906c-e317cc05651a'
const otherProject = '1a9d469d-ec7e-4faf-95ef-0ae58477016b'
const password = 'import-fictional-password'
const originalTitle = '  Integração, com "aspas" e ação  '
const rawCriteria = '- [ ] Validar "ação", com vírgula\r\n  continuação\r\n\r\n'
const rawDescription = '  Notas iniciais\r\n## Contexto\r\n Contexto preservado.\r\n'
  + '## História de usuário\r\n  Como cliente, quero revisar.\r\n### Detalhes\r\n Texto aninhado.\r\n'
  + '## Checklist de critérios de aceite\r\n' + rawCriteria + '## Sem mapeamento\r\nTexto final.  '

function checked(result) {
  assert.equal(result.error, null, result.error?.message + ' ' + JSON.stringify(result.error?.details))
  return result.data
}

function makeCsv(records) {
  return [csvHeaders.join(','), ...records.map((record) =>
    record.map((field) => '"' + field.replaceAll('"', '""') + '"').join(','))].join('\r\n')
}

function issue(id, title, description, status = 'Pronto para planning') {
  return [id, 'Time fictício', title, description, status, 'source-123', 'Projeto fictício',
    'Frontend, Integração', '5', 'Ciclo fictício', 'TESTE-999', '']
}

function request(client, rows, options = {}) {
  return client.rpc('linear_story_import_batch', {
    p_project_id: options.projectId ?? project,
    p_scope: options.scope ?? 'workspace-teste',
    p_rows: rows,
    p_request_id: options.requestId ?? null,
    p_expected_scope: options.expectedScope ?? null,
    p_updates: options.updates ?? {},
    p_include_canceled: options.includeCanceled ?? false,
  })
}

const states = (result) => result.rows.map(({ state }) => state)

async function testBrowser({ browser, output, site, ownerEmail, owner, sql }) {
  for (const [viewport, options, language] of [
    ['desktop', { viewport: { width: 1440, height: 900 } }, 'pt-BR'],
    ['celular', { ...devices['Pixel 7'], viewport: { width: 390, height: 844 } }, 'en'],
  ]) {
    const pt = language === 'pt-BR'
    const context = await browser.newContext(options)
    await context.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort())
    const page = await context.newPage()
    const exceptions = []
    const consoleErrors = []
    page.on('pageerror', (error) => exceptions.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text() + ' ' + message.location().url)
    })
    const destination = '/projetos/' + project + '?lang=' + language + '#historias-projeto'
    await page.goto(site + '/login?' + new URLSearchParams({ lang: language, from: destination }))
    await page.getByRole('button', { name: pt ? 'Recusar opcionais' : 'Reject optional' }).click()
    await page.locator('#email').fill(ownerEmail)
    await page.locator('#password').fill(password)
    await page.locator('button[type="submit"]').click()
    await expect(page).toHaveURL(site + destination)
    const accept = page.getByRole('button', { name: pt ? 'Aceitar os Termos e continuar' : 'Accept the Terms and continue' })
    if (pt) await accept.click()

    const stories = page.locator('#historias-projeto')
    const action = pt ? 'Importar cards' : 'Import cards'
    const open = stories.getByRole('button', { name: action, exact: true })
    await expect(open).toBeVisible()
    await expect(page).toHaveTitle(/ProdForge/)
    await open.focus()
    await page.keyboard.press('Enter')
    const panel = stories.getByRole('region', { name: pt ? 'Importar cards do Linear' : 'Import Linear cards' })
    const file = panel.getByLabel(pt ? 'Arquivo CSV' : 'CSV file')
    await expect(file).toBeFocused()
    const title = pt ? 'Integração de teste' : 'Mobile test card'
    const id = pt ? 'UI-1' : 'UI-2'
    await file.setInputFiles({
      name: 'exportacao-ficticia.csv', mimeType: 'text/csv',
      buffer: Buffer.from(makeCsv([
        issue(id, title, pt ? rawDescription : '  Tarefa sem critérios.\r\n', pt ? 'Pronto para planning' : 'Desconhecido'),
        issue('UI-9', 'Canceled fixture', '', 'Canceled'),
      ])),
    })
    const preview = panel.getByRole('heading', { name: pt ? 'Prévia da importação' : 'Import preview' })
    await expect(preview).toBeFocused()
    assert.ok(await preview.evaluate((element) => {
      const bars = document.querySelector('.workspace-topbar')?.getBoundingClientRect()
      const title = element.getBoundingClientRect()
      return title.top >= (bars?.bottom ?? 0) - 1 && title.bottom <= innerHeight
    }), 'The sticky header does not cover focus')
    const minimumContrast = await panel.evaluate((element) => {
      const luminance = (css) => {
        const channels = css.match(/[\d.]+/g).slice(0, 3).map((channel) => Number(channel) / 255)
        return channels.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
          .reduce((total, value, index) => total + value * [0.2126, 0.7152, 0.0722][index], 0)
      }
      return Math.min(...[...element.querySelectorAll('h4, input[type=file], .linear-import__counts li')].map((target) => {
        const foreground = luminance(getComputedStyle(target).color)
        const bg = target.matches('h4') ? element : target
        const background = luminance(getComputedStyle(bg).backgroundColor)
        return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)
      }))
    })
    assert.ok(minimumContrast >= 4.5, `Import preview contrast ${minimumContrast}`)
    await expect(panel.getByText('TESTE-999', { exact: true })).toHaveCount(2)
    const canceledCount = panel.locator('.linear-import__counts')
      .getByText(pt ? 'Cancelados ignorados' : 'Canceled and skipped', { exact: true })
    await expect(canceledCount).toBeVisible()
    if (!pt) {
      const canceled = panel.getByRole('checkbox', { name: 'Include canceled cards' })
      await canceled.check()
      await expect(panel.getByText('Canceled in Linear. A new card will go into the initial column.')).toBeVisible()
      await canceled.uncheck()
      await expect(canceledCount).toBeVisible()
    }
    const comparison = panel.getByText(pt ? 'Comparar textos' : 'Compare texts', { exact: true }).first()
    await comparison.focus()
    await page.keyboard.press('Enter')
    await expect(panel.getByText(pt ? 'Descrição original' : 'Original description', { exact: true }).first()).toBeVisible()
    const dimensions = await panel.evaluate((element) => {
      const bounds = element.getBoundingClientRect()
      return { left: bounds.left, right: bounds.right, viewport: innerWidth, document: document.documentElement.scrollWidth,
        overflowing: [...element.querySelectorAll('*')].filter((child) => child.getBoundingClientRect().right > innerWidth + 1)
          .slice(0, 8).map((child) => child.className || child.tagName) }
    })
    const screenshot = resolve(output, 'linear-' + viewport + '.png')
    await preview.evaluate((element) => element.scrollIntoView({ block: 'start', behavior: 'instant' }))
    await page.screenshot({ path: screenshot, scale: 'css' })
    assert.ok(dimensions.left >= 0 && dimensions.right <= dimensions.viewport + 1 && dimensions.document <= dimensions.viewport + 1,
      `No horizontal overflow for ${viewport}: ${JSON.stringify(dimensions)}; ${screenshot}`)
    await panel.getByRole('button', { name: action, exact: true }).press('Enter')
    await expect(panel.getByRole('heading', { name: pt ? 'Resultado da importação' : 'Import results' })).toBeFocused()
    const story = checked(await owner.from('user_stories').select('id, acceptance_criteria, user_story, import_source')
      .eq('title', title).single())
    assert.equal(story.acceptance_criteria, pt ? rawCriteria : null)
    const toolUrl = site + '/tool?' + new URLSearchParams({ storyId: story.id, lang: language })
    await page.goto(toolUrl)
    if (!pt) {
      const artifactTab = page.getByRole('button', { name: 'Artifact', exact: true })
      if (await artifactTab.isVisible()) await artifactTab.click()
    }
    const document = page.locator('.story-document')
    await expect(document.getByText((pt ? 'Importado do Linear · ' : 'Imported from Linear · ') + id)).toBeVisible()
    if (!pt) {
      await expect(document.getByText('No acceptance criteria were provided.')).toBeVisible()
    }
    const edit = pt ? 'Editar título' : 'Edit title'
    const save = pt ? 'Salvar ajustes' : 'Save changes'
    let secondPage
    if (pt) {
      secondPage = await context.newPage()
      await secondPage.goto(toolUrl)
      const secondDocument = secondPage.locator('.story-document')
      await secondDocument.getByRole('button', { name: edit }).click()
      await secondDocument.getByRole('textbox', { name: edit }).fill('Edição concorrente da outra aba')
    }
    await document.getByRole('button', { name: edit }).click()
    await document.getByRole('textbox', { name: edit }).fill(title + '  revisado  ')
    await document.getByRole('button', { name: save }).click()
    await expect(document.getByText(pt ? 'Alterações salvas' : 'Changes saved', { exact: true })).toBeVisible()
    if (secondPage) {
      await secondPage.locator('.story-document').getByRole('button', { name: save }).click()
      await expect(secondPage.getByText(/Esta história mudou em outra aba/)).toBeVisible()
      await secondPage.close()
      await page.goto(site + '/roda?' + new URLSearchParams({ projectId: project, lang: language }))
      const option = page.locator('.project-detail-page__campfire-story-option').filter({ hasText: title }).getByRole('checkbox')
      await expect(option).not.toBeChecked()
      await option.check()
      await expect(option).toBeChecked()
    }
    const saved = checked(await owner.from('user_stories')
      .select('title, acceptance_criteria, user_story, import_source').eq('id', story.id).single())
    assert.deepEqual(saved, { title: title + '  revisado  ', acceptance_criteria: story.acceptance_criteria,
      user_story: story.user_story, import_source: story.import_source })
    assert.deepEqual(exceptions, [])
    assert.deepEqual(consoleErrors, [])
    await context.close()
    console.log(`PASS browser ${viewport} ${language}: keyboard, focus, preview, receipt, literal title edit, retained description and criteria`)
  }
  assert.equal(sql('select count(*) from public.planning_poker_sessions'), '1', 'Browser imports did not create a Roda')
}

export async function testLinearStoryImport({ browser, output, serviceJwt, site, sql }) {
  const adminClient = createClient(api, serviceJwt, { auth: { persistSession: false } })
  async function authenticatedFixture(name) {
    const email = name + '@example.test'
    const { user } = checked(await adminClient.auth.admin.createUser({ email, password, email_confirm: true }))
    const client = createClient(api, 'test-anon-key', { auth: { persistSession: false } })
    checked(await client.auth.signInWithPassword({ email, password }))
    return { client, id: user.id, email }
  }
  const { client: owner, id: ownerId, email: ownerEmail } = await authenticatedFixture('owner-linear')
  const { client: viewer, id: viewerId } = await authenticatedFixture('viewer-linear')
  const { client: other, id: otherId } = await authenticatedFixture('other-linear')
  const { client: manager, id: managerId } = await authenticatedFixture('admin-linear')
  const anon = createClient(api, 'test-anon-key', { auth: { persistSession: false } })
  sql(`insert into public.projects(id, owner_id, name) values
    ('${project}', '${ownerId}', 'Projeto de importação fictício'),
    ('${otherProject}', '${otherId}', 'Outro projeto fictício');
    insert into public.project_members(project_id, user_id, role) values
    ('${project}', '${viewerId}', 'viewer'), ('${project}', '${managerId}', 'admin');
    update public.profiles set forge_limit_override = 0 where id = '${ownerId}';`)

  const first = issue('TESTE-1', originalTitle, rawDescription)
  first[11] = 'https://linear.app/workspace-teste/issue/TESTE-1/integracao'
  const long = 'Árvore e ação, sem edição.\r\n'.repeat(4200) + '  fim  '
  const rows = parseLinearCsv(makeCsv([
    first, issue('TESTE-2', 'Tarefa técnica', long, 'Revisão'),
    issue('TESTE-3', 'Cancelado', '', 'Cancelado'), issue('', 'Sem identificador', ''),
    issue('TESTE-4', '', ''), issue('TESTE-5', 'Duplicado A', ''), issue('teste-5', 'Duplicado B', ''),
    issue('TESTE-6', 'Sem descrição', '', ''),
  ]))
  rows[1].url = 'https://linear.app.fake/issue/TESTE-2/evil'
  const preview = checked(await request(owner, rows))
  assert.deepEqual(states(preview), ['new', 'new', 'canceled', 'incomplete', 'incomplete', 'duplicate', 'duplicate', 'new'])
  assert.equal(preview.saved_scope, null)
  assert.equal(preview.rows[0].destination, 'ready_for_estimation')
  assert.equal(preview.rows[1].destination, 'created')
  assert.equal(preview.rows[0].fields.acceptance_criteria, rawCriteria)
  assert.equal(preview.rows[0].fields.user_story, '  Como cliente, quero revisar.\r\n### Detalhes\r\n Texto aninhado.\r\n')
  assert.equal(preview.rows[0].source.parent, 'TESTE-999')
  assert.equal(preview.rows[0].source.url, first[11])
  assert.ok(preview.rows[1].warnings.includes('invalid_url'))
  assert.ok(preview.rows[1].warnings.includes('unknown_status'))
  assert.ok(preview.rows[7].warnings.includes('missing_description'))
  const canceledIncluded = checked(await request(owner, [rows[2]], { includeCanceled: true })).rows[0]
  assert.equal(canceledIncluded.state, 'new')
  assert.equal(canceledIncluded.destination, 'created')
  assert.ok(canceledIncluded.warnings.includes('canceled_source'))
  assert.equal(preview.rows[1].source.description, long)
  const adversarial = [
    '## Critérios de aceite\nTexto A.\n## Checklist de critérios de aceite\nTexto B.',
    '~~~md\n## Critérios de aceite\nDentro do código\n~~~\n## Objetivo\rObjetivo literal  ',
    'Contexto\r\n---\r\n  Contexto literal.\r\n\r\nRegras:\r\n---\r\n  Regra literal.  ',
  ].map((description, index) => ({ ...rows[0], id: 'META-' + index, description }))
  const mapped = checked(await request(owner, adversarial)).rows
  assert.deepEqual(mapped[0].ambiguous, ['acceptance_criteria'])
  assert.equal(mapped[1].fields.acceptance_criteria, undefined)
  assert.equal(mapped[1].fields.objective, 'Objetivo literal  ')
  assert.equal(mapped[2].fields.input_context, '  Contexto literal.\r\n\r\n')
  assert.equal(mapped[2].fields.business_rules, '  Regra literal.  ')
  for (const identity of [anon, viewer, other]) {
    assert.ok((await request(identity, rows)).error, 'Preview requires a manager for this project')
    assert.ok((await request(identity, rows, { requestId: randomUUID() })).error)
  }
  assert.ok((await request(owner, rows, { projectId: otherProject })).error)
  assert.ok((await owner.from('user_stories')
    .insert({ project_id: project, user_id: ownerId, title: 'Direct', input_context: '', input_requirements: '', user_story: '' })).error)
  assert.equal(checked(await owner.rpc('get_story_generation_usage')).effective_limit, 0)
  assert.equal(sql('select count(*) from public.user_stories'), '0', 'Preview did not write stories')

  const left = randomUUID()
  const right = randomUUID()
  const receipts = (await Promise.all([request(owner, rows, { requestId: left }),
    request(owner, rows, { requestId: right })])).map(checked)
  assert.deepEqual(receipts.map((receipt) => receipt.rows[0].state).sort(), ['already', 'imported'])
  assert.deepEqual(checked(await request(owner, rows, { requestId: left })), receipts[0])
  assert.ok((await request(owner, rows.slice(0, 1), { requestId: left })).error)
  assert.equal(sql('select count(*) from public.user_story_generation_requests'), '0')
  assert.equal(sql('select count(*) from public.planning_poker_sessions'), '0')
  assert.equal(sql('select count(*) from story_import_private.receipts'), '2')
  assert.equal(sql(`select bool_and(not (item ? 'source' or item ? 'title' or item ? 'description'))
    from story_import_private.receipts cross join lateral jsonb_array_elements(results) item`), 't')
  const saved = checked(await owner.from('user_stories').select('*').eq('project_id', project))
  assert.equal(saved.length, 3)
  const imported = saved.find((story) => story.import_source.id === 'TESTE-1')
  const technical = saved.find((story) => story.import_source.id === 'TESTE-2')
  assert.equal(imported.title, originalTitle)
  assert.equal(imported.user_id, ownerId)
  assert.equal(imported.version_number, 1)
  assert.equal(imported.import_source.description, rawDescription)
  assert.equal(imported.import_source.labels, 'Frontend, Integração')
  assert.equal(imported.acceptance_criteria, rawCriteria)
  assert.equal(technical.user_story, long)
  assert.equal(technical.input_requirements, '')
  assert.equal(technical.acceptance_criteria, null)
  assert.deepEqual(checked(await other.from('user_stories').select('id').eq('project_id', project)), [])
  assert.equal(checked(await other.rpc('get_linear_story_import_origin', { p_project_id: otherProject })), null)
  checked(await request(other, [rows[0]], { projectId: otherProject, scope: 'outro-workspace', requestId: randomUUID() }))
  assert.equal(checked(await owner.rpc('get_linear_story_import_origin', { p_project_id: project })), 'workspace-teste')
  assert.equal(checked(await other.rpc('get_linear_story_import_origin', { p_project_id: otherProject })), 'outro-workspace')
  assert.deepEqual(states(checked(await request(owner, [rows[0]], { scope: 'outro-workspace' }))), ['scope_conflict'])
  sql(`delete from public.project_members where project_id = '${otherProject}' and user_id = '${otherId}'`)
  assert.deepEqual(checked(await other.from('user_stories').select('id').eq('project_id', otherProject)), [])

  sql(`create function public.linear_fixture_failure() returns trigger language plpgsql as $$
    begin if new.import_source->>'id' = 'ABORT-2' then raise exception 'Expected fixture failure'; end if; return new; end;
    $$;
    create trigger linear_fixture_failure before insert on public.user_stories
    for each row execute function public.linear_fixture_failure();`)
  const aborted = await request(owner, [{ ...rows[0], id: 'ABORT-1' }, { ...rows[0], id: 'ABORT-2' }], {
    requestId: randomUUID(), expectedScope: 'workspace-teste',
  })
  assert.match(aborted.error.message, /Expected fixture failure/)
  assert.equal(sql("select count(*) from story_import_private.identities where external_id like 'ABORT-%'"), '0')
  assert.equal(sql("select count(*) from public.user_stories where import_source->>'id' like 'ABORT-%'"), '0')
  assert.equal(sql('select count(*) from story_import_private.receipts'), '3')
  sql('drop trigger linear_fixture_failure on public.user_stories; drop function public.linear_fixture_failure()')

  const columns = checked(await owner.rpc('list_project_kanban_board', { p_project_id: project }))
  const placed = columns.find((item) => item.story_id === imported.id)
  assert.equal(placed.column_status_base, 'ready_for_estimation')
  const roda = checked(await owner.rpc('create_planning_poker_session', {
    p_project_id: project, p_name: 'Roda manual fictícia', p_user_story_ids: [imported.id],
  }))[0]
  assert.ok(roda.id)
  const updatedRows = [{ ...rows[0], title: 'Título novo do Linear' }]
  const changed = checked(await request(owner, updatedRows)).rows[0]
  assert.equal(changed.state, 'changed')
  assert.equal(changed.previous.title, originalTitle)
  assert.equal(checked(await request(manager, updatedRows)).rows[0].token, null)
  assert.deepEqual(states(checked(await request(manager, updatedRows, { requestId: randomUUID() }))), ['changed'])
  const stale = { requestId: randomUUID(), expectedScope: 'workspace-teste', updates: { 1: changed.token } }
  checked(await owner.from('user_stories').update({ title: 'Título ajustado no ProdForge' }).eq('id', imported.id))
  assert.equal((await request(owner, updatedRows, stale)).error.code, '40001')
  const refreshed = checked(await request(owner, updatedRows)).rows[0]
  assert.equal(refreshed.local_edit, true)
  assert.equal(refreshed.current.title, 'Título ajustado no ProdForge')
  assert.deepEqual(states(checked(await request(owner, updatedRows,
    { ...stale, requestId: randomUUID(), updates: { 1: refreshed.token } }))), ['updated'])
  const newStory = checked(await owner.from('user_stories').select('*').eq('previous_version_id', imported.id).single())
  assert.equal(newStory.version_number, 2)
  assert.equal(newStory.story_group_id, imported.story_group_id)
  assert.equal(newStory.estimation_status, 'ready_for_estimation')
  const afterPlacement = checked(await owner.rpc('list_project_kanban_board', { p_project_id: project }))
    .find((item) => item.story_id === newStory.id)
  assert.equal(afterPlacement.column_id, placed.column_id)
  assert.equal(afterPlacement.story_position, placed.story_position)
  assert.equal(sql(`select user_story_id from public.planning_poker_session_stories where session_id = '${roda.id}'`), imported.id)
  assert.equal((await owner.rpc('create_planning_poker_session', {
    p_project_id: project, p_name: 'Roda duplicada', p_user_story_ids: [newStory.id],
  })).error.code, '40001')
  assert.equal((await owner.from('user_stories').update({ title: 'Edição obsoleta' }).eq('id', imported.id)).error.code, '40001')
  sql(`update public.planning_poker_session_stories set status = 'estimated', final_estimate = '5'
    where session_id = '${roda.id}';`)
  assert.equal(sql(`select estimation_status from public.user_stories where id = '${newStory.id}'`), 'estimated')
  assert.equal(sql(`select final_estimate from public.planning_poker_session_stories where session_id = '${roda.id}'`), '5')
  const ready = checked(await owner.rpc('search_user_story_groups', {
    p_user_id: ownerId, p_project_id: project, p_project_filter: 'project', p_estimation_status: 'ready_for_estimation',
  }))
  assert.deepEqual(ready, [], 'A ready historical version must not reappear')
  const thirdRows = [{ ...updatedRows[0], title: 'Outra alteração de origem' }]
  const nextToken = checked(await request(owner, thirdRows)).rows[0].token
  const parallelUpdates = await Promise.all(
    Array.from({ length: 2 }, () => request(owner, thirdRows, {
      requestId: randomUUID(), expectedScope: 'workspace-teste', updates: { 1: nextToken },
    })),
  )
  assert.equal(parallelUpdates.filter(({ error }) => error?.code === '40001').length, 1)
  assert.deepEqual(states(checked(parallelUpdates.find(({ error }) => !error))), ['updated'])
  const thirdStory = checked(await owner.from('user_stories').select('version_number, estimation_status')
    .eq('previous_version_id', newStory.id).single())
  assert.deepEqual(thirdStory, { version_number: 3, estimation_status: 'estimated' })
  assert.equal(sql(`select final_estimate from public.planning_poker_session_stories where session_id = '${roda.id}'`), '5')
  const conflictedScope = checked(await request(owner, [rows[0]], {
    scope: 'outro-workspace', expectedScope: 'workspace-teste', requestId: randomUUID(),
  }))
  assert.deepEqual(states(conflictedScope), ['scope_conflict'])
  assert.equal(checked(await owner.rpc('get_linear_story_import_origin', { p_project_id: project })), 'workspace-teste')
  console.log('PASS local GoTrue/PostgREST/PostgreSQL: mapping, authorization, isolation, quota, replay, concurrency, rollback, stale edits, Kanban and estimated versions')
  await testBrowser({ browser, output, site, ownerEmail, owner, sql })
}
