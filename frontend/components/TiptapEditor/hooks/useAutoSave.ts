import { useCallback, useMemo, useRef, useEffect, useState } from 'react'
import { createDocument, getHTMLFromFragment } from '@tiptap/core'
import { Editor } from '@tiptap/react'
import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex } from '@noble/hashes/utils'
import { markdownToEditorHtml } from '../../../utils/markdownConverter'
import { createNoteWriter } from '../../../utils/noteSource'
import { API_BASE_URL, ApiError, authFetch } from '../../../services/api'
import { fetchNoteContent } from '../../../services/noteContentService'
import { captureError } from '../../../lib/errors'

const KEEPALIVE_BODY_LIMIT_BYTES = 60 * 1024

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error' | 'conflict'

/** Why the editor is saving: user typing, a programmatic replacement, or a generated rewrite. */
export type NoteSaveSource = 'edit' | 'replace' | 'generate'

export interface ConflictInfo {
  serverVersion: number
  clientVersion: number
  message: string
}

export interface UseAutoSaveOptions {
  /** Task ID to save the note for */
  taskId: string
  /** Tiptap editor instance */
  editor: Editor | null
  /** Whether auto-save is enabled */
  enabled?: boolean
  /** Debounce delay in milliseconds (default: 2000) */
  debounceMs?: number
  /** Initial version number (default: 0 for new notes) */
  initialVersion?: number
  /** Treat the loaded editor document as already persisted. */
  initiallyClean?: boolean
  /** The Markdown the loaded document was made from. */
  initialMarkdown?: string
  /** Base URL for images - stripped during save to restore relative paths */
  imageBaseUrl?: string
  /** Callback when save completes with the saved Markdown */
  onSaveComplete?: (version: number, markdown: string) => void
  /** Callback when error occurs */
  onError?: (error: Error) => void
  /** Callback when conflict detected */
  onConflict?: (info: ConflictInfo) => void
}

export interface UseAutoSaveReturn {
  /** Current save status */
  saveStatus: SaveStatus
  /** Last successful save timestamp */
  lastSaved: Date | null
  /** Current error if any */
  error: Error | null
  /** Current version number */
  version: number
  /** Conflict information if status is 'conflict' */
  conflictInfo: ConflictInfo | null
  /** Manually trigger a debounced save */
  triggerSave: () => void
  /**
   * Immediately save without debounce; `replace` and `generate` mark programmatic saves.
   * A pre-replacement snapshot, when given, travels with the save so unsaved typing
   * enters note history in the same atomic request.
   */
  save: (source?: NoteSaveSource, beforeSnapshot?: string) => Promise<boolean>
  /** Resolve conflict by choosing a strategy */
  resolveConflict: (strategy: 'mine' | 'theirs') => Promise<void>
  /** The Markdown behind the document while it matches the last saved one and no save request is in flight. */
  savedMarkdown: () => string | null
  /** Markdown of the current document; blocks unedited since the last load or save keep their exact source. */
  markdown: () => string
  /** Reset error state */
  clearError: () => void
}

interface SaveNoteResponse {
  success: boolean
  version: number
  saved_at: string
}

interface PendingSave {
  snapshot: string
  source: NoteSaveSource
  beforeSnapshot?: string
}

interface InFlightSave {
  content: string
  version: number
  snapshot: string
}

function sha256Hex(text: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(text)))
}

function isReplacementSource(source: NoteSaveSource): boolean {
  return source === 'replace' || source === 'generate'
}

function earliestReplacementSource(
  inFlightQueued: PendingSave | null,
  pending: PendingSave[],
): { source: NoteSaveSource; beforeSnapshot: string } | undefined {
  const items = inFlightQueued ? [inFlightQueued, ...pending] : pending
  for (const item of items) {
    if (isReplacementSource(item.source) && item.beforeSnapshot !== undefined) {
      return { source: item.source, beforeSnapshot: item.beforeSnapshot }
    }
  }
  return undefined
}

function isQueuedSaveRedundant(queued: PendingSave, lastSavedHtml: string | undefined): boolean {
  return (
    queued.snapshot === lastSavedHtml &&
    (queued.beforeSnapshot === undefined || queued.beforeSnapshot === queued.snapshot)
  )
}

/**
 * useAutoSave - Hook for auto-saving editor content with optimistic locking
 *
 * Features:
 * - Debounced auto-save to reduce API calls
 * - Version tracking for optimistic locking
 * - Conflict detection and resolution
 * - Save status tracking for UI feedback
 */
export function useAutoSave(options: UseAutoSaveOptions): UseAutoSaveReturn {
  const {
    taskId,
    editor,
    enabled = true,
    debounceMs = 2000,
    initialVersion = 0,
    initiallyClean = false,
    initialMarkdown,
    imageBaseUrl,
    onSaveComplete,
    onError,
    onConflict,
  } = options

  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle')
  const [lastSaved, setLastSaved] = useState<Date | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [version, setVersion] = useState(initialVersion)
  const [conflictInfo, setConflictInfo] = useState<ConflictInfo | null>(null)

  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const isMountedRef = useRef(true)
  const savePromiseRef = useRef<Promise<boolean> | null>(null)
  const lastSavedHtmlRef = useRef<string | undefined>(undefined)
  const lastSavedMarkdownRef = useRef<string | undefined>(undefined)
  // The page updates its copy of the text after every save; the baseline belongs to the document loaded first.
  const initialMarkdownRef = useRef(initialMarkdown)
  // Latest whole Markdown the editor loaded or wrote; unedited blocks are written back from it.
  const sourceMarkdownRef = useRef(initialMarkdown)
  const htmlCacheRef = useRef<{ doc: unknown; html: string } | null>(null)
  const initializedCleanRef = useRef(false)
  const versionRef = useRef(initialVersion)
  const pendingSavesRef = useRef<PendingSave[]>([])
  const inFlightQueuedRef = useRef<PendingSave | null>(null)
  const inFlightSaveRef = useRef<InFlightSave | null>(null)
  const pageHideFlushRef = useRef<{ promise: Promise<boolean>; content: string } | null>(null)
  const activeWaitRef = useRef<{ controller: AbortController; restart: boolean } | null>(null)
  const keepaliveNextRef = useRef(false)
  const conflictRef = useRef(false)
  const editedRef = useRef(false)

  if (!initializedCleanRef.current) {
    initializedCleanRef.current = true
    if (initiallyClean && editor) {
      const html = editor.getHTML()
      lastSavedHtmlRef.current = html
      lastSavedMarkdownRef.current = initialMarkdownRef.current
      const doc = editor.state?.doc
      if (doc !== undefined) htmlCacheRef.current = { doc, html }
    }
  }

  useEffect(() => {
    if (!initiallyClean || !editor) return
    const captureLoadedHtml = () => {
      const html = editor.getHTML()
      lastSavedHtmlRef.current = html
      lastSavedMarkdownRef.current = initialMarkdownRef.current
      const doc = editor.state?.doc
      if (doc !== undefined) htmlCacheRef.current = { doc, html }
    }
    // Extensions normalize the loaded document on create (heading anchors), so the clean baseline follows create.
    if (editor.isInitialized === false) {
      editor.on('create', captureLoadedHtml)
      return () => {
        editor.off('create', captureLoadedHtml)
      }
    }
    if (lastSavedHtmlRef.current === undefined) captureLoadedHtml()
  }, [editor, initiallyClean])

  // Keep versionRef in sync with state
  useEffect(() => {
    versionRef.current = version
  }, [version])

  const writer = useMemo(
    () =>
      createNoteWriter({
        imageBaseUrl,
        toEditorHtml: (html) =>
          editor
            ? getHTMLFromFragment(
                createDocument(html, editor.schema, editor.options.parseOptions).content,
                editor.schema,
              )
            : html,
      }),
    [editor, imageBaseUrl],
  )

  useEffect(() => {
    if (!enabled || !editor || !window.requestIdleCallback) return
    const id = window.requestIdleCallback(() => {
      const source = sourceMarkdownRef.current
      if (!editor.isDestroyed && source !== undefined) writer.prepare(source)
    })
    return () => window.cancelIdleCallback(id)
  }, [enabled, editor, writer])

  const toMarkdown = useCallback((snapshot: string) => writer.markdown(snapshot, sourceMarkdownRef.current), [writer])

  const putNote = useCallback(
    (
      content: string,
      noteVersion: number,
      keepalive = false,
      source: NoteSaveSource = 'edit',
      beforeContent?: string,
      wait?: { waitSignal: AbortSignal; onWaiting: (waiting: boolean) => void },
      inFlightSha256?: string,
    ): Promise<Response> => {
      const payload = {
        content,
        version: noteVersion,
        ...(inFlightSha256 !== undefined ? { in_flight_sha256: inFlightSha256 } : {}),
        ...(isReplacementSource(source) ? { source } : {}),
        ...(isReplacementSource(source) && beforeContent !== undefined
          ? { before_replace_content: beforeContent }
          : {}),
      }
      const body = JSON.stringify(payload)
      return authFetch(
        `${API_BASE_URL}/html_notes/task/${taskId}/note`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body,
          // Browsers cap keepalive bodies at 64 KiB; larger notes still go out as a normal request.
          keepalive: keepalive && new TextEncoder().encode(body).length <= KEEPALIVE_BODY_LIMIT_BYTES,
        },
        wait ? { waitSignal: wait.waitSignal, onWaiting: wait.onWaiting } : undefined,
      )
    },
    [taskId],
  )

  // Perform the actual save
  const performSave = useCallback((): Promise<boolean> => {
    if (savePromiseRef.current) return savePromiseRef.current
    if (!enabled) return Promise.resolve(true)
    const firstQueued = pendingSavesRef.current[0]
    if (!firstQueued) {
      if (!editor) return Promise.resolve(true)
      if (!isMountedRef.current) return Promise.resolve(false)
      if (lastSavedHtmlRef.current === editor.getHTML()) return Promise.resolve(true)
    }

    const failSave = (err: unknown, currentVersion: number): false => {
      if (err instanceof ApiError && err.statusCode === 409) {
        conflictRef.current = true
        const headerVersion = Number(err.headers?.get('X-Server-Version') ?? NaN)
        const conflict: ConflictInfo = {
          serverVersion:
            Number.isInteger(headerVersion) && headerVersion >= 0 ? headerVersion : currentVersion + 1,
          clientVersion: currentVersion,
          message: err.message || 'Version conflict detected',
        }
        setConflictInfo(conflict)
        setSaveStatus('conflict')
        onConflict?.(conflict)
        return false
      }
      if (!(err instanceof ApiError)) captureError(err, 'editor-auto-save')
      const saveError = err instanceof Error ? err : new Error('Unknown save error')
      setError(saveError)
      setSaveStatus('error')
      onError?.(saveError)
      return false
    }

    const pending = (async (): Promise<boolean> => {
      while (pendingSavesRef.current.length > 0 || (isMountedRef.current && editor && enabled)) {
        const queued = pendingSavesRef.current[0]
        let snapshot: string
        let source: NoteSaveSource = 'edit'
        let beforeSnapshot: string | undefined
        if (queued) {
          if (isQueuedSaveRedundant(queued, lastSavedHtmlRef.current)) {
            pendingSavesRef.current.shift()
            continue
          }
          snapshot = queued.snapshot
          source = queued.source
          beforeSnapshot = queued.beforeSnapshot
        } else {
          if (!isMountedRef.current || !editor || !enabled) return true
          snapshot = editor.getHTML()
          if (snapshot === lastSavedHtmlRef.current) return true
        }
        if (isMountedRef.current) {
          setSaveStatus('saving')
          setError(null)
        }

        // Read version from ref to avoid stale closure issues
        const currentVersion = versionRef.current
        inFlightQueuedRef.current = queued ?? null
        const waitController = new AbortController()
        const waitAttempt = { controller: waitController, restart: false }
        let response: Response | null = null
        let data: SaveNoteResponse | null = null
        let attemptError: unknown = null
        let inFlightSave: InFlightSave | null = null
        let flush: { promise: Promise<boolean>; content: string } | null = null
        let sentContent = ''

        try {
          try {
            const content = toMarkdown(snapshot)
            sentContent = content
            inFlightSave = { content, version: currentVersion, snapshot }
            inFlightSaveRef.current = inFlightSave
            const beforeContent =
              isReplacementSource(source) && beforeSnapshot !== undefined ? toMarkdown(beforeSnapshot) : undefined
            const keepalive = isReplacementSource(source) || keepaliveNextRef.current
            keepaliveNextRef.current = false
            response = await putNote(content, currentVersion, keepalive, source, beforeContent, {
              waitSignal: waitController.signal,
              onWaiting: (waiting) => {
                if (waiting) activeWaitRef.current = waitAttempt
                else if (activeWaitRef.current === waitAttempt) activeWaitRef.current = null
              },
            })
            data = (await response.json()) as SaveNoteResponse | null
          } catch (err) {
            attemptError = err
          } finally {
            if (inFlightSave && inFlightSaveRef.current === inFlightSave) inFlightSaveRef.current = null
          }

          if (attemptError && waitAttempt.restart) {
            // pagehide aborted only the wait and prepared the latest snapshot; resend it now at this version.
            waitAttempt.restart = false
            if (activeWaitRef.current === waitAttempt) activeWaitRef.current = null
            keepaliveNextRef.current = true
            continue
          }
          if (attemptError === null && data === null) attemptError = new Error('Empty save response')

          flush = pageHideFlushRef.current
          let flushOk: boolean | null = null
          if (flush) {
            flushOk = await flush.promise
            if (pageHideFlushRef.current === flush) pageHideFlushRef.current = null
          }

          if (attemptError) {
            if (flushOk) {
              conflictRef.current = false
              if (queued && pendingSavesRef.current[0] === queued) pendingSavesRef.current.shift()
              if (isMountedRef.current) {
                setVersion(versionRef.current)
                setSaveStatus('saved')
                setConflictInfo(null)
                onSaveComplete?.(versionRef.current, flush?.content ?? sentContent)
              }
              continue
            }
            if (!isMountedRef.current) {
              captureError(attemptError, 'editor-flush-save')
              return false
            }
            return failSave(attemptError, currentVersion)
          }

          const saved = data as SaveNoteResponse
          versionRef.current = Math.max(versionRef.current, saved.version)
          if (!flush) {
            lastSavedHtmlRef.current = snapshot
            lastSavedMarkdownRef.current = sentContent
          }
          if (!flushOk) sourceMarkdownRef.current = sentContent
          if (queued && pendingSavesRef.current[0] === queued) pendingSavesRef.current.shift()
          if (!isMountedRef.current) continue
          conflictRef.current = false
          setVersion(versionRef.current)
          if (!flush) setLastSaved(new Date(saved.saved_at))
          setSaveStatus('saved')
          setConflictInfo(null)
          onSaveComplete?.(versionRef.current, flush && flushOk ? flush.content : sentContent)
        } finally {
          if (inFlightQueuedRef.current === (queued ?? null)) inFlightQueuedRef.current = null
        }
      }
      return true
    })()
    savePromiseRef.current = pending
    void pending.finally(() => {
      if (savePromiseRef.current === pending) {
        savePromiseRef.current = null
        pageHideFlushRef.current = null
      }
    })
    return pending
  }, [editor, enabled, toMarkdown, putNote, onSaveComplete, onError, onConflict])

  // Trigger debounced save
  const triggerSave = useCallback(() => {
    if (!enabled || !editor) return
    editedRef.current = true

    // The last successful write covers only the previous document during the debounce window.
    setSaveStatus((status) => (status === 'saved' ? 'idle' : status))

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current)
    }

    saveTimeoutRef.current = setTimeout(() => {
      if (isMountedRef.current) {
        performSave()
      }
      saveTimeoutRef.current = null
    }, debounceMs)
  }, [enabled, editor, debounceMs, performSave])

  // Immediately save without debounce
  const save = useCallback(
    async (source: NoteSaveSource = 'edit', beforeSnapshot?: string) => {
      if (!enabled) return true
      editedRef.current = true
      if (isReplacementSource(source) && editor) {
        const snapshot = editor.getHTML()
        pendingSavesRef.current.push({
          snapshot,
          source,
          beforeSnapshot: beforeSnapshot === lastSavedHtmlRef.current ? undefined : beforeSnapshot,
        })
      }
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current)
        saveTimeoutRef.current = null
      }
      return performSave()
    },
    [editor, enabled, performSave],
  )

  // Send the editor's latest content before it goes away. The content the server will end up with is
  // the last queued save, the request in flight, or the last successful save, whichever applies first.
  // Pagehide sends a keepalive at the in-flight version with the in-flight digest, because browsers cap
  // all keepalive bodies together and the server accepts it when it lands first (same version) or after
  // that save (same digest); replacement metadata keeps the earliest pre-replacement snapshot for both
  // arrival orders. Unmount queues the latest content as an edit behind an in-flight save. With nothing
  // in flight, the latest content goes out at once with keepalive. While the database resumes nothing
  // was written yet, so pagehide aborts the wait and resends the latest snapshot at the same version.
  const flushPending = useCallback(
    (forPageHide = false) => {
      if (saveTimeoutRef.current !== null) {
        clearTimeout(saveTimeoutRef.current)
        saveTimeoutRef.current = null
      }
      if (!enabled || conflictRef.current) return

      const pending = pendingSavesRef.current
      const latest = editor && !editor.isDestroyed ? editor.getHTML() : pending[pending.length - 1]?.snapshot
      const inFlight = inFlightSaveRef.current

      const sendFlush = (
        snapshot: string,
        source: NoteSaveSource,
        beforeSnapshot: string | undefined,
        noteVersion: number,
        inFlightSha256: string | undefined,
        whileSaving: boolean,
      ) => {
        const content = toMarkdown(snapshot)
        const beforeContent =
          isReplacementSource(source) && beforeSnapshot !== undefined ? toMarkdown(beforeSnapshot) : undefined
        lastSavedHtmlRef.current = snapshot
        lastSavedMarkdownRef.current = content
        const previousSourceMarkdown = sourceMarkdownRef.current
        sourceMarkdownRef.current = content
        const closeInFlight: InFlightSave = { content, version: noteVersion, snapshot }
        if (forPageHide) inFlightSaveRef.current = closeInFlight
        const request = putNote(content, noteVersion, true, source, beforeContent, undefined, inFlightSha256)
          .then((response) => response.json() as Promise<SaveNoteResponse>)
          .then((data): boolean => {
            versionRef.current = Math.max(versionRef.current, data.version)
            if (isMountedRef.current) {
              setVersion(versionRef.current)
              setLastSaved(new Date(data.saved_at))
            }
            return true
          })
          .catch((error): boolean => {
            if (error instanceof ApiError && error.statusCode === 409) conflictRef.current = true
            lastSavedHtmlRef.current = undefined
            lastSavedMarkdownRef.current = undefined
            if (sourceMarkdownRef.current === content) sourceMarkdownRef.current = previousSourceMarkdown
            captureError(error, 'editor-flush-save')
            return false
          })
        if (forPageHide) {
          void request.finally(() => {
            if (inFlightSaveRef.current === closeInFlight) inFlightSaveRef.current = null
          })
        }
        if (forPageHide && whileSaving) pageHideFlushRef.current = { promise: request, content }
      }

      const waitingSave = forPageHide ? activeWaitRef.current : null
      if (waitingSave) {
        if (latest !== undefined) {
          const replacement = earliestReplacementSource(inFlightQueuedRef.current, pending)
          pendingSavesRef.current = [
            {
              snapshot: latest,
              source: replacement?.source ?? 'edit',
              beforeSnapshot: replacement?.beforeSnapshot,
            },
          ]
        }
        waitingSave.restart = true
        waitingSave.controller.abort()
        return
      }

      const queuedLast = pending[pending.length - 1]
      if (inFlight) {
        if (!forPageHide) {
          const serverFinal = queuedLast?.snapshot ?? inFlight.snapshot
          if (latest !== undefined && latest !== serverFinal) {
            pending.push({ snapshot: latest, source: 'edit' })
          }
          return
        }
        if (latest === undefined) return
        const whileSaving = savePromiseRef.current !== null
        if (latest === inFlight.snapshot) {
          pendingSavesRef.current = inFlightQueuedRef.current ? [inFlightQueuedRef.current] : []
          return
        }
        const replacement = earliestReplacementSource(inFlightQueuedRef.current, pending)
        const source = replacement?.source ?? 'edit'
        const content = toMarkdown(latest)
        if (source === 'edit' && content === inFlight.content) {
          pendingSavesRef.current = inFlightQueuedRef.current ? [inFlightQueuedRef.current] : []
          return
        }
        pendingSavesRef.current = inFlightQueuedRef.current ? [inFlightQueuedRef.current] : []
        sendFlush(
          latest,
          source,
          replacement?.beforeSnapshot,
          inFlight.version,
          sha256Hex(inFlight.content),
          whileSaving,
        )
        return
      }

      const whileSaving = savePromiseRef.current !== null
      while (pending.length > 0 && isQueuedSaveRedundant(pending[pending.length - 1], lastSavedHtmlRef.current)) {
        pending.pop()
      }
      const queued = pending[pending.length - 1]
      if (queued) {
        const snapshot = latest ?? queued.snapshot
        let source = queued.source
        let beforeSnapshot = queued.beforeSnapshot
        if (snapshot !== queued.snapshot) {
          if (forPageHide) {
            const replacement = earliestReplacementSource(null, pending)
            source = replacement?.source ?? 'edit'
            beforeSnapshot = replacement?.beforeSnapshot
          } else {
            source = 'edit'
            beforeSnapshot = undefined
          }
        }
        pendingSavesRef.current = []
        sendFlush(snapshot, source, beforeSnapshot, versionRef.current, undefined, whileSaving)
        return
      }
      if (latest === undefined || latest === lastSavedHtmlRef.current) return
      if (lastSavedHtmlRef.current === undefined && !editedRef.current) return
      sendFlush(latest, 'edit', undefined, versionRef.current, undefined, whileSaving)
    },
    [editor, enabled, toMarkdown, putNote],
  )

  const flushPendingRef = useRef(flushPending)
  useEffect(() => {
    flushPendingRef.current = flushPending
  }, [flushPending])

  useEffect(() => {
    isMountedRef.current = true
    const onPageHide = () => flushPendingRef.current(true)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      flushPendingRef.current()
      isMountedRef.current = false
    }
  }, [])

  // Resolve conflict
  const resolveConflict = useCallback(
    async (strategy: 'mine' | 'theirs') => {
      if (!conflictInfo || !editor) return

      if (strategy === 'mine') {
        // Force save with server's version (will overwrite server content)
        // Update ref immediately so performSave reads the correct version
        conflictRef.current = false
        versionRef.current = conflictInfo.serverVersion
        setVersion(conflictInfo.serverVersion)
        setConflictInfo(null)
        setSaveStatus('idle')
        // Trigger save - performSave reads from versionRef, not stale state
        await performSave()
      } else {
        if (savePromiseRef.current) await savePromiseRef.current
        if (saveTimeoutRef.current) {
          clearTimeout(saveTimeoutRef.current)
          saveTimeoutRef.current = null
        }
        const reload = (async (): Promise<boolean> => {
          setSaveStatus('saving')
          setError(null)
          try {
            const latest = await fetchNoteContent(taskId)
            if (!isMountedRef.current) return false
            if (!latest) throw new Error('Note content is unavailable')
            editor.commands.setContent(markdownToEditorHtml(latest.content, imageBaseUrl), { emitUpdate: false })
            const html = editor.getHTML()
            versionRef.current = latest.version
            lastSavedHtmlRef.current = html
            lastSavedMarkdownRef.current = latest.content
            sourceMarkdownRef.current = latest.content
            const doc = editor.state?.doc
            if (doc !== undefined) htmlCacheRef.current = { doc, html }
            pendingSavesRef.current = []
            conflictRef.current = false
            setVersion(latest.version)
            setLastSaved(latest.updated_at ? new Date(latest.updated_at) : null)
            setConflictInfo(null)
            setSaveStatus('saved')
            onSaveComplete?.(latest.version, latest.content)
            return true
          } catch (cause) {
            if (!isMountedRef.current) return false
            const error = cause instanceof Error ? cause : new Error('Failed to reload note')
            setError(error)
            setSaveStatus('error')
            onError?.(error)
            return false
          }
        })()
        savePromiseRef.current = reload
        await reload
        if (savePromiseRef.current === reload) savePromiseRef.current = null
      }
    },
    [conflictInfo, editor, performSave, taskId, imageBaseUrl, onSaveComplete, onError],
  )

  // Clear error state
  const clearError = useCallback(() => {
    setError(null)
    if (saveStatus === 'error') {
      setSaveStatus('idle')
    }
  }, [saveStatus])

  const savedMarkdown = useCallback((): string | null => {
    if (!editor || editor.isDestroyed) return null
    if (savePromiseRef.current !== null || inFlightSaveRef.current !== null) return null
    const savedHtml = lastSavedHtmlRef.current
    const markdown = lastSavedMarkdownRef.current
    if (savedHtml === undefined || markdown === undefined) return null
    const doc = editor.state?.doc
    let html: string
    if (doc !== undefined && htmlCacheRef.current?.doc === doc) {
      html = htmlCacheRef.current.html
    } else {
      html = editor.getHTML()
      if (doc !== undefined) htmlCacheRef.current = { doc, html }
    }
    return html === savedHtml ? markdown : null
  }, [editor])

  const markdown = useCallback((): string => {
    if (!editor || editor.isDestroyed) return ''
    const html = editor.getHTML()
    const saved = html === lastSavedHtmlRef.current ? lastSavedMarkdownRef.current : undefined
    return saved ?? toMarkdown(html)
  }, [editor, toMarkdown])

  return {
    saveStatus,
    lastSaved,
    error,
    version,
    conflictInfo,
    triggerSave,
    save,
    resolveConflict,
    savedMarkdown,
    markdown,
    clearError,
  }
}
