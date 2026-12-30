import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiService, type Proposal } from '@/services/api'
import { controlButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { AgentProposalsDialog } from './AgentProposalsDialog'
import { publishProposalChanged, subscribeProposalChanges } from './proposalEvents'
import { PROPOSAL_POLL_INTERVAL_MS } from './proposalPresentation'
import { useAgentNoteWrites } from './useAgentNoteWrites'

export function AgentProposalsBanner(): JSX.Element | null {
  const { t } = useTranslation()
  const [proposals, setProposals] = useState<Proposal[]>([])
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden')
  const [open, setOpen] = useState(false)
  const requestRef = useRef(0)
  const checkWrites = useAgentNoteWrites()

  const refresh = useCallback(async () => {
    if (document.visibilityState === 'hidden') return
    const requestId = ++requestRef.current
    const isCurrent = () => requestId === requestRef.current && document.visibilityState !== 'hidden'
    void checkWrites(isCurrent)
    try {
      const items = await apiService.listProposals('pending')
      if (!isCurrent()) return
      setProposals(items)
    } catch {
      // A failed check leaves the last known banner in place; the next poll or focus retries.
    }
  }, [checkWrites])

  useEffect(() => {
    const onVisibility = () => {
      const nextVisible = document.visibilityState !== 'hidden'
      setVisible(nextVisible)
      void refresh()
    }
    const onFocus = () => {
      void refresh()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', onFocus)
    void refresh()
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', onFocus)
      requestRef.current += 1
    }
  }, [refresh])

  useEffect(() => {
    if (!visible) return
    const timer = window.setInterval(() => {
      void refresh()
    }, PROPOSAL_POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [refresh, visible])

  useEffect(
    () =>
      subscribeProposalChanges(() => {
        void refresh()
      }),
    [refresh],
  )

  return (
    <>
      {proposals.length > 0 && (
        <section
          aria-label={t('Pending agent proposals')}
          className="shrink-0 border-b border-border bg-foreground/[0.04] px-4 py-2.5 text-sm text-foreground"
        >
          <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 gap-y-2">
            <span>
              {t('External agents have {{count}} changes awaiting confirmation', { count: proposals.length })}
            </span>
            <Tooltip>
              <button type="button" onClick={() => setOpen(true)} className={cn(controlButton, 'h-8 px-3')}>
                {t('View')}
              </button>
            </Tooltip>
          </div>
        </section>
      )}
      {open && (
        <AgentProposalsDialog proposals={proposals} onClose={() => setOpen(false)} onChanged={publishProposalChanged} />
      )}
    </>
  )
}
