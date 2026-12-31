import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { SLIDES_ACCEPT, SLIDES_NEED_PDF, slidesNeedPdf } from '@/lib/noteFiles'
import { Captions, Presentation, Trash2, Upload, Video } from 'lucide-react'
import { apiService, type SourceMaterial, type SourceMaterialRole, type SourceMaterialsLibrary } from '../services/api'
import { describeApiError } from '../lib/describeApiError'
import { useTrashUndo } from '../hooks/useTrashUndo'
import { DeleteConfirmDialog } from '../components/DeleteConfirmDialog'
import { TrashDialog } from '../components/TrashDialog'
import { useTaskNotifications } from '../components/NotificationSystem'
import { cn } from '@/lib/utils'
import {
  controlBandButton,
  controlButton,
  controlPrimaryButton,
  controlQuietButton,
  pageFrame,
  pageTitle,
  rowList,
} from '@/components/ui/controls'
import { EmptyState } from '@/components/ui/EmptyState'
import { Tooltip } from '@/components/ui/Tooltip'
import { contentLabel } from '@/lib/contentLabel'

const ROLE_ICON = { slides: Presentation, media: Video, subtitle: Captions } as const
const ROLE_LABEL: Record<SourceMaterialRole, string> = {
  slides: 'Slides',
  media: 'Audio or video recording',
  subtitle: 'Subtitle',
}
const ROLE_ACCEPT: Record<SourceMaterialRole, string> = {
  slides: SLIDES_ACCEPT,
  media: 'audio/*,video/*,.ts',
  subtitle: '.srt,.vtt,.txt',
}

function rowKey(taskId: string, materialId: string): string {
  return `${taskId}:${materialId}`
}

type PendingDelete = { taskId: string; material: SourceMaterial }

export function ResourceManagement(): JSX.Element {
  const { t } = useTranslation()
  const { notifySuccess } = useTaskNotifications()
  const [library, setLibrary] = useState<SourceMaterialsLibrary | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<{ key: string; percent: number } | null>(null)
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [trashOpen, setTrashOpen] = useState(false)
  const loadRequestRef = useRef(0)
  const mountedRef = useRef(true)

  const load = useCallback(async () => {
    const requestId = ++loadRequestRef.current
    setLoading(true)
    setLoadError(null)
    try {
      const data = await apiService.listSourceMaterials()
      if (requestId === loadRequestRef.current) setLibrary(data)
    } catch (error) {
      if (requestId === loadRequestRef.current) setLoadError(describeApiError(error, 'materials-load'))
    } finally {
      if (requestId === loadRequestRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void load()
    return () => {
      mountedRef.current = false
      loadRequestRef.current += 1
    }
  }, [load])

  const notifyMovedToTrash = useTrashUndo(load)

  const clearRowError = (key: string) => {
    setRowErrors((prev) => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const handleReplace = async (taskId: string, material: SourceMaterial, key: string, file: File) => {
    clearRowError(key)
    if (material.role === 'slides' && slidesNeedPdf(file.name)) {
      setRowErrors((prev) => ({ ...prev, [key]: SLIDES_NEED_PDF }))
      return
    }
    const loadId = loadRequestRef.current
    setBusy({ key, percent: 0 })
    try {
      const result = await apiService.replaceSourceMaterial(taskId, material.id, file, (percent) => {
        setBusy((prev) => (prev?.key === key ? { ...prev, percent: Math.round(percent) } : prev))
      })
      if (!mountedRef.current) return
      if (loadRequestRef.current === loadId) {
        setLibrary((prev) =>
          prev
            ? {
                courses: prev.courses.map((course) => ({
                  ...course,
                  notes: course.notes.map((note) =>
                    note.task_id === taskId ? { ...note, materials: result.materials } : note,
                  ),
                })),
              }
            : prev,
        )
      } else {
        void load()
      }
      notifySuccess(t('Success'), t('Source material replaced. The note will ask whether to regenerate.'))
    } catch (error) {
      if (mountedRef.current) setRowErrors((prev) => ({ ...prev, [key]: describeApiError(error, 'material-replace') }))
    } finally {
      if (mountedRef.current) setBusy((prev) => (prev?.key === key ? null : prev))
    }
  }

  const confirmDelete = async () => {
    if (!pendingDelete) return
    const target = pendingDelete
    const key = rowKey(target.taskId, target.material.id)
    clearRowError(key)
    setIsDeleting(true)
    try {
      const result = await apiService.deleteSourceMaterial(target.taskId, target.material.id)
      notifyMovedToTrash(
        'material',
        result.trash_id,
        t('Source material moved to Trash. You can restore it for 7 days.'),
      )
      await load()
    } catch (error) {
      setRowErrors((prev) => ({ ...prev, [key]: describeApiError(error, 'material-delete') }))
    } finally {
      setIsDeleting(false)
      setPendingDelete(null)
    }
  }

  const initialLoad = loading && library === null
  const actionsDisabled = busy !== null || isDeleting || loading || loadError !== null

  return (
    <div className={pageFrame}>
      <header className="flex items-center justify-between gap-row">
        <h1 className={cn(pageTitle, 'max-sm:text-xl')}>{t('Resource Management')}</h1>
        {!initialLoad && (
          <Tooltip>
            <button
              type="button"
              className={controlButton}
              disabled={actionsDisabled}
              onClick={() => setTrashOpen(true)}
            >
              <Trash2 aria-hidden="true" />
              {t('Trash')}
            </button>
          </Tooltip>
        )}
      </header>

      {initialLoad && <p className="text-sm text-muted-foreground">{t('Loading materials...')}</p>}

      {loadError && (
        <div role="alert" className="flex items-center justify-between gap-row text-sm text-destructive">
          <span className="[overflow-wrap:anywhere]">{explainError(loadError, t)}</span>
          <Tooltip>
            <button type="button" className={controlQuietButton} onClick={() => void load()}>
              {t('Retry')}
            </button>
          </Tooltip>
        </div>
      )}

      {library?.courses.length === 0 && !loadError && (
        <EmptyState
          title={t('No source materials yet')}
          action={
            <Tooltip>
              <Link className={controlPrimaryButton} to="/html-notes?newNote=">
                {t('New note')}
              </Link>
            </Tooltip>
          }
        >
          {t('Create a note from slides or a recording to see the original files here.')}
        </EmptyState>
      )}

      {library && library.courses.length > 0 && (
        <div className="flex flex-col gap-section">
          {library.courses.map((course) => (
            <section key={course.id ?? 'uncategorized'} aria-label={course.name ?? t('Uncategorized')}>
              <h2
                {...contentLabel(course.name)}
                className="border-b border-border pb-row font-serif text-lg font-medium [overflow-wrap:anywhere]"
              >
                {course.name ?? t('Uncategorized')}
              </h2>
              <ul className={rowList}>
                {course.notes.map((note) => (
                  <li
                    key={note.task_id}
                    className="grid items-start gap-x-block gap-y-tight py-row text-sm md:grid-cols-[2fr_3fr]"
                  >
                    <Tooltip>
                      <Link
                        {...contentLabel(note.title)}
                        to={`/html-notes?note=${encodeURIComponent(note.task_id)}`}
                        className="min-w-0 justify-self-start font-medium hover:underline [overflow-wrap:anywhere] md:leading-8"
                      >
                        {note.title}
                      </Link>
                    </Tooltip>
                    <ul className="flex min-w-0 flex-col gap-tight pl-row md:pl-0">
                      {note.materials.map((material) => {
                        const key = rowKey(note.task_id, material.id)
                        return (
                          <MaterialRow
                            key={material.id}
                            material={material}
                            disabled={actionsDisabled}
                            percent={busy?.key === key ? busy.percent : undefined}
                            error={rowErrors[key]}
                            onReplace={(file) => void handleReplace(note.task_id, material, key, file)}
                            onDelete={() => setPendingDelete({ taskId: note.task_id, material })}
                          />
                        )
                      })}
                    </ul>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      <DeleteConfirmDialog
        isOpen={pendingDelete !== null}
        noteTitle={pendingDelete?.material.name ?? ''}
        isDeleting={isDeleting}
        dialogTitle="Delete source material"
        recovery="trash"
        description="The note will ask whether to regenerate."
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />

      {trashOpen && <TrashDialog onClose={() => setTrashOpen(false)} onRestored={() => load()} />}
    </div>
  )
}

interface MaterialRowProps {
  material: SourceMaterial
  disabled: boolean
  percent?: number
  error?: string
  onReplace: (file: File) => void
  onDelete: () => void
}

const materialAction = cn(controlBandButton, 'text-muted-foreground focus-visible:text-foreground')

function MaterialRow({ material, disabled, percent, error, onReplace, onDelete }: MaterialRowProps) {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  const Icon = ROLE_ICON[material.role]
  const replacing = percent !== undefined

  return (
    <li>
      <div className="flex items-center gap-2">
        <Tooltip>
          <Icon
            role="img"
            aria-label={t(ROLE_LABEL[material.role])}
            className="size-4 shrink-0 text-muted-foreground"
          />
        </Tooltip>
        <span
          {...contentLabel(material.name)}
          className="min-w-0 flex-1 truncate text-foreground"
          title={material.name}
        >
          {material.name}
        </span>
        <input
          ref={input}
          type="file"
          accept={ROLE_ACCEPT[material.role]}
          className="sr-only"
          tabIndex={-1}
          aria-label={`${t('Choose replacement file')}: ${material.name}`}
          disabled={disabled}
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) onReplace(file)
          }}
        />
        <Tooltip hint={t('Replacing this file leaves the note body unchanged.')}>
          <button
            type="button"
            className={cn(
              materialAction,
              replacing && 'w-auto whitespace-nowrap text-xs tabular-nums disabled:opacity-100',
            )}
            disabled={disabled}
            aria-label={`${t('Replace')}: ${material.name}`}
            aria-busy={replacing}
            onClick={() => input.current?.click()}
          >
            {replacing ? `${t('Replacing')} ${percent}%` : <Upload aria-hidden="true" />}
          </button>
        </Tooltip>
        <Tooltip>
          <button
            type="button"
            className={materialAction}
            disabled={disabled}
            aria-label={`${t('Delete')}: ${material.name}`}
            onClick={onDelete}
          >
            <Trash2 aria-hidden="true" />
          </button>
        </Tooltip>
      </div>
      {error && (
        <p role="alert" className="mt-tight pl-block text-xs text-destructive [overflow-wrap:anywhere]">
          {explainError(error, t)}
        </p>
      )}
    </li>
  )
}
