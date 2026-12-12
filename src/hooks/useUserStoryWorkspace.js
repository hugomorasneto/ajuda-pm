import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  getUserStoryById,
  listRecentStoryGroups,
  listStoryVersions,
  updateUserStory,
  updateUserStoryEstimationStatus,
} from '../services/userStoriesService'
import {
  generateUserStory,
  getStoryGenerationUsage,
} from '../services/userStoryGenerationService'
import { useAuth } from './useAuth'
import { trackEvent } from '../services/analyticsService'
import {
  FREE_GENERATION_LIMIT,
  getRemainingForgeGenerations,
} from '../constants/app'
import { defaultStoryFormat } from '../utils/storyFormat'
import { copyTextToClipboard } from '../utils/storyExport'
import { getImportedStoryEdits } from '../utils/importedStory'
import { mapStoryArtifact, parseTextList } from '../utils/storyArtifact'

export { parseTextList } from '../utils/storyArtifact'

const generationErrorKeys = {
  INVALID_INPUT: 'generation_invalid',
  AUTH_REQUIRED: 'your_session_has_expired_sign_in',
  RATE_LIMIT: 'generation_busy',
  PROVIDER_UNAVAILABLE: 'generation_provider',
  TIMEOUT: 'generation_timeout',
  NETWORK: 'generation_network',
  SAVE_FAILED: 'version_save_failed',
  GENERATION_IN_PROGRESS: 'generation_in_progress',
  TARGET_UNAVAILABLE: 'generation_target_unavailable',
  REQUEST_CONFLICT: 'generation_retry',
  RESERVATION_EXPIRED: 'generation_retry',
  STORY_REMOVED: 'generation_target_unavailable',
  BASE_CHANGED: 'generation_base_changed',
  INVALID_GENERATION: 'generation_invalid_artifact',
  UNCHANGED_REFINEMENT: 'refinement_unchanged',
  LANGUAGE_MISMATCH: 'generation_language_mismatch',
  UNSUPPORTED_LANGUAGE: 'generation_invalid',
  GENERATION_PROTOCOL: 'generation_protocol_error',
}


function validateForm(formValues) {
  const errors = {}
  if (!formValues.problemContext.trim()) {
    errors.problemContext = 'enter_the_brief_before_generating_a'
  }
  return errors
}

function buildSinceIso(filter) {
  const now = new Date()
  if (filter === 'today') {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString()
  }
  if (filter === '7d') {
    const sevenDaysAgo = new Date(now)
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7)
    return sevenDaysAgo.toISOString()
  }
  return null
}

function toNullableText(list) {
  if (!Array.isArray(list) || list.length === 0) return null
  return list.join('\n')
}

function buildClipboardText(result, t) {
  return [
    `${t('user_story')}: ${result.user_story}`,
    '',
    t('criteria') + ':',
    ...result.acceptance_criteria.map((item, index) => `${index + 1}. ${item}`),
  ].join('\n')
}

export function formatDateTime(value, locale = 'pt-BR') {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '-'
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : locale, {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

export function useUserStoryWorkspace(storyFormat = defaultStoryFormat, language = 'pt-BR') {
  const pageSize = 10
  const { user } = useAuth()
  const userId = user?.id ?? null

  const [formValues, setFormValues] = useState({
    problemContext: '',
    requirements: '',
    adjustment: '',
  })
  const [validationErrors, setValidationErrors] = useState({})
  const [result, setResult] = useState(null)
  const [editDraft, setEditDraft] = useState({
    title: '',
    user_story: '',
    acceptance_criteria: [],
  })
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isLoadingSelection, setIsLoadingSelection] = useState(false)
  const [isSavingEdits, setIsSavingEdits] = useState(false)
  const [saveMessage, setSaveMessage] = useState('')
  const [copyMessage, setCopyMessage] = useState('')
  const [isCopying, setIsCopying] = useState(false)
  const [recentStories, setRecentStories] = useState([])
  const [isLoadingRecent, setIsLoadingRecent] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [workspaceError, setWorkspaceError] = useState('')
  const [selectedStoryId, setSelectedStoryId] = useState(null)
  const [selectedStoryGroupId, setSelectedStoryGroupId] = useState(null)
  const [selectedStoryOwnerId, setSelectedStoryOwnerId] = useState(null)
  const [selectedStoryProjectId, setSelectedStoryProjectId] = useState(null)
  const [selectedStoryEstimationStatus, setSelectedStoryEstimationStatus] = useState(null)
  const [selectedStoryTitle, setSelectedStoryTitle] = useState('')
  const [selectedBaseInput, setSelectedBaseInput] = useState({ context: '', requirements: '' })
  const [versions, setVersions] = useState([])
  const [isLoadingVersions, setIsLoadingVersions] = useState(false)
  const [historyFilter, setHistoryFilter] = useState('7d')
  const [accountUsage, setAccountUsage] = useState(null)
  const usage = accountUsage?.userId === userId ? accountUsage.data : null
  const isSubmittingRef = useRef(false)
  const pendingGeneration = useRef(null)
  const draftRevision = useRef(0)
  const selectionRequest = useRef(0)
  const activeUser = useRef(userId)
  useEffect(() => {
    if (activeUser.current !== userId) {
      activeUser.current = userId
      selectionRequest.current++
      draftRevision.current++
      pendingGeneration.current = null
    }
  }, [userId])
  const usageCount = usage?.usage_count ?? 0
  const userPlan = usage?.plan ?? 'free'
  const effectiveForgeLimit = usage ? usage.effective_limit : FREE_GENERATION_LIMIT

  const isEditing = Boolean(selectedStoryId)
  const canEditSelectedStory = Boolean(isEditing && selectedStoryOwnerId === userId)
  const isPremium = userPlan === 'premium'
  const remainingGenerations = getRemainingForgeGenerations({
    usageCount,
    forgeLimit: effectiveForgeLimit,
  })
  const hasReachedLimit = effectiveForgeLimit !== null && usageCount >= effectiveForgeLimit

  const activeStoryTitle = useMemo(() => {
    const selected = recentStories.find((item) => item.id === selectedStoryId)
    return selected?.title ?? selectedStoryTitle
  }, [recentStories, selectedStoryId, selectedStoryTitle])

  const selectedVersion = useMemo(
    () => versions.find((item) => item.id === selectedStoryId) ?? null,
    [versions, selectedStoryId],
  )

  const previousVersion = useMemo(() => {
    if (!selectedVersion?.version_number) return null
    return versions.find((item) => item.version_number === selectedVersion.version_number - 1) ?? null
  }, [selectedVersion, versions])

  const loadUsage = useCallback(async () => {
    if (!userId) return

    const serverUsage = await getStoryGenerationUsage()
    if (serverUsage) {
      setAccountUsage({ userId, data: serverUsage })
    } else {
      setWorkspaceError('generation_usage_unavailable')
    }
  }, [userId])

  const loadRecentStories = useCallback(async () => {
    if (!userId) return
    setIsLoadingRecent(true)
    setHistoryError('')

    const sinceIso = buildSinceIso(historyFilter)
    const response = await listRecentStoryGroups({
      limit: pageSize,
      sinceIso,
      userId,
    })

    if (response.success) {
      setRecentStories(response.data ?? [])
    } else {
      setHistoryError('could_not_load_story_history_try')
    }

    setIsLoadingRecent(false)
  }, [historyFilter, pageSize, userId])

  const loadVersionsByGroup = useCallback(
    async (storyGroupId) => {
      if (!userId || !storyGroupId) {
        setVersions([])
        return
      }

      setIsLoadingVersions(true)
      const response = await listStoryVersions({
        storyGroupId,
        userId,
        limit: 20,
      })
      setIsLoadingVersions(false)

      if (response.success) {
        setVersions(response.data ?? [])
      }
    },
    [userId],
  )

  useEffect(() => {
    const timerId = setTimeout(() => {
      loadRecentStories()
      loadUsage()
    }, 0)
    return () => clearTimeout(timerId)
  }, [loadRecentStories, loadUsage])

  useEffect(() => {
    trackEvent({
      event_name: 'tool_view',
      event_category: 'workspace',
      page_path: '/tool',
    })
  }, [])

  function fillScreenWithStory(story) {
    draftRevision.current++
    const mapped = mapStoryArtifact(story)
    setSelectedBaseInput({ context: story.input_context ?? '', requirements: story.input_requirements ?? '' })
    setWorkspaceError('')
    setFormValues((prev) => ({
      ...prev,
      problemContext: story.input_context ?? '',
      requirements: story.input_requirements ?? '',
      adjustment: '',
    }))
    setResult(mapped)
    setSelectedStoryTitle(story.title ?? mapped.title ?? '')
    setSelectedStoryOwnerId(story.user_id ?? null)
    setSelectedStoryProjectId(story.project_id ?? null)
    setSelectedStoryEstimationStatus(story.estimation_status ?? 'created')
    setEditDraft({
      title: mapped.title,
      user_story: mapped.user_story,
      acceptance_criteria: [...mapped.acceptance_criteria],
    })
  }

  function handleFieldChange(field, value) {
    draftRevision.current++
    setFormValues((prev) => ({ ...prev, [field]: value }))
    if (validationErrors[field]) {
      setValidationErrors((prev) => ({ ...prev, [field]: '' }))
    }
  }

  function handlePromptChipApply(field, snippet) {
    draftRevision.current++
    setFormValues((prev) => {
      const current = prev[field] ?? ''
      if (current.includes(snippet.trim())) return prev
      const hasContent = current.trim().length > 0
      const separator = hasContent && !current.endsWith('\n') ? '\n' : ''
      const nextValue = hasContent ? `${current}${separator}${snippet}` : snippet
      return { ...prev, [field]: nextValue }
    })
    if (validationErrors[field]) {
      setValidationErrors((prev) => ({ ...prev, [field]: '' }))
    }
  }

  function handleEditDraftChange(field, value) {
    draftRevision.current++
    setEditDraft((prev) => {
      if (field === 'acceptance_criteria') {
        if (result?.importSource) return { ...prev, acceptance_criteria: value ? value.split('\n') : [] }
        return { ...prev, acceptance_criteria: parseTextList(value) }
      }
      return { ...prev, [field]: value }
    })
  }

  function handleResetToCreate() {
    if (isSubmittingRef.current || isSavingEdits || isLoadingSelection) return
    draftRevision.current++
    pendingGeneration.current = null
    setSelectedStoryId(null)
    setSelectedStoryGroupId(null)
    setSelectedStoryOwnerId(null)
    setSelectedStoryProjectId(null)
    setSelectedStoryEstimationStatus(null)
    setSelectedStoryTitle('')
    setSelectedBaseInput({ context: '', requirements: '' })
    setFormValues({ problemContext: '', requirements: '', adjustment: '' })
    setValidationErrors({})
    setResult(null)
    setSaveMessage('')
    setCopyMessage('')
    setWorkspaceError('')
    setVersions([])
    setEditDraft({
      title: '',
      user_story: '',
      acceptance_criteria: [],
    })
  }

  async function handleSelectVersion(storyId) {
    if (!userId || isSubmittingRef.current || isSavingEdits) return
    setIsLoadingSelection(true)
    setWorkspaceError('')

    const requestId = ++selectionRequest.current
    const response = await getUserStoryById(storyId, userId)
    if (requestId !== selectionRequest.current) return
    if (!response.success || !response.data) {
      setWorkspaceError('could_not_load_the_selected_version')
      setSaveMessage({ key: 'error_loading_the_selected_version', tone: 'error' })
      setIsLoadingSelection(false)
      return
    }

    const story = response.data
    setSelectedStoryId(story.id)
    setSelectedStoryGroupId(story.story_group_id ?? story.id)
    setSelectedStoryOwnerId(story.user_id ?? null)
    setSelectedStoryProjectId(story.project_id ?? null)
    fillScreenWithStory(story)
    setIsLoadingSelection(false)
  }

  async function handleSelectHistory(storyId) {
    if (!userId || isSubmittingRef.current || isSavingEdits) return

    setIsLoadingSelection(true)
    setSaveMessage('')
    setCopyMessage('')
    setWorkspaceError('')

    const requestId = ++selectionRequest.current
    const response = await getUserStoryById(storyId, userId)
    if (requestId !== selectionRequest.current) return
    if (!response.success || !response.data) {
      setWorkspaceError('could_not_load_the_selected_user')
      setSaveMessage({ key: 'error_loading_the_selected_user_story', tone: 'error' })
      setIsLoadingSelection(false)
      return
    }

    const story = response.data
    setSelectedStoryId(story.id)
    setSelectedStoryGroupId(story.story_group_id ?? story.id)
    setSelectedStoryOwnerId(story.user_id ?? null)
    setSelectedStoryProjectId(story.project_id ?? null)
    fillScreenWithStory(story)
    await loadVersionsByGroup(story.story_group_id ?? story.id)
    setIsLoadingSelection(false)
  }

  async function handleCopy(storyOverride = null) {
    const sourceStory = storyOverride ?? result
    if (!sourceStory) return
    setIsCopying(true)
    setCopyMessage('')
    try {
      const text = buildClipboardText(sourceStory, storyFormat)
      await copyTextToClipboard(text)
      setCopyMessage('artifact_copied_to_the_clipboard')
      trackEvent({
        event_name: 'user_story_copied',
        event_category: 'workspace',
        page_path: '/tool',
        metadata: { story_id: selectedStoryId, has_story: true },
      })
    } catch (error) {
      setCopyMessage('could_not_copy_the_content')
      console.error('Falha ao copiar user story:', error)
    } finally {
      setIsCopying(false)
    }
  }

  async function handleSaveEdits() {
    if (!userId || !selectedStoryId || !result || isSubmittingRef.current) return
    if (!canEditSelectedStory) {
      setSaveMessage({ key: 'only_the_story_s_author_can_3', tone: 'error' })
      return
    }

    const safeTitle = editDraft.title.trim()
    const safeUserStory = editDraft.user_story.trim()
    const safeCriteria = editDraft.acceptance_criteria
    const imported = Boolean(result.importSource)

    if (!safeTitle || (!imported && (!safeUserStory || safeCriteria.length === 0))) {
      if (imported) {
        setSaveMessage({ key: 'import_title_required', tone: 'error' })
        return
      }
      setSaveMessage({ key: 'enter_a_title_user_story_and', tone: 'error' })
      return
    }

    const changes = imported ? getImportedStoryEdits(result, editDraft) : {
      title: safeTitle,
      user_story: safeUserStory,
      acceptance_criteria: toNullableText(safeCriteria),
    }
    setIsSavingEdits(true)
    const response = await updateUserStory(
      selectedStoryId,
      changes,
      userId,
      imported
        ? { expectedUpdatedAt: result.updatedAt }
        : { expectedFields: result.editSnapshot },
    )
    setIsSavingEdits(false)

    if (!response.success || !response.data?.[0]) {
      const conflict = response.success || response.error?.code === '40001'
      setSaveMessage({ key: conflict ? 'story_edit_conflict' : 'version_save_failed', tone: 'error' })
      return
    }

    fillScreenWithStory(response.data[0])
    setSaveMessage('changes_saved')
    await loadVersionsByGroup(selectedStoryGroupId)
    await loadRecentStories()

    trackEvent({
      event_name: 'user_story_updated',
      event_category: 'workspace',
      page_path: '/tool',
      metadata: { story_id: selectedStoryId, update_type: 'manual_edit' },
    })
  }

  async function handleSubmitStory(options = {}) {
    if (isSubmittingRef.current || isSavingEdits || isLoadingSelection) return false

    const adjustmentOverride =
      typeof options.adjustment === 'string' ? options.adjustment : null
    const formValuesForSubmit = adjustmentOverride === null
      ? formValues
      : { ...formValues, adjustment: adjustmentOverride }

    if (!userId) {
      setWorkspaceError('your_session_has_expired_sign_in')
      setSaveMessage({ key: 'session_expired_sign_in_again', tone: 'error' })
      return false
    }

    const errors = validateForm(formValuesForSubmit)
    setValidationErrors(errors)

    if (Object.keys(errors).length > 0) {
      setSaveMessage({ key: 'check_the_brief_before_generating_a', tone: 'error' })
      return false
    }

    const revision = draftRevision.current
    isSubmittingRef.current = true
    setIsSubmitting(true)
    setSaveMessage('')
    setCopyMessage('')
    setWorkspaceError('')

    const contextTrimmed = formValuesForSubmit.problemContext.trim()
    const requirementsTrimmed = formValuesForSubmit.requirements.trim()
    const adjustmentTrimmed = formValuesForSubmit.adjustment.trim()
    const isSameBaseInput =
      selectedBaseInput.context === contextTrimmed &&
      selectedBaseInput.requirements === requirementsTrimmed
    const shouldUseCurrentGroup = isEditing && isSameBaseInput && canEditSelectedStory

    try {
      trackEvent({
        event_name: 'user_story_generate_clicked',
        event_category: 'workspace',
        page_path: '/tool',
        metadata: {
          is_regeneration: shouldUseCurrentGroup,
          has_adjustment: Boolean(adjustmentTrimmed),
          existing_versions: versions.length,
        },
      })

      const input = {
        input_context: contextTrimmed,
        input_requirements: requirementsTrimmed,
        input_adjustment: adjustmentTrimmed,
        regeneration_instruction: adjustmentTrimmed || null,
        project_id: shouldUseCurrentGroup ? selectedStoryProjectId : options.projectId || null,
        previous_version_id: shouldUseCurrentGroup ? selectedStoryId : null,
        ...(shouldUseCurrentGroup ? {
          base_updated_at: result?.updatedAt,
          draft_changes: options.draftChanges ?? {},
        } : {}),
      }
      const payload = {
        schema_version: 2,
        output_language: shouldUseCurrentGroup
          ? result?.generation_meta?.output_language ?? options.outputLanguage ?? language
          : language,
        input,
      }
      const previous = pendingGeneration.current
      const retry = options.retry && previous?.revision === revision && previous.userId === userId &&
        previous.command.input.project_id === input.project_id
      const command = retry ? previous.command : payload
      const identity = JSON.stringify([userId, command])
      const requestId = previous?.identity === identity ? previous.id : crypto.randomUUID()
      pendingGeneration.current = { identity, id: requestId, command, userId, revision }
      const { generated, story: persisted } = await generateUserStory({
        ...command,
        request_id: requestId,
      }, userId)
      if (pendingGeneration.current?.id !== requestId) return false
      pendingGeneration.current = null
      if (draftRevision.current !== revision) {
        setSaveMessage('generation_saved_in_history')
        await Promise.all([loadUsage(), loadRecentStories()])
        return false
      }
      setResult(generated)
      setEditDraft({
        title: generated.title,
        user_story: generated.user_story,
        acceptance_criteria: [...generated.acceptance_criteria],
      })

      setSelectedStoryId(persisted.id)
      setSelectedStoryGroupId(persisted.story_group_id ?? persisted.id)
      setSelectedStoryOwnerId(persisted.user_id ?? userId)
      setSelectedStoryProjectId(persisted.project_id ?? null)
      setSelectedStoryEstimationStatus(persisted.estimation_status ?? 'created')
      setSelectedStoryTitle(persisted.title ?? generated.title ?? '')
      setSelectedBaseInput({
        context: persisted.input_context ?? contextTrimmed,
        requirements: persisted.input_requirements ?? requirementsTrimmed,
      })

      const quality = generated?.generation_meta?.quality_score
      const savedKey = shouldUseCurrentGroup ? 'refined_version' : 'first_version'
      setSaveMessage(Number.isFinite(quality)
        ? { key: savedKey + '_score', values: { score: quality } }
        : savedKey + '_saved')
      await loadRecentStories()
      await loadVersionsByGroup(persisted.story_group_id ?? persisted.id)
      await loadUsage()

      trackEvent({
        event_name: 'user_story_generate_success',
        event_category: 'workspace',
        page_path: '/tool',
        metadata: {
          story_id: persisted.id,
          story_group_id: persisted.story_group_id ?? null,
          version_number: persisted.version_number ?? null,
          quality_score: quality ?? null,
          output_language: command.output_language,
          has_adjustment: Boolean(adjustmentTrimmed),
        },
      })

      if (shouldUseCurrentGroup) {
        trackEvent({
          event_name: 'user_story_regenerated',
          event_category: 'workspace',
          page_path: '/tool',
          metadata: {
            story_group_id: persisted.story_group_id ?? null,
            version_number: persisted.version_number ?? null,
            total_versions_now: (persisted.version_number ?? versions.length) || null,
            has_adjustment: Boolean(adjustmentTrimmed),
          },
        })
      }

      return true
    } catch (error) {
      if (activeUser.current !== userId) return false
      if (error?.code === 'QUOTA_EXHAUSTED' && error.details.usage) {
        const serverUsage = error.details.usage
        setAccountUsage({ userId, data: serverUsage })
        const notice = {
          key: serverUsage.plan === 'free' && serverUsage.forge_limit_override === null
            ? 'you_have_reached_the_free_plan'
            : 'you_have_reached_your_limit_of',
          values: { p1: serverUsage.effective_limit },
          quotaReached: true,
          tone: 'error',
        }
        setWorkspaceError(notice)
        setSaveMessage(notice)
        trackEvent({
          event_name: 'limit_reached_free_plan',
          event_category: 'usage',
          page_path: '/tool',
          metadata: serverUsage,
        })
        return false
      }
      if (error?.code === 'REQUEST_CONFLICT' || error?.code === 'STORY_REMOVED') {
        pendingGeneration.current = null
      }
      const notice = {
        key: generationErrorKeys[error?.code] ?? 'could_not_generate_a_story_try',
        keepDraft: true,
        tone: 'error',
      }
      setWorkspaceError(notice)
      setSaveMessage(notice)
      trackEvent({
        event_name: 'user_story_generate_failed',
        event_category: 'workspace',
        page_path: '/tool',
        metadata: {
          stage: error?.code === 'SAVE_FAILED' ? 'persist' : 'generate',
          error_code: error instanceof Error ? error.code ?? null : null,
        },
      })
      return false
    } finally {
      isSubmittingRef.current = false
      setIsSubmitting(false)
    }
  }

  async function handleRefineStory(instruction, outputLanguage) {
    const adjustment = String(instruction ?? '').trim()
    if (!adjustment) {
      setSaveMessage({ key: 'describe_the_change_you_want_before', tone: 'error' })
      return false
    }

    if (!result) {
      setSaveMessage({ key: 'generate_a_story_before_refining_it', tone: 'error' })
      return false
    }

    if (!canEditSelectedStory) {
      setSaveMessage({ key: 'only_the_story_s_author_can_4', tone: 'error' })
      return false
    }

    const draftChanges = {}
    if (editDraft.title !== result.title) draftChanges.title = editDraft.title
    if (editDraft.user_story !== result.user_story) draftChanges.user_story = editDraft.user_story
    const criteria = editDraft.acceptance_criteria.join('\n')
    if (criteria !== result.acceptance_criteria.join('\n')) draftChanges.acceptance_criteria = criteria

    return handleSubmitStory({ adjustment, outputLanguage, draftChanges })
  }

  async function handleAssignSelectedStoryToProject(projectId) {
    if (!userId || !selectedStoryId || !result || isSubmittingRef.current) return false

    setIsSavingEdits(true)
    const response = await updateUserStory(
      selectedStoryId,
      { project_id: projectId || null },
      userId,
      { expectedFields: { project_id: selectedStoryProjectId ?? null } },
    )
    setIsSavingEdits(false)

    if (!response.success || !response.data?.[0]) {
      const conflict = response.success || response.error?.code === '40001'
      setSaveMessage({ key: conflict ? 'story_edit_conflict' : 'project_assignment_failed', tone: 'error' })
      return false
    }

    fillScreenWithStory(response.data[0])
    setSelectedStoryProjectId(response.data[0].project_id ?? null)
    setSelectedStoryEstimationStatus(response.data[0].estimation_status ?? 'created')
    setSaveMessage(
      response.data[0].project_id
        ? 'story_organized_in_the_selected_project'
        : 'story_kept_as_a_standalone_artifact',
    )
    await loadRecentStories()

    trackEvent({
      event_name: 'user_story_project_assigned',
      event_category: 'workspace',
      page_path: '/tool',
      metadata: { story_id: selectedStoryId, project_id: response.data[0].project_id ?? null },
    })

    return true
  }

  async function handleUpdateSelectedStoryEstimationStatus(nextStatus) {
    if (!userId || !selectedStoryId || isSubmittingRef.current) return false

    if (!canEditSelectedStory) {
      setSaveMessage({ key: 'only_the_story_s_author_can_5', tone: 'error' })
      return false
    }

    if (selectedStoryEstimationStatus === nextStatus) {
      return true
    }

    setIsSavingEdits(true)
    const response = await updateUserStoryEstimationStatus({
      storyId: selectedStoryId,
      estimationStatus: nextStatus,
      userId,
    })
    setIsSavingEdits(false)

    if (!response.success) {
      setSaveMessage({ key: 'could_not_prepare_the_story_for', tone: 'error' })
      return false
    }

    setSelectedStoryEstimationStatus(response.data?.estimation_status ?? nextStatus)
    if (response.data?.updated_at) {
      setResult((current) => ({ ...current, updatedAt: response.data.updated_at }))
    }
    setSaveMessage('story_marked_as_ready_for_estimation')
    await loadRecentStories()
    await loadVersionsByGroup(selectedStoryGroupId)

    trackEvent({
      event_name: 'user_story_estimation_status_updated',
      event_category: 'workspace',
      page_path: '/tool',
      metadata: { story_id: selectedStoryId, estimation_status: nextStatus },
    })

    return true
  }

  return {
    activeStoryTitle,
    copyMessage,
    editDraft,
    formValues,
    freeGenerationLimit: FREE_GENERATION_LIMIT,
    effectiveForgeLimit,
    canEditSelectedStory,
    handleCopy,
    handleEditDraftChange,
    handleFieldChange,
    handlePromptChipApply,
    handleRefineStory,
    handleResetToCreate,
    handleAssignSelectedStoryToProject,
    handleSaveEdits,
    handleSelectHistory,
    handleSelectVersion,
    handleSubmitStory,
    handleUpdateSelectedStoryEstimationStatus,
    hasReachedLimit,
    historyError,
    historyFilter,
    isCopying,
    isEditing,
    isLoadingRecent,
    isLoadingSelection,
    isLoadingVersions,
    isPremium,
    isSavingEdits,
    isSubmitting,
    loadRecentStories,
    previousVersion,
    recentStories,
    remainingGenerations,
    result,
    saveMessage,
    selectedStoryId,
    selectedStoryEstimationStatus,
    selectedStoryProjectId,
    selectedVersion,
    setHistoryFilter,
    usageCount,
    userPlan,
    validationErrors,
    versions,
    workspaceError,
  }
}
