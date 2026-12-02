import { useEffect, useId, useRef, useState } from 'react'
import { useCopy, useLanguage } from '../../i18n/context'
import { getLinearStoryImportOrigin, runLinearStoryImport } from '../../services/linearStoryImportService'
import { MAX_LINEAR_CSV_BYTES, parseLinearCsv } from '../../utils/linearCsv'
import './linear-story-import.css'

const fieldOrder = [
  'input_context', 'user_story', 'objective', 'business_rules', 'input_requirements', 'acceptance_criteria',
]
const sourceMetadata = ['id', 'status', 'team', 'project', 'project_id', 'cycle_number', 'cycle_name', 'labels', 'parent']
const previewOrder = ['new', 'changed', 'already', 'canceled', 'incomplete', 'duplicate', 'scope_conflict', 'unavailable']
const receiptOrder = ['imported', 'updated', ...previewOrder.slice(1)]
const csvErrors = ['invalid_headers', 'invalid_csv', 'empty_csv', 'too_many_rows']

function getErrorKey(error, fallback) {
  if (error?.code === '42501') return 'forbidden'
  if (error?.code === '40001') return 'stale'
  return fallback
}

function TextColumns({ source, fields, previous, current, t }) {
  return (
    <div className="linear-import__comparison">
      <div>
        <strong>{t('original_description')}</strong>
        <pre>{source.description || t('empty_field')}</pre>
      </div>
      <div>
        <strong>{t('recognized_fields')}</strong>
        {fieldOrder.filter((field) => Object.hasOwn(fields, field)).map((field) => (
          <div key={field}>
            <span>{t(field)}</span>
            <pre>{fields[field] || t('empty_field')}</pre>
          </div>
        ))}
        {Object.keys(fields).length === 0 ? <p>{t('no_fields')}</p> : null}
      </div>
      {previous ? (
        <div>
          <strong>{t('previous_source')}</strong>
          <p>{previous.title}</p>
          <pre>{previous.description || t('empty_field')}</pre>
          <SourceMetadata source={previous} t={t} />
        </div>
      ) : null}
      {current ? (
        <div>
          <strong>{t('current_version')}</strong>
          <p>{current.title}</p>
          {fieldOrder.filter((field) => current[field]).map((field) => (
            <div key={field}>
              <span>{t(field)}</span>
              <pre>{current[field]}</pre>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function SourceMetadata({ source, t }) {
  return (
    <dl className="linear-import__metadata">
      {sourceMetadata.filter((field) => source[field]).map((field) => (
        <div key={field}>
          <dt>{t(field)}</dt>
          <dd>{source[field]}</dd>
        </div>
      ))}
      {source.url ? (
        <div>
          <dt>{t('source_link')}</dt>
          <dd><a href={source.url} target="_blank" rel="noreferrer">{t('open_in_linear')}</a></dd>
        </div>
      ) : null}
    </dl>
  )
}

function ImportCounts({ rows, order, t }) {
  const counts = new Map()
  for (const { state } of rows) counts.set(state, (counts.get(state) ?? 0) + 1)
  return (
    <ul className="linear-import__counts">
      {order.filter((state) => counts.has(state)).map((state) => (
        <li key={state}><span>{t(state)}</span> <strong>{counts.get(state)}</strong></li>
      ))}
    </ul>
  )
}

function LinearStoryImport({ projectId, onImported }) {
  const t = useCopy('linearStoryImport')
  const projectCopy = useCopy('projectDetail')
  const { language } = useLanguage()
  const id = useId()
  const openerRef = useRef(null)
  const scopeRef = useRef(null)
  const fileRef = useRef(null)
  const resultRef = useRef(null)
  const focusAfterWork = useRef(null)
  const busyRef = useRef(false)
  const pendingCommit = useRef(null)
  const [isOpen, setIsOpen] = useState(false)
  const [scope, setScope] = useState('')
  const [fileRows, setFileRows] = useState(null)
  const [preview, setPreview] = useState(null)
  const [updates, setUpdates] = useState({})
  const [includeCanceled, setIncludeCanceled] = useState(false)
  const [receipt, setReceipt] = useState(null)
  const [busy, setBusy] = useState('')
  const [errorKey, setErrorKey] = useState('')
  const [retryPending, setRetryPending] = useState(false)
  const normalizedScope = scope.trim().toLowerCase()
  const canPreview = Boolean(fileRows && /^[a-z0-9][a-z0-9-]{0,79}$/.test(normalizedScope))

  useEffect(() => {
    if (!isOpen || busy || !focusAfterWork.current) return
    const target = focusAfterWork.current
    focusAfterWork.current = null
    if (target === resultRef) {
      target.current?.focus({ preventScroll: true })
      target.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    } else {
      target.current?.focus()
    }
  }, [busy, isOpen, preview, receipt, scope])

  function kanbanColumn(row) {
    const key = 'default_column_' + row.destination
    if (!row.column || (row.column_default && row.column === projectCopy(key, { lng: 'pt-BR' }))) {
      return projectCopy(key)
    }
    return row.column
  }

  async function whileBusy(action, work) {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(action)
    setErrorKey('')
    try {
      await work()
    } finally {
      busyRef.current = false
      setBusy('')
    }
  }

  function invalidatePreview() {
    setPreview(null)
    setUpdates({})
    setErrorKey('')
    setReceipt(null)
    pendingCommit.current = null
    setRetryPending(false)
  }

  async function toggle() {
    if (isOpen) {
      setIsOpen(false)
      setFileRows(null)
      setIncludeCanceled(false)
      invalidatePreview()
      openerRef.current?.focus()
      return
    }
    setIsOpen(true)
    await whileBusy('loading', async () => {
      const { data, error } = await getLinearStoryImportOrigin(projectId)
      if (error) {
        setErrorKey(getErrorKey(error, 'origin_error'))
      } else {
        setScope(data ?? '')
        focusAfterWork.current = data ? fileRef : scopeRef
      }
    })
  }

  async function loadPreview(rows, nextScope, withCanceled = includeCanceled) {
    const { data, error } = await runLinearStoryImport({ projectId, scope: nextScope, rows, includeCanceled: withCanceled })
    if (error) {
      setErrorKey(getErrorKey(error, 'preview_error'))
      return false
    }
    setIncludeCanceled(withCanceled)
    setUpdates({})
    focusAfterWork.current = resultRef
    setPreview(data)
    return true
  }

  async function selectFile(event) {
    const file = event.target.files[0]
    invalidatePreview()
    setFileRows(null)
    setIncludeCanceled(false)
    if (!file) return
    await whileBusy('reading', async () => {
      if (file.size > MAX_LINEAR_CSV_BYTES) {
        setErrorKey('file_too_large')
        return
      }
      let rows
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
        rows = parseLinearCsv(text)
      } catch (error) {
        setErrorKey(csvErrors.includes(error.message) ? error.message : 'invalid_csv')
        return
      }
      setFileRows(rows)
      if (/^[a-z0-9][a-z0-9-]{0,79}$/.test(normalizedScope)) {
        await loadPreview(rows, normalizedScope, false)
      }
    })
  }

  async function commit() {
    await whileBusy('committing', async () => {
      const request = pendingCommit.current ?? {
        projectId, scope: normalizedScope, rows: fileRows, requestId: crypto.randomUUID(),
        expectedScope: preview.saved_scope, updates, includeCanceled,
      }
      pendingCommit.current = request
      const { data, error } = await runLinearStoryImport(request)
      if (error) {
        if (error.code === '40001') invalidatePreview()
        else setRetryPending(true)
        setErrorKey(getErrorKey(error, 'commit_error'))
        return
      }
      invalidatePreview()
      setFileRows(null)
      setIncludeCanceled(false)
      if (fileRef.current) fileRef.current.value = ''
      focusAfterWork.current = resultRef
      setReceipt(data)
      void onImported(data)
    })
  }

  return (
    <div className="linear-import">
      <button type="button" ref={openerRef} className="btn btn-secondary btn-small"
        aria-expanded={isOpen} aria-controls={id} disabled={Boolean(busy)} onClick={toggle}>
        {t(isOpen ? 'close' : 'import_cards')}
      </button>
      <section id={id} hidden={!isOpen} className="linear-import__panel" aria-labelledby={id + '-heading'}>
        <h3 id={id + '-heading'}>{t('import_from_linear')}</h3>
        <form onSubmit={(event) => {
          event.preventDefault()
          if (canPreview && !preview && !busy) void whileBusy('reading', () => loadPreview(fileRows, normalizedScope))
        }}>
          <div className="linear-import__inputs">
            <label>
              <span>{t('scope')}</span>
              <input ref={scopeRef} value={scope} maxLength={80} autoComplete="off" required
                aria-describedby={id + '-scope-help'} pattern="[a-zA-Z0-9][a-zA-Z0-9\-]{0,79}"
                disabled={Boolean(busy) || retryPending} onChange={(event) => {
                  invalidatePreview()
                  setScope(event.target.value)
                }} />
              <small id={id + '-scope-help'}>{t('scope_help')}</small>
            </label>
            <label>
              <span>{t('file')}</span>
              <input ref={fileRef} type="file" accept=".csv,text/csv" aria-describedby={id + '-file-help'}
                disabled={Boolean(busy) || retryPending} onChange={selectFile} />
              <small id={id + '-file-help'}>{t('file_help')}</small>
            </label>
            {!preview && canPreview ? (
              <button type="submit" className="btn btn-secondary btn-small" disabled={Boolean(busy)}>{t('preview')}</button>
            ) : null}
          </div>
        </form>
        <div role="status">{busy ? t(busy) : null}</div>
        {errorKey ? <p className="linear-import__error" role="alert">{t(errorKey)}</p> : null}
        {preview ? (
          <div className="linear-import__result">
            <h4 tabIndex={-1} ref={resultRef}>{t('preview')}</h4>
            <ImportCounts rows={preview.rows} order={previewOrder} t={t} />
            {preview.rows.some((row) => row.state === 'canceled' || row.warnings.includes('canceled_source')) ? (
              <label className="linear-import__replace">
                <input type="checkbox" checked={includeCanceled} disabled={Boolean(busy) || retryPending}
                  onChange={(event) => {
                    const checked = event.target.checked
                    setIncludeCanceled(checked)
                    void whileBusy('reading', async () => {
                      if (!await loadPreview(fileRows, normalizedScope, checked)) setIncludeCanceled(!checked)
                    })
                  }} />
                {t('include_canceled')}
              </label>
            ) : null}
            <ul className="linear-import__rows">
              {preview.rows.map((row) => (
                <li key={row.row}>
                  <div className="linear-import__row-heading">
                    <strong>{row.source.title || t('missing_title')}</strong>
                    <span>{t('card_' + row.state)}</span>
                  </div>
                  <SourceMetadata source={row.source} t={t} />
                  {['new', 'already', 'changed'].includes(row.state) ? (
                    <p>{t('kanban_destination', { column: kanbanColumn(row) })}</p>
                  ) : null}
                  {row.warnings.length || row.ambiguous.length ? (
                    <ul className="linear-import__warnings">
                      {row.warnings.map((warning) => <li key={warning}>{t(warning)}</li>)}
                      {row.ambiguous.map((field) => (
                        <li key={field}>{t('ambiguous_section', { field: t(field) })}</li>
                      ))}
                    </ul>
                  ) : null}
                  <details>
                    <summary>{t('compare_text')}</summary>
                    <TextColumns source={row.source} fields={row.fields} previous={row.previous} current={row.current} t={t} />
                  </details>
                  {row.state === 'changed' ? (
                    <>
                      {row.local_edit ? <p className="linear-import__warnings">{t('local_edit')}</p> : null}
                      {row.token ? (
                        <label className="linear-import__replace">
                          <input type="checkbox" checked={Boolean(updates[row.row])} disabled={Boolean(busy) || retryPending}
                            onChange={(event) => {
                              const checked = event.target.checked
                              setUpdates((previous) => {
                                const next = { ...previous }
                                if (checked) next[row.row] = row.token
                                else delete next[row.row]
                                return next
                              })
                            }} />
                          {t('replace')}
                        </label>
                      ) : <p>{t('replace_unavailable')}</p>}
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
            <button type="button" className="btn btn-primary" disabled={Boolean(busy)} onClick={commit}>
              {t(retryPending ? 'retry_commit' : 'import_cards')}
            </button>
          </div>
        ) : null}
        {receipt ? (
          <div className="linear-import__result">
            <h4 tabIndex={-1} ref={resultRef}>{t('receipt')}</h4>
            <p>{t('receipt_details', {
              id: receipt.receipt_id, time: new Date(receipt.created_at).toLocaleString(language),
            })}</p>
            <ImportCounts rows={receipt.rows} order={receiptOrder} t={t} />
            <details>
              <summary>{t('result_details')}</summary>
              <ul>
                {receipt.rows.map((row) => <li key={row.row}>{t('row_result', {
                  row: row.row, id: row.id || t('empty_field'), result: t('card_' + row.state),
                })}</li>)}
              </ul>
            </details>
          </div>
        ) : null}
      </section>
    </div>
  )
}

export default LinearStoryImport
