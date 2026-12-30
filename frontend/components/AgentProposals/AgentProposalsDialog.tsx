import { ContentText } from '@/components/ContentText'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { blockLanguage, contentLanguage } from '@/lib/contentLanguage'
import { runtimeLanguage } from '@/lib/interfaceLanguage'
import { contentLabel } from '@/lib/contentLabel'
import { Button } from '@/components/ui/button'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'
import type { Proposal } from '@/services/api'
import { publishNoteBodyChanged } from './proposalEvents'
import {
  appliedNoteTaskId,
  operationLabelKey,
  operationName,
  PROPOSAL_NOTICE_MESSAGES,
  proposalInputValue,
  proposalTime,
  STATUS_LABELS,
  useProposalDecisions,
  usesPaidModel,
} from './proposalPresentation'

interface AgentProposalsDialogProps {
  proposals: Proposal[]
  onClose: () => void
  onChanged?: () => void
}

function diffLineKind(line: string): 'add' | 'remove' | 'hunk' | 'header' | 'context' {
  if (line.startsWith('@@')) return 'hunk'
  if (line.startsWith('+++ ') || line.startsWith('--- ')) return 'header'
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'remove'
  return 'context'
}

const DIFF_LINE_CLASSES = {
  add: 'bg-accent text-accent-foreground',
  remove: 'bg-destructive/15 text-destructive',
  hunk: 'bg-foreground/[0.06] text-muted-foreground',
  header: 'text-muted-foreground',
  context: '',
} as const

function ProposalDiff({ diff }: { diff: string }) {
  const language = contentLanguage(diff)
  return (
    <pre
      lang={language}
      className="mt-3 max-h-72 overflow-auto rounded-md bg-foreground/[0.04] p-3 font-mono text-xs leading-5 text-foreground ring-1 ring-inset ring-border"
    >
      {diff.split('\n').map((line, index) => {
        const kind = diffLineKind(line)
        return (
          <span
            key={index}
            {...runtimeLanguage(blockLanguage(line, language))}
            data-diff-kind={kind}
            className={cn('block whitespace-pre-wrap break-words', DIFF_LINE_CLASSES[kind])}
          >
            {line || ' '}
          </span>
        )
      })}
    </pre>
  )
}

function ProposalInput({ input }: { input: Record<string, unknown> }) {
  const { t } = useTranslation()
  const entries = Object.entries(input)
  if (entries.length === 0) {
    return <p className="mt-3 text-sm text-muted-foreground">{t('No input fields.')}</p>
  }
  return (
    <div className="mt-3 grid gap-1 rounded-md bg-foreground/[0.04] p-3 text-xs leading-5 ring-1 ring-inset ring-border">
      {entries.map(([key, value]) => {
        const text = proposalInputValue(value)
        return (
          <p key={key} {...contentLabel(text)} className="whitespace-pre-wrap break-words font-mono">
            <span className="text-muted-foreground">{key}:</span> <ContentText text={text} />
          </p>
        )
      })}
    </div>
  )
}

export function ProposalActions({
  item,
  decisions,
  className,
}: {
  item: Proposal
  decisions: ReturnType<typeof useProposalDecisions>
  className?: string
}) {
  const { t } = useTranslation()
  if (item.status !== 'pending' && item.status !== 'applying') return null
  const busy = decisions.busyIds.has(item.id)
  const failure = decisions.failures[item.id]

  return (
    <div className={cn('grid gap-2', className)}>
      {item.status === 'applying' && !failure?.running && (
        <p className="text-sm text-muted-foreground">
          {t('Execution may have been interrupted. Check the content first.')}
        </p>
      )}
      {failure && (
        <p role="alert" className="text-sm text-destructive">
          {failure.running
            ? t('The proposal is still running. Check again later.')
            : explainFailure(
                failure.action === 'apply' ? 'Could not apply the proposal.' : 'Could not reject the proposal.',
                failure.cause,
                t,
              )}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          aria-busy={busy}
          onClick={() => void decisions.decide(item, 'reject')}
        >
          {t('Reject')}
        </Button>
        {item.status === 'pending' && (
          <Button type="button" disabled={busy} aria-busy={busy} onClick={() => void decisions.decide(item, 'apply')}>
            {t('Confirm')}
          </Button>
        )}
      </div>
    </div>
  )
}

export function AgentProposalsDialog({ proposals, onClose, onChanged }: AgentProposalsDialogProps): JSX.Element {
  const { t } = useTranslation()
  const [items, setItems] = useState<Proposal[]>(proposals)
  const decisions = useProposalDecisions((id, updated) => {
    if (!updated || updated.status === 'applied' || updated.status === 'rejected') {
      setItems((current) => current.filter((item) => item.id !== id))
      if (updated?.status === 'applied') {
        const taskId = appliedNoteTaskId(updated)
        if (taskId) publishNoteBodyChanged(taskId)
      }
    } else {
      setItems((current) => current.map((item) => (item.id === id ? updated : item)))
    }
    onChanged?.()
  })
  const { busyRef, busyIds } = decisions

  useEffect(() => {
    setItems((current) => {
      // The parent refreshes pending proposals only, while the dialog also shows outcomes awaiting review.
      const preserved = current.filter(
        (item) => item.status === 'failed' || item.status === 'applying' || busyRef.current.has(item.id),
      )
      const preservedIds = new Set(preserved.map((item) => item.id))
      return [...proposals.filter((item) => !preservedIds.has(item.id)), ...preserved]
    })
  }, [proposals, busyRef])

  return (
    <ModalFrame title={t('Agent proposals')} onClose={onClose} busy={busyIds.size > 0} className="max-w-2xl">
      <p className="text-sm text-muted-foreground">
        {t('External agents proposed these changes. Confirm or reject each one.')}
      </p>
      {items.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">{t('No pending proposals.')}</p>
      ) : (
        <ul className="mt-4 grid gap-3">
          {items.map((item) => {
            const labelKey = operationLabelKey(item)
            return (
              <li key={item.id} className="min-w-0 rounded-lg border border-border p-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span {...contentLabel(item.writer_label)} className="font-medium break-all">
                    {item.writer_label ?? t('Unknown token')}
                  </span>
                  <span className="text-xs text-muted-foreground">{labelKey ? t(labelKey) : operationName(item)}</span>
                  {item.target_title && (
                    <span {...contentLabel(item.target_title)} className="min-w-0 break-words font-medium">
                      {item.target_title}
                    </span>
                  )}
                  <time dateTime={item.created_at} className="text-xs text-muted-foreground">
                    {proposalTime(item.created_at)}
                  </time>
                  {item.status !== 'pending' && (
                    <span className="rounded-sm bg-foreground/[0.06] px-2 py-0.5 text-xs text-muted-foreground">
                      {t(STATUS_LABELS[item.status])}
                    </span>
                  )}
                </div>
                {item.status === 'pending' && usesPaidModel(item) && (
                  <p className="mt-2 text-sm text-muted-foreground">
                    {t('This action calls a model and generates usage.')}
                  </p>
                )}
                {item.notice && (
                  <p className="mt-2 text-sm text-muted-foreground">{t(PROPOSAL_NOTICE_MESSAGES[item.notice])}</p>
                )}
                {item.diff ? <ProposalDiff diff={item.diff} /> : <ProposalInput input={item.input} />}
                {item.error && (
                  <p role="alert" className="mt-2 text-sm text-destructive">
                    {explainError(item.error, t)}
                  </p>
                )}
                <ProposalActions item={item} decisions={decisions} className="mt-3" />
              </li>
            )
          })}
        </ul>
      )}
    </ModalFrame>
  )
}
