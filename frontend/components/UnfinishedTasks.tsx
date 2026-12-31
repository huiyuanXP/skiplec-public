import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, Trash2 } from 'lucide-react'
import { controlBandButton, controlQuietButton } from './ui/controls'
import { Tooltip } from './ui/Tooltip'
import { contentLabel } from '@/lib/contentLabel'
import { explainError } from '../lib/providerErrors'
import { cn } from '../lib/utils'
import { enrichmentRetryStep } from '../pages/HtmlNotes/noteEnrichmentFlow'
import type { GeneratingNote, GeneratingStage } from '../types'

interface UnfinishedTasksProps {
  tasks: GeneratingNote[]
  selectedId?: string | null
  onSelect?: (id: string) => void
  onDelete?: (id: string, title: string) => void
}

function getOverallProgress(stages: GeneratingStage[]): number {
  const sum = stages.reduce((acc, s) => {
    if (s.status === 'completed') return acc + 100
    if (s.status === 'processing' || s.status === 'uploading') return acc + s.progress
    return acc
  }, 0)
  return Math.round(sum / stages.length)
}

/** A file waiting for Retry; its card keeps generating until every file is settled. */
function failedUpload(task: GeneratingNote) {
  if (task.status !== 'generating') return undefined
  return task.stages?.flatMap((stage) => stage.fileUploads ?? []).find((file) => file.status === 'error')
}

export function UnfinishedTasks({ tasks, selectedId, onSelect, onDelete }: UnfinishedTasksProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  const highlighted: GeneratingNote[] = []
  const recovered: GeneratingNote[] = []
  for (const task of tasks) {
    if (
      task.recovery === 'history' &&
      task.id !== selectedId &&
      (task.status === 'error' || task.status === 'partial_failure' || task.status === 'pending')
    ) {
      recovered.push(task)
    } else {
      highlighted.push(task)
    }
  }

  function renderTask(task: GeneratingNote) {
    const selected = task.id === selectedId
    const failed = task.status === 'error' || task.status === 'partial_failure'
    const progress = task.stages?.length ? getOverallProgress(task.stages) : undefined

    return (
      <div
        key={task.id}
        className={cn(
          'group relative flex items-start gap-2 rounded-md px-3 py-2 text-sm transition-colors',
          selected
            ? 'bg-foreground/10 text-foreground'
            : 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground',
        )}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-tight">
          <button
            type="button"
            onClick={() => onSelect?.(task.id)}
            aria-current={selected ? 'true' : undefined}
            className="flex flex-col gap-tight rounded-md text-left after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span {...contentLabel(task.title)} className="truncate">
              {task.title}
            </span>
            {task.status === 'pending' && (
              <span className="text-xs">
                {task.enrichment ? t('Recording transcribed. Ready to enrich the note.') : t('Awaiting note')}
              </span>
            )}
            {task.status === 'awaiting_review' && <span className="text-xs">{t('Waiting for your outline review')}</span>}
            {task.status === 'completed' && <span className="text-xs">{t('Completed')}</span>}
            {(failed || failedUpload(task)) && <FailureMessage task={task} />}
          </button>
          {task.status === 'generating' && (
            <span
              role="progressbar"
              aria-label={task.title}
              aria-valuenow={progress}
              className="h-1.5 overflow-hidden rounded-full bg-foreground/10"
            >
              <span
                className={cn(
                  'block h-full rounded-full bg-foreground/50 transition-all duration-500',
                  progress == null && 'w-1/3 animate-pulse',
                )}
                style={progress == null ? undefined : { width: `${progress}%` }}
              />
            </span>
          )}
        </div>
        {onDelete && (
          <Tooltip>
            <button
              type="button"
              onClick={() => onDelete(task.id, task.title)}
              className={cn(
                controlBandButton,
                'relative z-10 size-6 opacity-0 hover:text-destructive group-hover:opacity-100 group-focus-within:opacity-100 data-[dialog-opener]:opacity-100 [@media(hover:none)]:opacity-100',
              )}
              aria-label={`${t('Delete Note')}: ${task.title}`}
            >
              <Trash2 />
            </button>
          </Tooltip>
        )}
      </div>
    )
  }

  return (
    <div className="max-h-[40%] shrink-0 overflow-y-auto">
      {highlighted.map(renderTask)}
      {recovered.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={listId}
            onClick={() => setExpanded(!expanded)}
            className={cn(controlQuietButton, 'w-full justify-start px-3 text-xs')}
          >
            <ChevronDown className={expanded ? '' : '-rotate-90'} aria-hidden="true" />
            {t('Unfinished Tasks')} ({recovered.length})
          </button>
          <div id={listId} hidden={!expanded}>
            {expanded && recovered.map(renderTask)}
          </div>
        </>
      )}
    </div>
  )
}

function FailureMessage({ task }: { task: GeneratingNote }) {
  const { t } = useTranslation()
  const reason =
    task.errorMessage ||
    task.stages?.find((stage) => stage.status === 'error')?.errorMessage ||
    failedUpload(task)?.errorMessage
  const message = reason
    ? explainError(reason, t, enrichmentRetryStep(task))
    : task.failedImages?.length
      ? t('failed_images_title', { count: task.failedImages.length })
      : t('Failed')
  return (
    <span
      className={cn('text-xs text-destructive', task.enrichment ? 'break-words' : 'line-clamp-2 [overflow-wrap:anywhere]')}
      title={task.enrichment ? undefined : message}
    >
      {message}
    </span>
  )
}
