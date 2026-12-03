type AuthenticatedUser =
  | { status: 'authenticated'; userId: string }
  | { status: 'unauthorized' | 'unavailable' }

export async function getAuthenticatedUser(req: Request): Promise<AuthenticatedUser> {
  const authorization = req.headers.get('Authorization')
  if (!authorization?.startsWith('Bearer ') || !authorization.slice(7).trim()) {
    return { status: 'unauthorized' }
  }

  const url = Deno.env.get('SUPABASE_URL')
  const apiKey = Deno.env.get('SUPABASE_ANON_KEY')
  if (!url || !apiKey) return { status: 'unavailable' }

  try {
    const response = await fetch(new URL('/auth/v1/user', url), {
      headers: { Authorization: authorization, apikey: apiKey },
      signal: AbortSignal.timeout(5000),
    })

    if (!response.ok) {
      await response.body?.cancel()
    }
    if (response.status === 401 || response.status === 403) {
      return { status: 'unauthorized' }
    }
    if (!response.ok) return { status: 'unavailable' }

    const user = await response.json()
    if (typeof user?.id !== 'string' || !user.id || user.role !== 'authenticated') {
      return { status: 'unauthorized' }
    }

    return { status: 'authenticated', userId: user.id }
  } catch {
    return { status: 'unavailable' }
  }
}
