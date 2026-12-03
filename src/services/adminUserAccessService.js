import { supabase } from '../lib/supabaseClient'

function getAccessErrorKey(error) {
  if (error?.code === '40001') return 'change_access_stale'
  const message = String(error?.message ?? '').trim()

  if (!message) return 'change_access_unavailable'
  if (message.includes('Apenas administradores')) return 'change_access_admin_only'
  if (message.includes('Plano inválido')) return 'change_access_invalid_plan'
  if (message.includes('Limite de forjas inválido')) return 'change_access_invalid_limit'
  if (message.includes('Usuário não encontrado')) return 'change_access_user_missing'

  return 'change_access_failed'
}

export async function updateAdminUserAccess({ userId, expectedUpdatedAt, plan, forgeLimitOverride, notes }) {
  try {
    const { data, error } = await supabase.rpc('admin_update_user_access_if_current', {
      p_user_id: userId,
      p_expected_updated_at: expectedUpdatedAt,
      p_plan: plan,
      p_forge_limit_override: forgeLimitOverride,
      p_notes: notes || null,
    })

    if (error) {
      console.error('Supabase updateAdminUserAccess error:', error)
      return {
        success: false,
        error,
        messageKey: getAccessErrorKey(error),
        data: null,
      }
    }

    const updated = data?.[0]
    if (!updated?.updated_at) {
      return { success: false, data: null, error: null, messageKey: 'change_access_stale' }
    }

    return { success: true, data: updated, error: null, messageKey: '' }
  } catch (error) {
    console.error('Unexpected updateAdminUserAccess error:', error)
    return {
      success: false,
      error,
      messageKey: 'change_access_unavailable',
      data: null,
    }
  }
}
