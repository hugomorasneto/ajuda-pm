import { handleProjectAnalysisRequest } from './index.ts'

Deno.test('project analysis checks session and membership before calling the provider', async () => {
  const projectId = 'ab000000-0000-0000-0000-000000000001'
  const config = {
    SUPABASE_URL: 'http://supabase.test',
    SUPABASE_ANON_KEY: 'local-test-key',
    GEMINI_API_KEY: 'local-test-gemini-key',
  }
  const prior = Object.keys(config).map(key => [key, Deno.env.get(key)] as const)
  const originalFetch = globalThis.fetch
  const check = (actual: unknown, expected: unknown) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error('Expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual))
    }
  }

  try {
    for (const [key, value] of Object.entries(config)) Deno.env.set(key, value)
    const calls: string[] = []
    let authStatus = 401
    let membership: boolean | null = false
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      calls.push(url.pathname)
      if (url.pathname === '/auth/v1/user') {
        return Response.json({ id: 'member-id', role: 'authenticated' }, { status: authStatus })
      }
      if (url.pathname === '/rest/v1/rpc/is_project_member') {
        const request = new Request(url, init as RequestInit)
        check(await request.json(), { p_project_id: projectId })
        check(request.headers.get('Authorization'), 'Bearer sample-session')
        return Response.json(membership, { status: membership === null ? 503 : 200 })
      }
      return Response.json({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ summary: 'Synthetic result' }) }] } }],
      })
    }

    async function analyze(authorization = 'Bearer sample-session') {
      calls.length = 0
      return await handleProjectAnalysisRequest(new Request('http://local.test/analyze-project', {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: { id: projectId, name: 'Test project' }, stories: [{ title: 'Example story' }] }),
      }))
    }

    check((await analyze('')).status, 401)
    check(calls, [])
    check((await analyze()).status, 401)
    check(calls, ['/auth/v1/user'])

    authStatus = 200
    const denied = await analyze()
    check(denied.status, 403)
    check((await denied.json()).code, 'PROJECT_ACCESS')
    check(calls, ['/auth/v1/user', '/rest/v1/rpc/is_project_member'])

    membership = null
    check((await analyze()).status, 500)
    check(calls, ['/auth/v1/user', '/rest/v1/rpc/is_project_member'])

    membership = true
    const allowed = await analyze()
    check(allowed.status, 200)
    check(calls.length, 3)
    check((await allowed.json()).summary, 'Synthetic result')
  } finally {
    globalThis.fetch = originalFetch
    for (const [key, value] of prior) {
      if (value === undefined) Deno.env.delete(key)
      else Deno.env.set(key, value)
    }
  }
})
