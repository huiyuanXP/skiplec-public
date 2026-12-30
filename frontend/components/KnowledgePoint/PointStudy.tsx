import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import type { SlotRender, TermActionOwner } from '@/platform/slots'
import type { KnowledgePointDetail, PointExplanation } from '@/services/api/knowledgeApi'
import { QuizMarkdown } from '../QuickCheck/QuizMarkdown'
import { controlQuietButton } from '../ui/controls'
import { Tooltip } from '../ui/Tooltip'

interface PointStudyProps {
  detail: KnowledgePointDetail
  explanation: PointExplanation | null
  explaining: boolean
  error: string | null
  onExplain: (replaces: string | null) => void
  onRestore: () => Promise<void>
  renderSlot?: SlotRender
  host: Omit<TermActionOwner, 't' | 'pointId' | 'term' | 'explain'>
  defaultOpen?: boolean
}

export function PointStudy(props: PointStudyProps) {
  return <StudyActions key={props.detail.id} {...props} />
}

function StudyActions({
  detail, explanation, explaining, error, onExplain, onRestore, renderSlot, host, defaultOpen = false,
}: PointStudyProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(defaultOpen || explaining)
  const [restoring, setRestoring] = useState(false)
  const open = !!explanation && expanded
  const status = explaining ? 'running' : detail.explanation_unavailable ? 'unavailable' : explanation ? 'ready' : 'absent'
  const usage = <p className="text-xs text-muted-foreground">{t('This action calls a model and generates usage.')}</p>

  function activate() {
    if (status === 'ready') setExpanded(!expanded)
    else if (!explaining && !restoring) {
      setExpanded(true)
      onExplain(null)
    }
  }

  async function restore() {
    setRestoring(true)
    try {
      await onRestore()
    } finally {
      setRestoring(false)
    }
  }

  const owner: TermActionOwner = {
    ...host, t, pointId: detail.id, term: detail.term,
    explain: { status, open, activate },
  }

  return (
    <div className="min-w-0 space-y-row [overflow-wrap:anywhere]">
      <div className="space-y-tight">
        <div className="flex flex-wrap gap-2">{renderSlot?.('term.action', owner)}</div>
        {status === 'absent' && usage}
        {status === 'unavailable' && (
          <p className="text-xs text-muted-foreground">{t('The saved explanation could not be loaded.')}</p>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{explainError(error, t)}</p>}
      </div>
      {open && explanation && (
        <div className="space-y-row">
          {explanation.stale && (
            <p className="text-xs text-muted-foreground">{t('The definition changed after this was written.')}</p>
          )}
          <QuizMarkdown content={explanation.text} taskId={host.taskId ?? ''} />
          <div className="space-y-tight">
            <div className="-ml-2 flex flex-wrap gap-tight">
              <Tooltip>
                <button
                  type="button"
                  className={controlQuietButton}
                  disabled={explaining || restoring}
                  onClick={() => onExplain(explanation.id)}
                >
                  {t('Regenerate')}
                </button>
              </Tooltip>
              {explanation.has_previous && (
                <Tooltip>
                  <button
                    type="button"
                    className={controlQuietButton}
                    disabled={explaining || restoring}
                    onClick={() => void restore()}
                  >
                    {t('Use previous version')}
                  </button>
                </Tooltip>
              )}
            </div>
            {usage}
          </div>
        </div>
      )}
    </div>
  )
}
