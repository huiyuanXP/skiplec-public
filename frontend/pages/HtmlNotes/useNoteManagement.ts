import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiService, type DeleteNoteResponse, type NoteBatchAction, type NoteBatchResult } from '../../services/api'
import { ApiError } from '../../services/api/client'
import { NoteBatchError, sendNoteBatch } from '../../services/noteBatch'
import { usePurposeModelSelection, type PurposeModelSelection } from '../../hooks/usePurposeModelSelection'
import { sourceFailure, useReadingSource, type SourceFailure } from '../../hooks/useReadingSource'
import { useCache } from '../../contexts/CacheContext'
import { useTaskNotifications } from '../../components/NotificationSystem'
import { fetchNoteContent, NoteContent } from '../../services/noteContentService'
import { setCacheItem, CacheKeys } from '../../services/cacheService'
import { GeneratingNote } from '../../types'
import { QuotedContext } from '../../components/QuotedContextPopup'
import { trackNoteDeleted } from '../../lib/analytics'
import { captureError } from '../../lib/errors'
import { publishNotesDeleted } from '../../lib/noteDeletions'
import { useTrashUndo } from '../../hooks/useTrashUndo'
import type { TiptapEditorRef } from '../../components/TiptapEditor'
import { HtmlNoteView } from './types'
import { noteViewFromItem } from './noteView'
import type { GenerationRegistry } from './generationRegistry'
import { rememberDismissal } from '../../lib/dismissals'
import { enrichmentDismissalKey } from './taskRecovery'

export interface UseNoteManagementReturn {
  notes: HtmlNoteView[]
  setNotes: React.Dispatch<React.SetStateAction<HtmlNoteView[]>>
  selectedNoteId: string | null
  setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>
  loadingNotes: boolean
  notesError: unknown
  /** The note list has loaded successfully at least once; later refreshes and failures keep it true. */
  notesLoaded: boolean
  isDialogOpen: boolean
  setIsDialogOpen: React.Dispatch<React.SetStateAction<boolean>>
  selectedNote: HtmlNoteView | null
  noteContentData: NoteContent | null
  setNoteContentData: React.Dispatch<React.SetStateAction<NoteContent | null>>
  loadingNoteContent: boolean
  noteContentError: string | null
  isNoteEditEnabled: boolean
  deleteDialogOpen: boolean
  setDeleteDialogOpen: React.Dispatch<React.SetStateAction<boolean>>
  noteToDelete: { id: string; title: string; taskId: string } | null
  setNoteToDelete: React.Dispatch<React.SetStateAction<{ id: string; title: string; taskId: string } | null>>
  isDeleting: boolean
  quotedContext: QuotedContext | null
  quotedContextVersion: number
  autoConfirmQuotedContext: boolean
  imageDescriptions: { slides: any; frames: any }
  imageDescriptionFailure?: SourceFailure
  fetchNotes: () => Promise<void>
  /** Reloads the list and returns the mapped notes, or null when the list could not be refreshed. */
  refreshNotes: () => Promise<HtmlNoteView[] | null>
  retryLoadNoteContent: () => void
  /** Reload editor content and version when the given task's note is selected. */
  reloadNoteContent: (taskId: string) => Promise<NoteContent | null>
  /** Refresh an open note after a background change, keeping unsaved editor text. */
  refreshOpenNote: (taskId: string) => Promise<NoteContent | null>
  handleSelectNote: (noteId: string) => void
  handleRenameNote: (noteId: string, newTitle: string) => Promise<void>
  /** Pins or unpins a note; the change shows at once and reverts when the server rejects it. */
  handleTogglePinNote: (noteId: string, pinned: boolean) => Promise<void>
  /** Copies a note (materials included) and lists the copy at the top of the notes. */
  handleDuplicateNote: (noteId: string) => Promise<void>
  handleBatchNotes: (ids: string[], action: NoteBatchAction, targetId?: string | null) => Promise<string[]>
  handleDeleteNoteRequest: (noteId: string, noteTitle: string) => void
  handleDeleteNoteConfirm: () => Promise<void>
  handleDeleteNoteCancel: () => void
  handleDeleteGeneratingNote: (generatingId: string, title: string) => Promise<void>
  handleDeleteGeneratingNoteConfirm: (
    generatingNotes: GeneratingNote[],
    selectedGeneratingNoteId: string | null,
    setGeneratingNotes: React.Dispatch<React.SetStateAction<GeneratingNote[]>>,
    setSelectedGeneratingNoteId: React.Dispatch<React.SetStateAction<string | null>>,
    generationTasks: GenerationRegistry,
    /** The course the sidebar is scoped to. */
    currentCourseId: string | null,
  ) => Promise<void>
  handleClearQuotedContext: () => void
  handleConfirmQuotedContext: () => void
  handleEditorTextSelect: (context: QuotedContext) => void
  /** Hands the context to the Chat input, which attaches it without a confirmation step. */
  handleAttachQuotedContext: (context: QuotedContext) => void
  chatSelection: PurposeModelSelection
}

interface UseNoteManagementOptions {
  /** Task id to select once the note list contains it (e.g. named by the URL). */
  initialTaskId?: string | null
  /** Editor showing the open note; a background refresh saves its unsaved text first. */
  editorRef?: { current: TiptapEditorRef | null }
  /** Remounts the open editor when a background refresh replaces its content. */
  onEditorReload?: () => void
}

export function useNoteManagement({
  initialTaskId = null,
  editorRef,
  onEditorReload,
}: UseNoteManagementOptions = {}): UseNoteManagementReturn {
  const { t } = useTranslation()
  const { notifySuccess, notifyError } = useTaskNotifications()
  const { fetchNotesList, addNoteToCache, removeNoteFromCache, updateNoteInCache, fetchAllPagesJson } = useCache()

  const [notes, setNotes] = useState<HtmlNoteView[]>([])
  const [selectedNoteId, setSelection] = useState<string | null>(null)
  // Every explicit selection, "none" included, ends the initial URL selection.
  const initialPendingRef = useRef(true)
  const setSelectedNoteId = useCallback((value: React.SetStateAction<string | null>) => {
    initialPendingRef.current = false
    setSelection(value)
  }, [])
  const [loadingNotes, setLoadingNotes] = useState(false)
  const [notesError, setNotesError] = useState<unknown>(null)
  const [notesLoaded, setNotesLoaded] = useState(false)
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [noteToDelete, setNoteToDelete] = useState<{
    id: string
    title: string
    taskId: string
  } | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [noteContentData, setNoteContentDataState] = useState<NoteContent | null>(null)
  const noteContentDataRef = useRef<NoteContent | null>(null)
  const setNoteContentData = useCallback<React.Dispatch<React.SetStateAction<NoteContent | null>>>((value) => {
    const next =
      typeof value === 'function'
        ? (value as (previous: NoteContent | null) => NoteContent | null)(noteContentDataRef.current)
        : value
    noteContentDataRef.current = next
    setNoteContentDataState(next)
  }, [])
  const [loadingNoteContent, setLoadingNoteContent] = useState(false)
  const [noteContentError, setNoteContentError] = useState<string | null>(null)
  const [quotedContext, setQuotedContext] = useState<QuotedContext | null>(null)
  const [quotedContextVersion, setQuotedContextVersion] = useState(0)
  const [autoConfirmQuotedContext, setAutoConfirmQuotedContext] = useState(false)
  const noteContentRequestIdRef = useRef(0)
  const refreshRequestIdRef = useRef(0)
  const openEditorRef = useRef(editorRef)
  openEditorRef.current = editorRef
  const editorReloadRef = useRef(onEditorReload)
  editorReloadRef.current = onEditorReload

  const isNoteEditEnabled = import.meta.env.VITE_ENABLE_NOTE_EDIT !== 'false'

  const selectedNote = notes.find((note) => note.id === selectedNoteId) || null
  const chatSelection = usePurposeModelSelection('chat', {
    resetKey: selectedNote?.taskId ?? null,
  })

  // Read after awaits, so both have to be current rather than captured by a handler.
  const notesRef = useRef(notes)
  notesRef.current = notes
  const lastOpenNoteIdRef = useRef(selectedNoteId)
  if (selectedNoteId) lastOpenNoteIdRef.current = selectedNoteId

  // Only the newest list request may update state; a slower, older response is dropped.
  const notesRequestIdRef = useRef(0)
  const initialTaskIdRef = useRef(initialTaskId)
  const loadNotes = useCallback(
    async (): Promise<HtmlNoteView[] | null> => {
      const requestId = ++notesRequestIdRef.current
      setLoadingNotes(true)
      try {
        const list = await fetchNotesList()
        if (requestId !== notesRequestIdRef.current) return null
        const mapped: HtmlNoteView[] = list.map(noteViewFromItem)
        setNotesLoaded(true)
        setNotesError(null)
        setNotes(mapped)
        const initial =
          initialPendingRef.current && initialTaskIdRef.current
            ? mapped.find((note) => note.taskId === initialTaskIdRef.current)
            : undefined
        if (initial) initialPendingRef.current = false
        const visibleIds = new Set(mapped.map((note) => note.id))
        setSelection((current) => {
          if (current) return visibleIds.has(current) ? current : null
          return initial?.id ?? null
        })
        return mapped
      } catch (error) {
        if (requestId !== notesRequestIdRef.current) return null
        captureError(error, 'notes-fetch-list')
        setNotesError(() => error)
        return null
      } finally {
        if (requestId === notesRequestIdRef.current) setLoadingNotes(false)
      }
    },
    [fetchNotesList],
  )

  const fetchNotes = useCallback(async (): Promise<void> => {
    await loadNotes()
  }, [loadNotes])

  useEffect(() => {
    fetchNotes()
  }, [fetchNotes])

  const notifyMovedToTrash = useTrashUndo(fetchNotes)

  // Load note content for editor (auto-loads when markdown note is selected)
  const loadNoteContentForEditor = useCallback(async (taskId: string, fileName: string): Promise<NoteContent | null> => {
    const requestId = ++noteContentRequestIdRef.current
    refreshRequestIdRef.current += 1
    setLoadingNoteContent(true)
    setNoteContentError(null)
    try {
      const data = await fetchNoteContent(taskId)
      if (requestId !== noteContentRequestIdRef.current) return null

      if (!data) {
        // Note was deleted or never generated — not an error to report
        setNoteContentData(null)
        setNoteContentError('noteNotFound')
        return null
      }

      setNoteContentData(data)
      await setCacheItem(CacheKeys.MARKDOWN_CONTENT(taskId, fileName), data.content)
      return requestId === noteContentRequestIdRef.current ? data : null
    } catch (error) {
      if (requestId !== noteContentRequestIdRef.current) return null
      captureError(error, 'notes-load-content')
      setNoteContentData(null)
      setNoteContentError('Failed to load note content.')
      return null
    } finally {
      if (requestId === noteContentRequestIdRef.current) {
        setLoadingNoteContent(false)
      }
    }
  }, [setNoteContentData])

  const retryLoadNoteContent = useCallback(() => {
    if (!selectedNote || selectedNote.noteType !== 'markdown') return
    void loadNoteContentForEditor(selectedNote.taskId, selectedNote.fileName)
  }, [selectedNote, loadNoteContentForEditor])

  const selectedNoteRef = useRef(selectedNote)
  selectedNoteRef.current = selectedNote
  const reloadNoteContent = useCallback(
    (taskId: string): Promise<NoteContent | null> => {
      const note = selectedNoteRef.current
      if (note?.noteType !== 'markdown' || note.taskId !== taskId) return Promise.resolve(null)
      return loadNoteContentForEditor(note.taskId, note.fileName)
    },
    [loadNoteContentForEditor],
  )

  // Refresh an open note without dropping unsaved editor text: save the draft first, fetch the
  // latest body silently, and only replace the editor when its version advanced and no edits remain.
  const refreshOpenNote = useCallback(
    async (taskId: string): Promise<NoteContent | null> => {
      const isOpen = () => {
        const note = selectedNoteRef.current
        return note?.taskId === taskId && note.noteType === 'markdown'
      }
      if (!isOpen()) return null
      const editor = openEditorRef.current?.current ?? null
      if (editor && editor.savedMarkdown() === null) {
        // Keep the user's edits: the editor's own save reports the version conflict and offers both versions.
        const saved = await editor.save()
        if (!saved || editor.savedMarkdown() === null) return null
        if (!isOpen()) return null
      }
      const requestId = ++refreshRequestIdRef.current
      try {
        const data = await fetchNoteContent(taskId)
        if (requestId !== refreshRequestIdRef.current || !isOpen()) return null
        if (!data) return null
        const note = selectedNoteRef.current
        if (note?.taskId !== taskId) return null
        await setCacheItem(CacheKeys.MARKDOWN_CONTENT(taskId, note.fileName), data.content)
        if (requestId !== refreshRequestIdRef.current || !isOpen()) return null
        const current = noteContentDataRef.current
        if (current?.task_id === taskId && data.version <= current.version) return data
        const activeEditor = openEditorRef.current?.current ?? null
        if (activeEditor && activeEditor.savedMarkdown() === null) {
          // Text typed while the body loaded stays in the editor and its save reports the conflict.
          await activeEditor.save()
          return data
        }
        const latest = noteContentDataRef.current
        if (latest?.task_id === taskId && data.version <= latest.version) return data
        noteContentDataRef.current = data
        setNoteContentData(data)
        setNoteContentError(null)
        editorReloadRef.current?.()
        return data
      } catch (error) {
        if (requestId === refreshRequestIdRef.current) captureError(error, 'notes-refresh-content')
        return null
      }
    },
    [setNoteContentData],
  )

  // Reset note content when note changes
  useEffect(() => {
    setNoteContentData(null)
    setNoteContentError(null)
    setLoadingNoteContent(false)
    return () => {
      noteContentRequestIdRef.current += 1
      refreshRequestIdRef.current += 1
    }
  }, [selectedNoteId, setNoteContentData])

  const readSlides = useCallback((id: string) => fetchAllPagesJson(id, 'slides_img'), [fetchAllPagesJson])
  const readFrames = useCallback((id: string) => fetchAllPagesJson(id, 'frames'), [fetchAllPagesJson])
  const slides = useReadingSource(selectedNote?.taskId, readSlides)
  const frames = useReadingSource(selectedNote?.taskId, readFrames)
  const imageDescriptions = useMemo(
    () => ({ slides: slides?.data ?? null, frames: frames?.data ?? null }),
    [slides, frames],
  )

  // Clear quoted context when note changes
  useEffect(() => {
    setQuotedContext(null)
    setAutoConfirmQuotedContext(false)
  }, [selectedNoteId])

  const handleClearQuotedContext = useCallback((): void => {
    setQuotedContext(null)
    setAutoConfirmQuotedContext(false)
  }, [])

  // The Chat input holds its own copy, so a dismissed quote stays dismissed.
  const handleConfirmQuotedContext = handleClearQuotedContext

  const handleEditorTextSelect = useCallback((context: QuotedContext): void => {
    setAutoConfirmQuotedContext(false)
    setQuotedContext(context)
  }, [])

  const handleAttachQuotedContext = useCallback((context: QuotedContext): void => {
    setAutoConfirmQuotedContext(true)
    setQuotedContext(context)
    setQuotedContextVersion((version) => version + 1)
  }, [])

  const handleSelectNote = (noteId: string): void => {
    setSelectedNoteId(noteId)
  }

  const loadedSelectionRef = useRef<{ id: string; taskId: string; fileName: string; noteType: string } | null>(null)

  // Auto-load note content for editor when a markdown note is selected; a renamed open note
  // refreshes through the shared rule that preserves unsaved text.
  useEffect(() => {
    const note = selectedNote
    const previous = loadedSelectionRef.current
    if (note?.noteType !== 'markdown') {
      loadedSelectionRef.current = note
        ? { id: note.id, taskId: note.taskId, fileName: note.fileName, noteType: note.noteType }
        : null
      return
    }
    loadedSelectionRef.current = { id: note.id, taskId: note.taskId, fileName: note.fileName, noteType: note.noteType }
    const alreadyOpen =
      previous?.id === note.id &&
      previous.taskId === note.taskId &&
      previous.noteType === 'markdown' &&
      noteContentDataRef.current?.task_id === note.taskId
    if (alreadyOpen) {
      if (previous.fileName !== note.fileName) void refreshOpenNote(note.taskId)
      return
    }
    loadNoteContentForEditor(note.taskId, note.fileName)
  }, [
    selectedNote?.id,
    selectedNote?.noteType,
    selectedNote?.taskId,
    selectedNote?.fileName,
    loadNoteContentForEditor,
    refreshOpenNote,
  ])

  const handleRenameNote = async (noteId: string, newTitle: string): Promise<void> => {
    const note = notes.find((n) => n.id === noteId)
    if (!note) return

    try {
      const result = await apiService.renameNote(note.taskId, newTitle)
      const newFileName = result.new_file_name
      const opened = loadedSelectionRef.current
      if (opened?.id === noteId) loadedSelectionRef.current = { ...opened, fileName: newFileName }
      setNotes((prev) =>
        prev.map((n) => {
          if (n.id !== noteId) return n
          return { ...n, title: newTitle, fileName: newFileName }
        }),
      )

      // Sync IndexedDB cache so re-fetches don't revert to stale data
      await updateNoteInCache(note.taskId, {
        file_name: newFileName,
        display_name: newFileName.replace(/\.[^.]+$/, ''),
      })
      // The rename saved a new version; the caller keeps the editor locked until the open note holds it.
      await refreshOpenNote(note.taskId)
    } catch (error) {
      captureError(error, 'note-rename')
      throw error
    }
  }

  const handleTogglePinNote = async (noteId: string, pinned: boolean): Promise<void> => {
    const note = notes.find((n) => n.id === noteId)
    if (!note) return
    const setPinned = (value: boolean) =>
      setNotes((prev) => prev.map((n) => (n.id === noteId ? { ...n, pinned: value } : n)))
    setPinned(pinned)
    try {
      await apiService.pinNote(note.taskId, pinned)
      await updateNoteInCache(note.taskId, { pinned })
    } catch (error) {
      captureError(error, 'note-pin')
      setPinned(note.pinned ?? false)
      notifyError(t('Task failed'), t('Failed to update pin'))
    }
  }

  const duplicatingTaskIdsRef = useRef(new Set<string>())
  const handleDuplicateNote = async (noteId: string): Promise<void> => {
    const note = notes.find((n) => n.id === noteId)
    if (!note || duplicatingTaskIdsRef.current.has(note.taskId)) return
    duplicatingTaskIdsRef.current.add(note.taskId)
    try {
      const item = await apiService.duplicateNote(note.taskId)
      setNotes((prev) => [noteViewFromItem(item), ...prev])
      await addNoteToCache(item)
      notifySuccess(t('Success'), t('Note duplicated'))
    } catch (error) {
      captureError(error, 'note-duplicate')
      notifyError(t('Task failed'), t('Failed to duplicate note'))
    } finally {
      duplicatingTaskIdsRef.current.delete(note.taskId)
    }
  }

  const trashMessage = (count: number): string =>
    count === 1
      ? t('Note moved to Trash. You can restore it for 7 days.')
      : t('{{count}} notes moved to Trash. You can restore them for 7 days.', { count })

  const applyBatchResults = (
    selected: HtmlNoteView[],
    results: NoteBatchResult[],
    action: NoteBatchAction,
    targetId: string | null,
  ): Set<string> => {
    const succeeded = new Set(results.filter((item) => item.ok).map((item) => item.task_id))
    const completedIds = new Set(selected.filter((note) => succeeded.has(note.taskId)).map((note) => note.id))
    if (action === 'delete') {
      publishNotesDeleted([...succeeded])
      setNotes((prev) => prev.filter((note) => !succeeded.has(note.taskId)))
      for (const taskId of succeeded) {
        void removeNoteFromCache(taskId).catch((error) => captureError(error, 'note-cache-delete'))
      }
    } else {
      const patch = action === 'move_course' ? { courseId: targetId, folderId: null } : { folderId: targetId }
      setNotes((prev) => prev.map((note) => (succeeded.has(note.taskId) ? { ...note, ...patch } : note)))
    }
    if (action !== 'move_folder') {
      setSelectedNoteId((current) => (current && completedIds.has(current) ? null : current))
    }
    return completedIds
  }

  const handleBatchNotes: UseNoteManagementReturn['handleBatchNotes'] = async (ids, action, targetId = null) => {
    const selected = notes.filter((note) => ids.includes(note.id))
    if (!selected.length) return ids
    const taskIds = [...new Set(selected.map((note) => note.taskId))]
    let results: NoteBatchResult[] = []
    let batchError: unknown = null
    try {
      results = (await sendNoteBatch(taskIds, action, targetId)).results
    } catch (error) {
      if (error instanceof NoteBatchError) results = error.results
      batchError = error
    }
    const completedIds = results.length ? applyBatchResults(selected, results, action, targetId) : new Set<string>()
    const remainingIds = ids.filter((id) => !completedIds.has(id))
    const removed =
      action === 'delete'
        ? results.filter((item) => item.ok && item.changed !== false).map((item) => item.task_id)
        : []
    await fetchNotes()
    if (removed.length) notifyMovedToTrash('note', removed, trashMessage(removed.length))
    if (batchError) {
      if (batchError instanceof NoteBatchError) {
        throw new NoteBatchError(batchError.message, batchError.results, batchError.cause, remainingIds)
      }
      throw batchError
    }
    return remainingIds
  }

  const handleDeleteNoteRequest = (noteId: string, noteTitle: string): void => {
    const note = notes.find((n) => n.id === noteId)
    if (!note) return
    setNoteToDelete({ id: noteId, title: noteTitle, taskId: note.taskId })
    setDeleteDialogOpen(true)
  }

  const handleDeleteNoteConfirm = async (): Promise<void> => {
    if (!noteToDelete) return

    setIsDeleting(true)
    try {
      const response = await apiService.deleteHtmlNote(noteToDelete.taskId)
      publishNotesDeleted([noteToDelete.taskId])
      setNotes((prev) => prev.filter((note) => note.id !== noteToDelete.id))
      removeNoteFromCache(noteToDelete.taskId)

      if (selectedNoteId === noteToDelete.id) {
        setSelectedNoteId(null)
      }
      trackNoteDeleted()
      if (response.restorable) {
        notifyMovedToTrash('note', noteToDelete.taskId, trashMessage(1))
      } else {
        notifySuccess(t('Success'), t('Note deleted successfully'))
      }
    } catch (error) {
      captureError(error, 'note-delete')
      notifyError(t('Task failed'), t('Failed to delete note'))
    } finally {
      setIsDeleting(false)
      setDeleteDialogOpen(false)
      setNoteToDelete(null)
    }
  }

  function handleDeleteNoteCancel(): void {
    if (!isDeleting) {
      setDeleteDialogOpen(false)
      setNoteToDelete(null)
    }
  }

  const handleDeleteGeneratingNote = async (generatingId: string, title: string): Promise<void> => {
    // Show confirmation dialog by reusing the existing delete dialog
    setNoteToDelete({ id: generatingId, title, taskId: '' })
    setDeleteDialogOpen(true)
  }

  const handleDeleteGeneratingNoteConfirm = async (
    generatingNotes: GeneratingNote[],
    selectedGeneratingNoteId: string | null,
    setGeneratingNotes: React.Dispatch<React.SetStateAction<GeneratingNote[]>>,
    setSelectedGeneratingNoteId: React.Dispatch<React.SetStateAction<string | null>>,
    generationTasks: GenerationRegistry,
    currentCourseId: string | null,
  ): Promise<void> => {
    if (!noteToDelete) return

    const generatingNote = generatingNotes.find((n) => n.id === noteToDelete.id)
    if (!generatingNote) {
      // This is a regular note delete, use existing handler
      await handleDeleteNoteConfirm()
      return
    }

    setIsDeleting(true)
    const enrichment = !!generatingNote.enrichment

    try {
      const { taskFolder } = generatingNote
      const response: DeleteNoteResponse | undefined = await generationTasks.runDeletion(
        noteToDelete.id,
        async () => {
          // Cancel all running tasks associated with this generating note (best-effort).
          if (generatingNote.stages) {
            const cancelPromises = generatingNote.stages
              .filter((stage) => stage.taskId && stage.status !== 'completed')
              .map(async (stage) => {
                try {
                  await apiService.cancelTask(stage.taskId!)
                } catch (error) {
                  // A finished task cancels with 200, so a failure means the cancel did not arrive.
                  if (enrichment && !(error instanceof ApiError && error.statusCode === 404)) throw error
                }
              })
            await Promise.all(cancelPromises)
          }

          if (enrichment) {
            // A transcribed recording waiting for its note has only the recording task to key the dismissal.
            const noteTaskId = generatingNote.stages?.find((stage) => stage.name === 'note')?.taskId
            const recordingTaskId = generatingNote.stages?.find((stage) => stage.name === 'recording')?.taskId
            const dismissedTaskId = noteTaskId || recordingTaskId
            if (dismissedTaskId) rememberDismissal(enrichmentDismissalKey(dismissedTaskId))
            return undefined
          }

          if (!taskFolder) return undefined
          try {
            return await apiService.deleteHtmlNote(taskFolder)
          } catch (error) {
            // A card deleted before its create finished has no server content yet; it is already gone.
            if (error instanceof ApiError && error.statusCode === 404) return undefined
            throw error
          }
        },
      )

      if (!enrichment && taskFolder && response) {
        publishNotesDeleted([taskFolder])
        removeNoteFromCache(taskFolder)
      }

      // Remove from generating notes state
      setGeneratingNotes((prev) => prev.filter((n) => n.id !== noteToDelete.id))

      if (selectedGeneratingNoteId === noteToDelete.id) {
        setSelectedGeneratingNoteId(null)
        // Bring back the note the card replaced, as long as the sidebar still lists its course.
        // An enrichment card shares its folder with its note, which stays in the list.
        const previous = enrichment
          ? notesRef.current.find((note) => note.taskId === taskFolder)
          : notesRef.current.find((note) => note.id === lastOpenNoteIdRef.current)
        const inScope = previous && (previous.courseId ?? null) === currentCourseId
        if (inScope && (enrichment || previous.taskId !== taskFolder)) {
          setSelectedNoteId((current) => current ?? previous.id)
        }
      }

      if (enrichment) {
        notifySuccess(t('Success'), t('The card was removed and the note is kept.'))
      } else if (response?.restorable) {
        setNotes((prev) => prev.filter((note) => note.taskId !== taskFolder))
        notifyMovedToTrash('note', taskFolder, trashMessage(1))
      } else {
        notifySuccess(t('Success'), t('Note deleted successfully'))
      }
    } catch (error) {
      captureError(error, 'note-delete-generating')
      notifyError(
        t('Task failed'),
        enrichment
          ? t('The enrichment was not removed. Check your connection and try again.')
          : t('Failed to delete note'),
      )
    } finally {
      setIsDeleting(false)
      setDeleteDialogOpen(false)
      setNoteToDelete(null)
    }
  }

  return {
    notes,
    setNotes,
    selectedNoteId,
    setSelectedNoteId,
    loadingNotes,
    notesError,
    notesLoaded,
    isDialogOpen,
    setIsDialogOpen,
    selectedNote,
    noteContentData,
    setNoteContentData,
    loadingNoteContent,
    noteContentError,
    isNoteEditEnabled,
    deleteDialogOpen,
    setDeleteDialogOpen,
    noteToDelete,
    setNoteToDelete,
    isDeleting,
    quotedContext,
    quotedContextVersion,
    autoConfirmQuotedContext,
    imageDescriptions,
    imageDescriptionFailure: sourceFailure(slides?.failure, frames?.failure),
    fetchNotes,
    refreshNotes: loadNotes,
    retryLoadNoteContent,
    reloadNoteContent,
    refreshOpenNote,
    handleSelectNote,
    handleRenameNote,
    handleTogglePinNote,
    handleDuplicateNote,
    handleBatchNotes,
    handleDeleteNoteRequest,
    handleDeleteNoteConfirm,
    handleDeleteNoteCancel,
    handleDeleteGeneratingNote,
    handleDeleteGeneratingNoteConfirm,
    handleClearQuotedContext,
    handleConfirmQuotedContext,
    handleEditorTextSelect,
    handleAttachQuotedContext,
    chatSelection,
  }
}
