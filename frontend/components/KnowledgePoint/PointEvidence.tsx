import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import type { KnowledgeErrorCause, KnowledgePointDetail } from '@/services/api/knowledgeApi'
import { controlQuietButton, focusRing } from '../ui/controls'
import { MistakesDialog } from './MistakesDialog'

export const ERROR_CAUSE_LABELS: Record<KnowledgeErrorCause, string> = {
  structural_gap: 'Structural gap',
  misunderstanding: 'Misunderstanding',
  application_error: 'Application error',
  metacognitive_error: 'Metacognitive error',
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
        <span className="float-right ml-2">
          {detail.mastery === 100 && detail.needs_attention && <span className="mr-2">{t('Review due')}</span>}
          {detail.mastery}%
        </span>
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
                    <p {...contentLabel(answer.stem)}>{answer.stem}</p>
                    <p className="text-muted-foreground">
                      {t('Your answer')}: {answer.user_answer} · {t('Correct answer')}: {answer.expected_answer}
                    </p>
                    {answer.error_cause && (
                      <p className="text-muted-foreground">{t(ERROR_CAUSE_LABELS[answer.error_cause])}</p>
                    )}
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
