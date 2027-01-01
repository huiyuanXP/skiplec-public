import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import type { KnowledgeAnswer, KnowledgeErrorCause, KnowledgePointDetail } from '@/services/api/knowledgeApi'
import { ContentText } from '../ContentText'
import { controlQuietButton, focusRing } from '../ui/controls'
import { Tooltip } from '../ui/Tooltip'
import { MistakesDialog } from './MistakesDialog'

export const ERROR_CAUSE_LABELS: Record<KnowledgeErrorCause, string> = {
  structural_gap: 'Structural gap',
  misunderstanding: 'Misunderstanding',
  application_error: 'Application error',
  metacognitive_error: 'Metacognitive error',
}

export function Mistake({ answer }: { answer: KnowledgeAnswer }) {
  const { t } = useTranslation()
  return (
    <div className="space-y-tight">
      <p {...contentLabel(answer.stem)}>
        <ContentText text={answer.stem} />
      </p>
      <p className="text-muted-foreground">
        {t('Your answer')}:{' '}
        <span {...contentLabel(answer.user_answer)}>
          <ContentText text={answer.user_answer} />
        </span>
      </p>
      <p className="text-muted-foreground">
        {t('Correct answer')}:{' '}
        <span {...contentLabel(answer.expected_answer)}>
          <ContentText text={answer.expected_answer} />
        </span>
      </p>
      {answer.error_cause && (
        <p className="text-muted-foreground">{t(ERROR_CAUSE_LABELS[answer.error_cause])}</p>
      )}
    </div>
  )
}

/** The most recent wrong answer that counts toward mastery. */
export function LastMistake({ detail }: { detail: Pick<KnowledgePointDetail, 'answers'> }) {
  const { t } = useTranslation()
  const answer = detail.answers.filter((item) => !item.correct && item.counts_toward_mastery).at(-1)
  if (!answer) return null
  const title = t('Last mistake')
  return (
    <section aria-label={title} className="space-y-tight rounded-md bg-foreground/[0.04] p-2.5 text-xs">
      <p className="font-medium">{title}</p>
      <Mistake answer={answer} />
    </section>
  )
}

export function ReviewDue({
  detail, onReview, disabled = false,
}: {
  detail: Pick<KnowledgePointDetail, 'mastery_level' | 'needs_attention'>
  onReview: () => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  if (detail.mastery_level !== 'mastered' || !detail.needs_attention) return null
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-medium">{t('Time to review')}</span>
      <Tooltip>
        <button type="button" className={controlQuietButton} disabled={disabled} onClick={onReview}>
          {t('Review now')}
        </button>
      </Tooltip>
    </div>
  )
}

interface PointEvidenceProps {
  detail: KnowledgePointDetail
  /** Called after a mistake was voided or counted again in the All mistakes dialog. */
  onChanged?: () => void
}

export function PointEvidence({ detail, onChanged }: PointEvidenceProps) {
  const { t } = useTranslation()
  const [allMistakesOpen, setAllMistakesOpen] = useState(false)
  const mistakes = detail.answers.filter((answer) => !answer.correct && answer.counts_toward_mastery).slice(-3)
  // Voided mistakes stay in the list, so the dialog also opens when only those remain.
  const hasMistakes = detail.answers_truncated || detail.answers.some((answer) => !answer.correct)
  return (
    <details className="space-y-row text-xs [overflow-wrap:anywhere]">
      <summary className={`cursor-pointer text-muted-foreground ${focusRing}`}>
        <span className="float-right ml-2">{detail.mastery}%</span>
        {t('Mastery and mistakes')}
      </summary>
      <div
        role="progressbar"
        aria-label={t('Mastery')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={detail.mastery}
        className="h-1.5 overflow-hidden rounded-full bg-foreground/10"
      >
        <div className="h-full rounded-full bg-foreground/60" style={{ width: `${detail.mastery}%` }} />
      </div>
      {hasMistakes && (
        <div className="space-y-tight">
          {mistakes.length > 0 && (
            <>
              <p className="text-muted-foreground">{t('Recent mistakes')}</p>
              <ul className="space-y-row">
                {mistakes.map((answer) => (
                  <li key={answer.id}>
                    <Mistake answer={answer} />
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="-ml-2">
            <button type="button" className={controlQuietButton} onClick={() => setAllMistakesOpen(true)}>
              {t('All mistakes')}
            </button>
          </div>
        </div>
      )}
      {allMistakesOpen && (
        <MistakesDialog
          point={{ id: detail.id, term: detail.term }}
          onChanged={() => onChanged?.()}
          onClose={() => setAllMistakesOpen(false)}
        />
      )}
    </details>
  )
}
