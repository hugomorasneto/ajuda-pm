import { supabase } from '../lib/supabaseClient'
import { mapStoryArtifact } from '../utils/storyArtifact'

const GENERATION_TIMEOUT_MS = 55000

const serverErrorCodes = new Set([
  'QUOTA_EXHAUSTED',
  'SAVE_FAILED',
  'GENERATION_IN_PROGRESS',
  'TARGET_UNAVAILABLE',
  'REQUEST_CONFLICT',
  'RESERVATION_EXPIRED',
  'STORY_REMOVED',
  'BASE_CHANGED',
  'INVALID_GENERATION',
  'UNCHANGED_REFINEMENT',
  'LANGUAGE_MISMATCH',
  'UNSUPPORTED_LANGUAGE',
])

function createGenerationError(code, message, details = {}) {
  const error = new Error(message)
  error.code = code
  error.details = details
  return error
}

function mapGenerationHttpError(response, payload) {
  if (serverErrorCodes.has(payload?.code)) {
    return createGenerationError(payload.code, payload.code, { usage: payload.usage })
  }

  if (response.status === 400) {
    return createGenerationError(
      'INVALID_INPUT',
      'Revise a matéria-prima antes de acionar a forja.',
      { status: response.status, payload },
    )
  }

  if (response.status === 401 || response.status === 403) {
    return createGenerationError(
      'AUTH_REQUIRED',
      'Sua sessão expirou. Entre novamente para continuar.',
      { status: response.status, payload },
    )
  }

  if (response.status === 429) {
    return createGenerationError(
      'RATE_LIMIT',
      'O gerador está com alta demanda agora. Tente novamente em alguns instantes.',
      { status: response.status, payload },
    )
  }

  if (response.status >= 500) {
    return createGenerationError(
      'PROVIDER_UNAVAILABLE',
      'A IA não conseguiu responder com estabilidade agora. Tente novamente em alguns instantes.',
      { status: response.status, payload },
    )
  }

  return createGenerationError(
    'GENERATION_FAILED',
    'Não foi possível gerar a story. Revise a matéria-prima e tente novamente.',
    { status: response.status, payload },
  )
}

export async function getStoryGenerationUsage() {
  const { data, error } = await supabase.rpc('get_story_generation_usage')
  return error ? null : data
}

export async function generateUserStory(input, expectedUserId) {
  const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
  const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error('Configuração Supabase ausente no frontend (URL ou ANON KEY).')
  }

  const { data } = await supabase.auth.getSession()
  const accessToken = data?.session?.access_token
  if (!accessToken || data.session.user?.id !== expectedUserId) {
    throw createGenerationError(
      'AUTH_REQUIRED',
      'Sua sessão expirou. Entre novamente para continuar.',
    )
  }
  const controller = new AbortController()
  const timeoutId = window.setTimeout(() => controller.abort(), GENERATION_TIMEOUT_MS)

  try {
    const response = await fetch(`${supabaseUrl}/functions/v1/generate-user-story`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(input),
      signal: controller.signal,
    })

    const payload = await response.json().catch(() => null)

    if (!response.ok) {
      throw mapGenerationHttpError(response, payload)
    }

    if (!payload?.story?.id) {
      throw createGenerationError('SAVE_FAILED', 'A geração não retornou uma versão salva.')
    }

    if (payload.story.user_id !== expectedUserId || payload.schema_version !== 2 ||
        payload.generation_meta?.output_language !== input.output_language ||
        payload.story?.generation_language !== input.output_language) {
      throw createGenerationError('GENERATION_PROTOCOL', 'O gerador retornou uma versão incompatível.')
    }

    return { generated: mapStoryArtifact(payload.story), story: payload.story }
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw createGenerationError(
        'TIMEOUT',
        'A geração demorou mais do que o esperado. Tente novamente em alguns instantes.',
        { timeout_ms: GENERATION_TIMEOUT_MS },
      )
    }

    if (error instanceof Error && error.code) {
      throw error
    }

    throw createGenerationError(
      'NETWORK',
      'Não foi possível conectar ao gerador agora. Verifique sua conexão e tente novamente.',
      { cause: error instanceof Error ? error.message : null },
    )
  } finally {
    clearTimeout(timeoutId)
  }
}
