import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import type { SlotRender, TermActionOwner } from '@/platform/slots'
import type { KnowledgePointDetail } from '@/services/api/knowledgeApi'
import { QuizMarkdown } from '../QuickCheck/QuizMarkdown'
import { controlQuietButton } from '../ui/controls'
import { Tooltip } from '../ui/Tooltip'
import type { usePointDetail } from './usePointDetail'

export type PointDetailState = ReturnType<typeof usePointDetail>
export type LoadedPointDetail = PointDetailState & { detail: KnowledgePointDetail }
export type PointStudyStatus = TermActionOwner['explain']['status']

interface PointStudyProps {
  point: LoadedPointDetail
  renderSlot?: SlotRender
  host: Omit<TermActionOwner, 't' | 'pointId' | 'term' | 'explain'>
  defaultOpen?: boolean
}

export function usePointStudy({ point, renderSlot, host, defaultOpen = false }: PointStudyProps) {
  const { t } = useTranslation()
  const { detail, explanation, explaining, explain, explainStatus } = point
  const [choice, setChoice] = useState<boolean | null>(null)
  if (explaining && choice === null) setChoice(true)
  const open = !!explanation && (choice ?? defaultOpen)
  const status: PointStudyStatus = explaining
    ? 'running'
    : detail.explanation_unavailable
      ? 'unavailable'
      : explanation
        ? 'ready'
        : explainStatus === 'failed'
          ? 'failed'
          : 'absent'

  function activate() {
    if (status === 'ready') setChoice(!open)
    else if (status === 'absent' || status === 'failed' || status === 'unavailable') {
      setChoice(true)
      explain(null)
    }
  }

  const owner: TermActionOwner = {
    ...host, t, pointId: detail.id, term: detail.term,
    explain: { status, open, activate },
  }
  return { point, renderSlot, owner, status, open }
}

interface StudyProps {
  study: ReturnType<typeof usePointStudy>
}

export function StudyActions({ study }: StudyProps) {
  const { t } = useTranslation()
  return (
    <div className="space-y-tight">
      <div className="flex flex-wrap gap-2">{study.renderSlot?.('term.action', study.owner)}</div>
      {study.status === 'absent' && (
        <p className="text-xs text-muted-foreground">{t('This action calls a model and generates usage.')}</p>
      )}
    </div>
  )
}

export function StudyExplanation({ study }: StudyProps) {
  const { t } = useTranslation()
  const { point, status, open, owner } = study
  const { explanation, explaining, error, explain, restoreExplanation } = point
  const [restoring, setRestoring] = useState(false)
  const usage = <p className="text-xs text-muted-foreground">{t('This action calls a model and generates usage.')}</p>

  async function restore() {
    setRestoring(true)
    try {
      await restoreExplanation()
    } finally {
      setRestoring(false)
    }
  }

  return (
    <div className="space-y-tight">
      {status === 'running' && (
        <p role="status" className="text-xs text-muted-foreground">{t('Writing a detailed explanation…')}</p>
      )}
      {status === 'unavailable' && (
        <p className="text-xs text-muted-foreground">{t('The saved explanation could not be loaded.')}</p>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{explainError(error, t)}</p>}
      {open && explanation && (
        <div className="space-y-row">
          {explanation.stale && (
            <p className="text-xs text-muted-foreground">{t('The definition changed after this was written.')}</p>
          )}
          <QuizMarkdown content={explanation.text} taskId={owner.taskId ?? ''} />
          <div className="space-y-tight">
            <div className="-ml-2 flex flex-wrap gap-tight">
              <Tooltip>
                <button
                  type="button"
                  className={controlQuietButton}
                  disabled={explaining || restoring}
                  onClick={() => explain(explanation.id)}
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

export function PointStudy(props: PointStudyProps) {
  return <PointStudyBody key={props.point.detail.id} {...props} />
}

function PointStudyBody(props: PointStudyProps) {
  const study = usePointStudy(props)
  return (
    <div className="min-w-0 space-y-row [overflow-wrap:anywhere]">
      <StudyActions study={study} />
      <StudyExplanation study={study} />
    </div>
  )
}
