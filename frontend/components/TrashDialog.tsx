import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import {
  BookOpen,
  FileText,
  Folder,
  GitBranch,
  Languages,
  Lightbulb,
  Merge,
  MessageSquare,
  NotebookText,
  Paperclip,
  Plug,
  Puzzle,
  RotateCcw,
  ScrollText,
  Sparkles,
  Trash2,
  Waypoints,
} from 'lucide-react'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { EmptyState } from '@/components/ui/EmptyState'
import { controlBandButton, controlQuietButton, rowList } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import { Tooltip } from '@/components/ui/Tooltip'
import { apiService, type TrashEntry, type TrashKind } from '../services/api'
import { ApiError } from '../services/api/client'
import { undoConflictReason } from '../services/api/knowledgeApi'
import { useOptionalEndpointConfig } from '../contexts/EndpointConfigContext'
import { captureError } from '../lib/errors'
import { UNDO_CONFLICT_MESSAGES, undoFailureMessage } from '../lib/knowledgeUndo'
import { explainFailure } from '../lib/providerErrors'
import { DeleteConfirmDialog } from './DeleteConfirmDialog'
import { RestoreNameForm } from './RestoreNameForm'
import { contentLabel } from '@/lib/contentLabel'

interface TrashDialogProps {
  onClose: () => void
  /** Called after an item came back, so the caller reloads notes, folders and courses. */
  onRestored: (kind: TrashKind) => void | Promise<void>
}

const KIND_ICON = {
  endpoint: Plug,
  note: FileText,
  plugin_document: Puzzle,
  paper: ScrollText,
  folder: Folder,
  paper_folder: Folder,
  course: BookOpen,
  study_branch: GitBranch,
  conversation: MessageSquare,
  knowledge_point: Lightbulb,
  knowledge_merge: Merge,
  cheatsheet: NotebookText,
  explanation: Sparkles,
  translation: Languages,
  material: Paperclip,
  knowledge_relation: Waypoints,
} as const
const KIND_LABEL: Record<TrashKind, string> = {
  endpoint: 'Endpoint',
  note: 'Note',
  plugin_document: 'Plugin document',
  paper: 'Paper',
  folder: 'Folder',
  paper_folder: 'Paper folder',
  course: 'Course',
  study_branch: 'Study branch',
  conversation: 'Chat conversation',
  knowledge_point: 'Knowledge point',
  knowledge_merge: 'Merged points',
  cheatsheet: 'Cheat sheet',
  explanation: 'Explanation',
  translation: 'Paper translation',
  material: 'Source material',
  knowledge_relation: 'Knowledge relation',
}

type TrashError = 'load' | 'restore' | 'delete'
const ERROR_TEXT: Record<TrashError, string> = {
  load: 'Failed to load Trash',
  restore: 'Failed to restore from Trash',
  delete: 'Failed to delete permanently',
}
type TrashFailure = { key: TrashError; cause: unknown; entryKind?: TrashKind }

type Pending = { type: 'item'; entry: TrashEntry } | { type: 'all' }

type RestoreForm = {
  key: string
  entry: TrashEntry
  stem: string
  extension: string
  takenName: string
  failure: unknown | null
  invalid: boolean
}

const keyOf = (entry: TrashEntry) => `${entry.kind}:${entry.id}`

function splitFileName(name: string): { stem: string; extension: string } {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return { stem: name, extension: '' }
  return { stem: name.slice(0, dot), extension: name.slice(dot) }
}

/** Default name keeps the original stem and adds a sequence number that continues an existing one. */
function nextStem(stem: string): string {
  const match = /^(.*) \((\d+)\)$/.exec(stem)
  return match ? `${match[1]} (${Number(match[2]) + 1})` : `${stem} (2)`
}

/** Mount it while the Trash view is open; it loads the list on mount. */
export function TrashDialog({ onClose, onRestored }: TrashDialogProps): JSX.Element {
  const { t, i18n } = useTranslation()
  const endpointConfig = useOptionalEndpointConfig()
  const [entries, setEntries] = useState<TrashEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<TrashFailure | null>(null)
  const errorRef = useRef<HTMLDivElement>(null)
  const [restoring, setRestoring] = useState(false)
  const [pending, setPending] = useState<Pending | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [restoreForm, setRestoreForm] = useState<RestoreForm | null>(null)
  const busy = restoring || isDeleting

  const load = useCallback(async () => {
    setLoading(true)
    setError((current) => current?.key === 'load' ? null : current)
    try {
      const list = await apiService.listTrash()
      setEntries(list)
      setRestoreForm((current) =>
        current && list.some((item) => keyOf(item) === current.key) ? current : null,
      )
    } catch (loadError) {
      captureError(loadError, 'trash-list')
      setError({ key: 'load', cause: loadError })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    errorRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [error])

  const startRestoreForm = (entry: TrashEntry, takenName: string) => {
    const { stem, extension } = splitFileName(entry.name)
    setRestoreForm({
      key: keyOf(entry),
      entry,
      stem: nextStem(stem),
      extension,
      takenName,
      failure: null,
      invalid: false,
    })
  }

  const finishRestore = async (entry: TrashEntry) => {
    setRestoring(false)
    setLoading(true)
    if (entry.kind === 'endpoint') await endpointConfig?.refreshEndpoints()
    await onRestored(entry.kind)
  }

  const restore = async (entry: TrashEntry) => {
    setRestoreForm(null)
    setRestoring(true)
    setError(null)
    let restored = false
    try {
      await apiService.restoreTrashItem(entry.kind, entry.id)
      restored = true
      await finishRestore(entry)
    } catch (restoreError) {
      setRestoring(false)
      if (!restored && entry.kind === 'material' && restoreError instanceof ApiError && restoreError.statusCode === 409) {
        startRestoreForm(entry, entry.name)
      } else {
        captureError(restoreError, 'trash-restore')
        setError({ key: 'restore', cause: restoreError, entryKind: entry.kind })
      }
    } finally {
      await load()
    }
  }

  const restoreWithName = async (entry: TrashEntry, name: string) => {
    setRestoring(true)
    setError(null)
    setRestoreForm((current) =>
      current && current.key === keyOf(entry) ? { ...current, failure: null, invalid: false } : current,
    )
    let restored = false
    try {
      await apiService.restoreTrashItem(entry.kind, entry.id, name)
      restored = true
      setRestoreForm(null)
      await finishRestore(entry)
    } catch (restoreError) {
      setRestoring(false)
      if (restored) {
        captureError(restoreError, 'trash-restore')
        setError({ key: 'restore', cause: restoreError })
      } else if (entry.kind === 'material' && restoreError instanceof ApiError && restoreError.statusCode === 409) {
        setRestoreForm((current) =>
          current && current.key === keyOf(entry)
            ? { ...current, takenName: name, failure: null, invalid: true }
            : current,
        )
      } else {
        captureError(restoreError, 'trash-restore')
        setRestoreForm((current) =>
          current && current.key === keyOf(entry) ? { ...current, failure: restoreError, invalid: false } : current,
        )
      }
    } finally {
      await load()
    }
  }

  const submitRestoreForm = () => {
    if (!restoreForm || busy || !restoreForm.stem.trim()) return
    const name = `${restoreForm.stem.trim()}${restoreForm.extension}`
    void restoreWithName(restoreForm.entry, name)
  }

  const cancelRestoreForm = () => {
    if (busy) return
    setRestoreForm(null)
  }

  const confirmDelete = async () => {
    if (!pending) return
    setIsDeleting(true)
    setError(null)
    try {
      if (pending.type === 'all') await apiService.emptyTrash()
      else await apiService.deleteTrashItem(pending.entry.kind, pending.entry.id)
    } catch (deleteError) {
      captureError(deleteError, 'trash-delete')
      setError({ key: 'delete', cause: deleteError })
    } finally {
      setIsDeleting(false)
      setPending(null)
      await load()
    }
  }

  const daysLeftLabel = (days: number) => (days <= 1 ? t('1 day left') : t('N days left', { count: days }))
  const deletedOn = (iso: string) =>
    t('Deleted {{date}}', {
      date: new Date(iso).toLocaleString(i18n.language, {
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }),
    })

  const failureMessage = (failure: TrashFailure): string => {
    // Restoring a merged-points entry undoes the merge, so its refusals explain the undo conflict.
    if (failure.key === 'restore' && failure.entryKind === 'knowledge_merge') {
      const conflict = undoConflictReason(failure.cause)
      if (conflict) return t(UNDO_CONFLICT_MESSAGES[conflict])
      if (failure.cause instanceof ApiError && failure.cause.statusCode === 404) {
        return undoFailureMessage(failure.cause, t)
      }
    }
    return explainFailure(ERROR_TEXT[failure.key], failure.cause, t)
  }

  return createPortal(
    <>
      <ModalFrame
        className="bg-popover"
        title={t('Trash')}
        onClose={onClose}
        busy={busy}
        footer={entries.length > 0 && (
          <Tooltip>
            <button
              type="button"
              className={cn(controlQuietButton, 'text-destructive hover:text-destructive')}
              disabled={busy || loading}
              onClick={() => setPending({ type: 'all' })}
            >
              {t('Empty Trash')}
            </button>
          </Tooltip>
        )}
      >
        {error && (
          <div ref={errorRef} role="alert" className="flex items-center justify-between gap-row text-sm text-destructive">
            <p>{failureMessage(error)}</p>
            {error.key === 'load' && (
              <Tooltip>
                <button type="button" className={controlQuietButton} onClick={() => void load()}>
                  {t('Retry')}
                </button>
              </Tooltip>
            )}
          </div>
        )}

        {entries.length > 0 ? (
          <div className="space-y-row">
            <p className="text-sm text-muted-foreground">
              {t('Trash keeps items for 7 days or deletes the oldest first when storage fills up.')}
            </p>
            <ul className={rowList}>
              {entries.map((entry) => {
                const Icon = KIND_ICON[entry.kind]
                const entryKey = keyOf(entry)
                const form = restoreForm?.key === entryKey ? restoreForm : null
                return (
                  <li key={entryKey} className="py-row">
                    <div className="flex items-center gap-2">
                      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <div className="min-w-0 flex-1">
                        <p {...contentLabel(entry.name)} className="truncate text-sm text-foreground" title={entry.name}>
                          {entry.name}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {t(KIND_LABEL[entry.kind])} · {deletedOn(entry.deleted_at)} · {daysLeftLabel(entry.days_left)}
                        </p>
                      </div>
                      <Tooltip>
                        <button
                          type="button"
                          className={controlQuietButton}
                          disabled={busy || loading || form !== null}
                          onClick={() => void restore(entry)}
                          aria-label={`${t('Restore')}: ${entry.name}`}
                        >
                          <RotateCcw aria-hidden="true" />
                          {t('Restore')}
                        </button>
                      </Tooltip>
                      <Tooltip>
                        <button
                          type="button"
                          className={cn(controlBandButton, 'hover:text-destructive')}
                          disabled={busy || loading}
                          onClick={() => setPending({ type: 'item', entry })}
                          aria-label={`${t('Delete permanently')}: ${entry.name}`}
                        >
                          <Trash2 aria-hidden="true" />
                        </button>
                      </Tooltip>
                    </div>
                    {form && (
                      <RestoreNameForm
                        stem={form.stem}
                        extension={form.extension}
                        takenName={form.takenName}
                        failure={form.failure}
                        invalid={form.invalid}
                        disabled={busy}
                        onStemChange={(stem) =>
                          setRestoreForm((current) =>
                            current && current.key === form.key ? { ...current, stem, invalid: false } : current,
                          )
                        }
                        onSubmit={submitRestoreForm}
                        onCancel={cancelRestoreForm}
                      />
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        ) : loading ? (
          <p className="text-sm text-muted-foreground">{t('Loading...')}</p>
        ) : error?.key !== 'load' && (
          <EmptyState title={t('Trash is empty')} />
        )}
      </ModalFrame>

      <DeleteConfirmDialog
        isOpen={pending !== null}
        noteTitle={pending?.type === 'item' ? pending.entry.name : t('N items', { count: entries.length })}
        isDeleting={isDeleting}
        dialogTitle={pending?.type === 'all' ? 'Empty Trash' : 'Delete permanently'}
        recovery="permanent"
        description="The items and their files are removed for good."
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPending(null)}
      />
    </>,
    document.body,
  )
}
