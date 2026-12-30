import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { apiService, type Proposal } from '@/services/api'
import { controlButton, rowList } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { cn } from '@/lib/utils'
import { Tooltip } from '@/components/ui/Tooltip'
import { AgentProposalsDialog, ProposalActions } from './AgentProposalsDialog'
import { publishProposalChanged, subscribeProposalChanges } from './proposalEvents'
import {
  operationLabelKey,
  operationName,
  ProposalFailuresContext,
  proposalTime,
  STATUS_LABELS,
  useProposalDecisions,
} from './proposalPresentation'
import { contentLabel } from '@/lib/contentLabel'

export function AgentProposalsSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { t } = useTranslation()
  const [rows, setRows] = useState<Proposal[]>()
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<{ cause: unknown } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [dialogOpen, setDialogOpen] = useState(false)
  const decisions = useProposalDecisions((id, updated) => {
    if (updated) setRows((current) => current?.map((item) => (item.id === id ? updated : item)))
    publishProposalChanged()
  })

  useEffect(() => {
    if (!active) return
    let current = true
    setLoading(true)
    apiService
      .listProposals()
      .then(
        (items) => {
          if (!current) return
          setRows(items)
          setFailure(null)
        },
        (cause) => {
          if (!current) return
          setFailure({ cause })
        },
      )
      .finally(() => {
        if (current) setLoading(false)
      })
    return () => {
      current = false
    }
  }, [active, attempt])

  useEffect(() => {
    if (!active) return
    return subscribeProposalChanges(() => setAttempt((value) => value + 1))
  }, [active])

  useEffect(() => {
    if (!active) setDialogOpen(false)
  }, [active])

  if (!active) return null

  const pending = (rows ?? []).filter((item) => item.status === 'pending')
  const hasFailure = failure || rows?.some((item) =>
    item.status === 'failed' ||
    item.error ||
    (item.status === 'pending' || item.status === 'applying') && decisions.failures[item.id],
  )

  return (
    <PageSection
      title={t('Agent proposals')}
      note={t('Review the changes external agents want to make.')}
    >
      {hasFailure && <SectionNotice kind="failed" />}
      {failure && (
        <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
          <span>{explainFailure('Could not load proposals.', failure.cause, t)}</span>
          <Tooltip>
            <button
              type="button"
              className={controlButton}
              onClick={() => {
                setFailure(null)
                setAttempt((value) => value + 1)
              }}
            >
              {t('Retry')}
            </button>
          </Tooltip>
        </div>
      )}
      {!rows && !failure && <p className="text-sm text-muted-foreground">{t('Loading…')}</p>}
      {rows?.length === 0 && !failure && <p className="text-sm text-muted-foreground">{t('No proposals yet.')}</p>}
      {rows && rows.length > 0 && (
        <ul className={cn(rowList, 'min-w-0')}>
          {rows.map((item) => {
            const labelKey = operationLabelKey(item)
            // Settled proposals need nothing from the user, so their status reads as plain text.
            const settled = item.status === 'applied' || item.status === 'rejected'
            return (
              <li key={item.id} className="flex flex-wrap items-center justify-between gap-row py-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="break-all text-sm font-medium">{item.writer_label ?? t('Unknown token')}</h3>
                    {!settled && (
                      <span
                        className={cn(
                          'rounded-sm px-1.5 py-0.5 text-xs',
                          item.status === 'failed' ? 'bg-destructive/10 text-destructive' : 'bg-foreground/[0.06]',
                        )}
                      >
                        {t(STATUS_LABELS[item.status])}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 break-words text-sm text-muted-foreground">
                    {labelKey ? t(labelKey) : operationName(item)}
                    {item.target_title && (
                      <span {...contentLabel(item.target_title)} className="font-medium text-foreground">
                        {' '}
                        · {item.target_title}
                      </span>
                    )}
                    {' · '}
                    {proposalTime(item.created_at)}
                    {settled && (
                      <>
                        {' · '}
                        <span>{t(STATUS_LABELS[item.status])}</span>
                      </>
                    )}
                  </p>
                  {item.error && (
                    <p role="alert" className="mt-1 text-sm text-destructive">
                      {explainError(item.error, t)}
                    </p>
                  )}
                </div>
                {item.status === 'applying' && <ProposalActions item={item} decisions={decisions} />}
                {item.status === 'pending' && (
                  <Tooltip>
                    <button type="button" className={controlButton} onClick={() => setDialogOpen(true)}>
                      {t('View')}
                    </button>
                  </Tooltip>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {loading && rows && rows.length > 0 && <p className="sr-only">{t('Loading…')}</p>}
      {dialogOpen && (
        <ProposalFailuresContext.Provider value={decisions}>
          <AgentProposalsDialog
            proposals={pending}
            onClose={() => setDialogOpen(false)}
            onChanged={publishProposalChanged}
          />
        </ProposalFailuresContext.Provider>
      )}
    </PageSection>
  )
}
