import { supabase } from '../lib/supabaseClient'

export function getLinearStoryImportOrigin(projectId) {
  return supabase.rpc('get_linear_story_import_origin', { p_project_id: projectId })
}

export function runLinearStoryImport({ projectId, scope, rows, requestId, expectedScope, updates, includeCanceled }) {
  return supabase.rpc('linear_story_import_batch', {
    p_project_id: projectId,
    p_scope: scope,
    p_rows: rows,
    p_request_id: requestId ?? null,
    p_expected_scope: expectedScope ?? null,
    p_updates: updates ?? {},
    p_include_canceled: includeCanceled ?? false,
  })
}
