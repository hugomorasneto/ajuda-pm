import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { devices, expect } from '@playwright/test'
import { createClient } from '@supabase/supabase-js'

const api = 'http://127.0.0.1:54321'
const password = 'fictional-practice-password'
const localClient = key => createClient(api, key, { auth: { persistSession: false } })
const checked = ({ data, error }) => { assert.equal(error, null, error?.message); return data }
const visible = locator => expect(locator).toBeVisible({ timeout: 18000 })
const button = (page, name) => page.getByRole('button', { name, exact: true })

export async function testPlanningParticipation({ browser, output, serviceJwt, site, sql, release }) {
  const admin = localClient(serviceJwt)
  const projectId = randomUUID()
  const storyIds = [randomUUID(), randomUUID()]
  const contexts = []
  async function actor(name) {
    const email = name + '@example.test'
    const { user } = checked(await admin.auth.admin.createUser({ email, password, email_confirm: true }))
    const client = localClient('test-anon-key')
    checked(await client.auth.signInWithPassword({ email, password }))
    sql(`insert into public.local_legal_acceptances(user_id,version,language,source)
      values ('${user.id}','${release.version}','pt-BR','session')`)
    return { email, client, id: user.id }
  }
  const [host, voter, third, outsider, observer] = await Promise.all(
    ['host', 'voter', 'third', 'outsider', 'observer'].map(actor))
  sql(`insert into public.projects(id,owner_id,name) values ('${projectId}','${host.id}','Projeto fictício');
    insert into public.project_members(project_id,user_id,role) values
      ${[voter, third, observer].map(person => `('${projectId}','${person.id}','viewer')`).join(',')};
    insert into public.user_stories(id,user_id,project_id,title,input_context,input_requirements,user_story,estimation_status) values
      ${storyIds.map((id,i) => `('${id}','${host.id}','${projectId}','Caso fictício ${i+1}','Contexto','','História','ready_for_estimation')`).join(',')}`)
  const room = checked(await host.client.rpc('create_planning_poker_session', {
    p_project_id: projectId, p_name: 'Ensaio de participação', p_user_story_ids: storyIds,
  }))[0]
  const items = checked(await host.client.from('planning_poker_session_stories').select('id').eq('session_id', room.id).order('position'))
  const practice = (person, action, card = null) => person.client.rpc('planning_poker_practice',
    { p_session_id: room.id, p_action: action, p_card: card })
  const defer = (person, roundId, question) => person.client.rpc('defer_planning_poker_question',
    { p_round_id: roundId, p_question: question })
  const startRound = () => host.client.rpc('start_planning_poker_round', { p_session_story_id: items[0].id })
  const destination = '/projetos/' + projectId + '/roda/' + room.id + '?lang=pt-BR'
  const pageErrors = []
  async function enter(person, mobile = false) {
    const context = await browser.newContext(mobile ? devices['Pixel 7'] : { viewport: { width: 1440, height: 900 } })
    contexts.push(context)
    await context.route(url => url.hostname !== '127.0.0.1', route => route.abort())
    const page = await context.newPage()
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.goto(site + '/login?' + new URLSearchParams({ lang: 'pt-BR', from: destination }))
    await button(page, 'Recusar opcionais').click()
    await page.locator('#email').fill(person.email)
    await page.locator('#password').fill(password)
    await page.locator('button[type=submit]').click()
    await visible(page.getByRole('heading', { name: 'Ensaio de participação' }))
    return page
  }
  try {
    const [desk, mobile, peer] = await Promise.all([enter(host), enter(voter, true), enter(third)])
    checked(await observer.client.rpc('join_planning_poker_session', { p_session_id: room.id, p_role: 'observer' }))
    assert.ok((await practice(outsider, 'start')).error)
    assert.ok((await practice(voter, 'start')).error)
    checked(await host.client.rpc('present_planning_poker_story', { p_session_story_id: items[1].id }))
    await button(desk, 'Aquecer por 1 minuto').press('Enter')
    await visible(button(mobile, '3'))
    assert.ok((await practice(observer, 'vote', '3')).error)
    assert.ok((await startRound()).error)
    assert.ok((await practice(voter, 'vote', 'invalid')).error)
    await button(mobile, '3').click()
    await expect(button(mobile, '3')).toHaveAttribute('aria-pressed', 'true')
    const secondTab = await mobile.context().newPage()
    await secondTab.goto(site + destination)
    await expect(button(secondTab, '3')).toHaveAttribute('aria-pressed', 'true', { timeout: 18000 })
    await button(mobile, '5').press('Enter')
    await button(peer, '8').click()
    await button(desk, '5').click()
    await expect(button(mobile, '5')).toHaveAttribute('aria-pressed', 'true')
    await expect(button(secondTab, '5')).toHaveAttribute('aria-pressed', 'true', { timeout: 18000 })
    await secondTab.close()
    assert.deepEqual(checked(await voter.client.from('planning_poker_practice_votes').select('card')), [{ card: '5' }])
    assert.deepEqual(checked(await outsider.client.from('planning_poker_practice_votes').select('card')), [])
    assert.equal(checked(await host.client.from('planning_poker_sessions').select('warmup_distribution').eq('id',room.id).single()).warmup_distribution, null)
    await mobile.reload()
    await expect(button(mobile, '5')).toHaveAttribute('aria-pressed','true', { timeout: 15000 })
    sql(`update public.planning_poker_sessions set warmup_ends_at = now() where id = '${room.id}'`)
    assert.ok((await practice(voter,'vote','8')).error)
    await button(desk, 'Revelar cartas do aquecimento').click()
    await visible(peer.getByText('5 — total de votos: 2'))
    await visible(peer.getByText('8 — total de votos: 1'))
    await button(desk, 'Começar a primeira história').click()
    await visible(button(desk, 'Abrir votação'))
    await visible(desk.getByRole('heading', { name: 'Caso fictício 1', exact: true }))
    for (const table of ['rounds','results','practice_votes']) {
      assert.equal(sql(`select count(*) from public.planning_poker_${table} where session_id = '${room.id}'`), '0')
    }
    assert.ok((await practice(host, 'start')).error)
    console.log('PASS shared timed warm-up, private ballots, observer, isolation and zero story estimates')

    await button(desk, 'Abrir votação').click()
    await visible(mobile.getByRole('heading', { name: 'Caso fictício 1', exact: true }))
    const focus = mobile.locator('.planning-poker-room__story-focus')
    await expect(focus.getByRole('button', { name: '3', exact: true })).toBeEnabled({ timeout: 18000 })
    const title = await focus.getByRole('heading', { name: 'Caso fictício 1' }).boundingBox()
    const action = await focus.getByText('Escolha sua carta', { exact: true }).boundingBox()
    assert.ok(action.y >= title.y && action.y - title.y < 150, 'Story title and voter prompt stay together on mobile')
    assert.match(await focus.ariaSnapshot(), /group "Cartas de estimativa"/)
    await focus.getByRole('button', { name: '3', exact: true }).press('Enter')
    await visible(mobile.getByText('Você escolheu 3'))
    await button(mobile, 'Alterar voto').press('Enter')
    await expect(button(mobile, '3')).toBeFocused()
    await button(mobile, 'Não sei').press('Enter')
    await button(peer, '8').click()
    await button(desk, '5').click()
    await visible(desk.getByText('Todos responderam'))
    await visible(mobile.getByText('Você escolheu Não sei'))
    await mobile.reload()
    await visible(mobile.getByText('Você escolheu Não sei'))
    const roundId = sql(`select id from public.planning_poker_rounds where session_id = '${room.id}'`)
    assert.deepEqual(checked(await voter.client.from('planning_poker_votes').select('vote_value').eq('round_id',roundId)), [])
    assert.equal(checked(await third.client.rpc('my_planning_poker_card', { p_round_id: roundId })), '8')
    assert.equal(checked(await outsider.client.rpc('my_planning_poker_card', { p_round_id: roundId })), null)
    await expect(peer.getByText('Você escolheu Não sei')).toHaveCount(0)
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    await mobile.screenshot({ path: join(output,'roda-voto-celular.png') })
    await button(desk,'Revelar votos').click()
    await visible(peer.getByRole('heading', { name: 'O que precisamos esclarecer?' }))
    await visible(mobile.getByRole('heading', { name: 'O que precisamos esclarecer?' }))
    await button(desk, 'Votar novamente').click()
    await visible(button(mobile, 'Não sei'))
    await button(mobile, 'Não sei').click()
    await visible(mobile.getByText('Você escolheu Não sei'))
    await visible(desk.getByText('1 de 3 votantes respondeu', { exact: true }))
    await button(desk,'Revelar votos').click()
    await visible(desk.getByRole('heading', { name: 'O que precisamos esclarecer?' }))
    const latest = sql(`select id from public.planning_poker_rounds where session_id = '${room.id}' order by round_number desc limit 1`)
    const question = 'Quem confirma o recebimento do aviso?'
    assert.ok((await defer(host,roundId,question)).error)
    assert.ok((await defer(voter,latest,question)).error)
    assert.ok((await defer(outsider,latest,question)).error)
    assert.ok((await defer(host,latest,' ')).error)
    assert.ok((await defer(host,latest,'\t\n')).error)
    assert.ok((await defer(host,latest,'a'.repeat(281))).error)
    // A revealed round created before shared story presentation has no pointer.
    sql(`update public.planning_poker_sessions set presented_story_id = null where id = '${room.id}'`)
    await desk.getByText('Retomar depois', { exact: true }).press('Enter')
    await desk.getByLabel('Pergunta para retomar esta história').fill(question)
    await button(desk,'Guardar pergunta e seguir').press('Enter')
    await visible(mobile.getByRole('heading',{ name:'Caso fictício 2', exact:true }))
    assert.ok((await defer(host,latest,'Outra pergunta')).error)
    await button(desk,'Abrir votação').click()
    await visible(button(peer,'5'))
    await button(peer,'5').click()
    await visible(peer.getByText('Você escolheu 5'))
    await button(desk,'Revelar votos').click()
    await desk.getByRole('textbox', { name: 'Valor final' }).fill('5')
    await button(desk,'Selar Estimativa').click()
    const summary = desk.locator('.planning-poker-room__final-summary')
    await visible(summary.getByText(question, { exact: false }))
    await visible(desk.getByText('2/2 histórias analisadas', { exact: true }).first())
    await desk.reload()
    await visible(summary.getByText(question, { exact: false }))
    await desk.screenshot({ path: join(output,'roda-resumo-desktop.png') })
    assert.equal(sql(`select count(*) from public.planning_poker_results where session_id = '${room.id}'`),'1')
    const newRoom = checked(await host.client.rpc('create_planning_poker_session', {
      p_project_id: projectId, p_name: 'Treino interrompido', p_user_story_ids: [storyIds[0]],
    }))[0]
    const practiceAgain = (action, card) => host.client.rpc('planning_poker_practice', {
      p_session_id: newRoom.id, p_action: action, p_card: card,
    })
    const starts = await Promise.all([practiceAgain('start', null), practiceAgain('start', null)])
    assert.equal(starts.filter(result => !result.error).length, 1)
    checked(await voter.client.rpc('join_planning_poker_session', { p_session_id: newRoom.id }))
    sql(`delete from public.project_members where project_id = '${projectId}' and user_id = '${voter.id}'`)
    const removedVote = await voter.client.rpc('planning_poker_practice', {
      p_session_id: newRoom.id, p_action: 'vote', p_card: '3',
    })
    assert.ok(removedVote.error)
    const ballots = await Promise.all([practiceAgain('vote', '3'), practiceAgain('vote', '5')])
    ballots.forEach(checked)
    assert.equal(sql(`select count(*) from public.planning_poker_practice_votes where session_id = '${newRoom.id}'`),'1')
    checked(await practiceAgain('reveal', null))
    const closed = checked(await host.client.rpc('complete_planning_poker_session', { p_session_id: newRoom.id }))[0]
    assert.equal(closed.warmup_distribution, null)
    assert.equal(closed.warmup_phase, 'finished')
    assert.equal(sql(`select count(*) from public.planning_poker_practice_votes where session_id = '${newRoom.id}'`),'0')
    assert.deepEqual(pageErrors,[])
    console.log('PASS three signed-in voters, keyboard, private selection after reload, discussion, stale round, synced next case and durable summary')
  } finally {
    await Promise.all(contexts.map(context => context.close()))
  }
}
