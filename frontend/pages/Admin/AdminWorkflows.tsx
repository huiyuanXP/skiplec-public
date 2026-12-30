import { Fragment, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import { Search } from 'lucide-react'
import { explainError } from '@/lib/providerErrors'
import {
  controlButton,
  controlFieldInner,
  controlFieldShell,
  controlSegmentButton,
  controlSegmentTrack,
  focusRing,
  rowList,
} from '../../components/ui/controls'
import { cn } from '../../lib/utils'
import type { AdminMaterialItem, AdminNoteContent, AdminWorkflowItem } from '../../services/api/adminApi'
import { formatDateTime, formatInteger, formatSpend, taskTypeName } from './adminFormat'
import { AdminMaterials } from './AdminMaterials'
import { AdminNoteViewer } from './AdminNoteViewer'
import { MaterialPreview } from './MaterialPreview'
import { useRevealDetail } from './useRevealDetail'

interface ArtifactProps {
  noteContent: AdminNoteContent | null
  loadingContent: boolean
  materials: AdminMaterialItem[]
  loadingMaterials: boolean
}

function StatusText({ status }: { status: string }) {
  const { t } = useTranslation()
  if (status === 'failed') {
    return (
      <span className="whitespace-nowrap rounded-sm bg-destructive/10 px-1.5 py-0.5 text-xs text-destructive">
        {t('Failed')}
      </span>
    )
  }
  if (status === 'in_progress' || status === 'processing') {
    return <span className="whitespace-nowrap text-foreground">{t('Running')}</span>
  }
  const label = status === 'completed' ? t('Completed') : status === 'cancelled' ? t('Cancelled') : status
  return <span className="whitespace-nowrap text-muted-foreground">{label}</span>
}

function NoteFiles({ files }: { files: string[] }) {
  const { t } = useTranslation()
  if (!files.length) return <>{t('No note file yet')}</>
  return (
    <>
      {files.map((file, index) => (
        <Fragment key={file}>
          {index > 0 && ', '}
          <span {...contentLabel(file)}>{file}</span>
        </Fragment>
      ))}
    </>
  )
}

function WorkflowDetail({
  workflow,
  noteContent,
  loadingContent,
  materials,
  loadingMaterials,
}: ArtifactProps & { workflow: AdminWorkflowItem }) {
  const { t } = useTranslation()
  const [tab, setTab] = useState<'note' | 'materials'>('note')
  const [preview, setPreview] = useState<AdminMaterialItem | null>(null)
  const failures = workflow.status === 'failed' ? workflow.tasks.filter((task) => task.error_message) : []

  return (
    <div className="flex flex-col gap-row">
      <div className="flex flex-col gap-tight [overflow-wrap:anywhere]">
        <h2 {...contentLabel(workflow.title)} className="font-serif text-xl font-medium">
          {workflow.title}
        </h2>
        <p className="text-sm text-muted-foreground">
          <span {...contentLabel(workflow.username)}>{workflow.username}</span> · {workflow.short_id} ·{' '}
          {t('Updated {{time}}', { time: formatDateTime(workflow.updated_at) })}
        </p>
        <p className="text-sm tabular-nums text-muted-foreground">
          <StatusText status={workflow.status} /> ·{' '}
          {t('Tokens {{tokens}}', {
            tokens: workflow.total_tokens === null ? '—' : formatInteger(workflow.total_tokens),
          })}{' '}
          ·{' '}
          {t('Spend {{spend}}', { spend: formatSpend(workflow.total_token_spend) })} ·{' '}
          {t('Subtasks {{count}}', { count: workflow.tasks.length })} · <NoteFiles files={workflow.note_files} />
        </p>
      </div>

      {failures.length > 0 && (
        <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {failures.map((task) => (
            <p key={task.task_id}>
              {taskTypeName(task.task_type, t)} · {explainError(task.error_message, t)}
            </p>
          ))}
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b border-border text-left text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="py-2 pr-2 font-medium">
                {t('Task')}
              </th>
              <th scope="col" className="p-2 font-medium">
                {t('Status')}
              </th>
              <th scope="col" className="p-2 font-medium">
                {t('Model')}
              </th>
              <th scope="col" className="p-2 text-right font-medium">
                {t('Tokens')}
              </th>
              <th scope="col" className="py-2 pl-2 text-right font-medium">
                {t('Spend')}
              </th>
            </tr>
          </thead>
          <tbody className={rowList}>
            {workflow.tasks.map((task) => (
              <tr key={task.task_id} className="align-top">
                <td className="py-2 pr-2 [overflow-wrap:anywhere]">
                  <p className="text-foreground">{taskTypeName(task.task_type, t)}</p>
                  <p
                    {...contentLabel(task.original_filename || task.display_name || task.task_id)}
                    className="text-xs text-muted-foreground"
                  >
                    {task.original_filename || task.display_name || task.task_id}
                  </p>
                </td>
                <td className="p-2">
                  <StatusText status={task.status} />
                </td>
                <td {...contentLabel(task.token_usage.model || task.model)} className="p-2 text-muted-foreground">
                  {task.token_usage.model || task.model || '—'}
                </td>
                <td className="p-2 text-right tabular-nums text-muted-foreground">
                  {task.token_usage.matched && task.token_usage.total_tokens !== null
                    ? formatInteger(task.token_usage.total_tokens)
                    : '—'}
                </td>
                <td className="py-2 pl-2 text-right tabular-nums text-muted-foreground">
                  {task.token_usage.matched ? formatSpend(task.token_usage.cost) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className={cn(controlSegmentTrack, 'w-fit')}>
        <button
          type="button"
          aria-pressed={tab === 'note'}
          onClick={() => setTab('note')}
          className={controlSegmentButton}
        >
          {t('Generated note')}
        </button>
        <button
          type="button"
          aria-pressed={tab === 'materials'}
          onClick={() => setTab('materials')}
          className={controlSegmentButton}
        >
          {t('Materials')}
        </button>
      </div>

      <div className="min-h-[360px] shrink-0 overflow-hidden rounded-lg bg-card ring-1 ring-border">
        {tab === 'note' ? (
          <AdminNoteViewer
            username={workflow.username}
            taskId={workflow.short_id}
            content={noteContent}
            loading={loadingContent}
          />
        ) : (
          <div className="grid min-h-[360px] md:grid-cols-[240px_1fr]">
            <div className="min-w-0 border-b border-border md:border-b-0 md:border-r">
              <AdminMaterials
                materials={materials}
                loading={loadingMaterials}
                selectedMaterial={preview}
                onSelectMaterial={setPreview}
              />
            </div>
            <div className="min-h-[360px] min-w-0">
              {preview ? (
                <MaterialPreview material={preview} onClose={() => setPreview(null)} />
              ) : (
                <p className="flex h-full items-center justify-center text-sm text-muted-foreground">
                  {t('Select a material to preview')}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export function AdminWorkflows({
  workflows,
  query,
  onQueryChange,
  onClearFilters,
  selectedWorkflow,
  onSelectWorkflow,
  ...artifacts
}: ArtifactProps & {
  workflows: AdminWorkflowItem[]
  query: string
  onQueryChange: (query: string) => void
  onClearFilters: () => void
  selectedWorkflow: AdminWorkflowItem | null
  onSelectWorkflow: (workflow: AdminWorkflowItem) => void
}) {
  const { t } = useTranslation()
  const detail = useRevealDetail<HTMLDivElement>()
  const searchLabel = t('Search by user, short ID, title, or note file')

  return (
    <section className="grid items-start gap-block xl:grid-cols-[5fr_7fr]">
      <div className="flex min-w-0 flex-col gap-row">
        <div className={cn(controlFieldShell, 'h-8 max-w-md px-3')}>
          <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            {...contentLabel(query)}
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder={searchLabel}
            aria-label={searchLabel}
            className={controlFieldInner}
          />
        </div>

        {workflows.length === 0 ? (
          <div className="flex flex-wrap items-center gap-row py-block text-sm text-muted-foreground">
            <p>{t('No tasks match the current filters.')}</p>
            <button type="button" onClick={onClearFilters} className={controlButton}>
              {t('Clear filters')}
            </button>
          </div>
        ) : (
          <table className="w-full text-sm max-md:block">
            <thead className="border-b border-border text-left text-xs text-muted-foreground max-md:hidden">
              <tr>
                <th scope="col" className="p-2 font-medium">
                  {t('Task')}
                </th>
                <th scope="col" className="p-2 font-medium">
                  {t('Status')}
                </th>
                <th scope="col" className="p-2 text-right font-medium">
                  {t('Tokens')}
                </th>
                <th scope="col" className="p-2 text-right font-medium">
                  {t('Spend')}
                </th>
                <th scope="col" className="p-2 text-right font-medium">
                  {t('Updated')}
                </th>
              </tr>
            </thead>
            <tbody className={cn(rowList, 'max-md:block')}>
              {workflows.map((workflow) => {
                const selected = selectedWorkflow?.short_id === workflow.short_id
                const reason =
                  workflow.status === 'failed' && workflow.tasks.find((task) => task.error_message)?.error_message
                return (
                  // Clicks and Enter on the title button bubble to this row handler.
                  <tr
                    key={workflow.short_id}
                    onClick={() => {
                      onSelectWorkflow(workflow)
                      detail.reveal()
                    }}
                    className={cn(
                      'cursor-pointer align-top transition-colors hover:bg-foreground/[0.04] max-md:flex max-md:flex-wrap max-md:items-baseline max-md:gap-x-row max-md:py-2 md:[&>td]:p-2',
                      selected && 'bg-foreground/[0.06]',
                    )}
                  >
                    <td className="min-w-0 [overflow-wrap:anywhere] max-md:w-full">
                      <button
                        type="button"
                        {...contentLabel(workflow.title)}
                        aria-current={selected ? 'true' : undefined}
                        className={cn('rounded-sm text-left font-sans font-medium text-foreground', focusRing)}
                      >
                        {workflow.title}
                      </button>
                      {reason && <p className="text-xs text-destructive">{explainError(reason, t)}</p>}
                      <p className="text-xs text-muted-foreground">
                        <span {...contentLabel(workflow.username)}>{workflow.username}</span> · {workflow.short_id} ·{' '}
                        <NoteFiles files={workflow.note_files} />
                      </p>
                    </td>
                    <td>
                      <StatusText status={workflow.status} />
                    </td>
                    <td className="text-right tabular-nums text-muted-foreground">
                      <span className="md:hidden">{t('Tokens')} </span>
                      {workflow.total_tokens === null ? '—' : formatInteger(workflow.total_tokens)}
                    </td>
                    <td className="text-right tabular-nums text-muted-foreground">
                      <span className="md:hidden">{t('Spend')} </span>
                      {formatSpend(workflow.total_token_spend)}
                    </td>
                    <td className="text-right text-xs tabular-nums text-muted-foreground">
                      {formatDateTime(workflow.updated_at)}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>

      <div
        ref={detail.ref}
        className="min-w-0 xl:sticky xl:top-block xl:max-h-[calc(100vh-88px)] xl:overflow-y-auto xl:p-px"
      >
        {selectedWorkflow ? (
          // Keyed so the tab and preview start over for each task.
          <WorkflowDetail key={selectedWorkflow.short_id} workflow={selectedWorkflow} {...artifacts} />
        ) : (
          <p className="py-block text-sm text-muted-foreground">{t('Select a task to see its details.')}</p>
        )}
      </div>
    </section>
  )
}
