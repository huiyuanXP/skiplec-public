import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { ContentText } from '@/components/ContentText'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { controlQuietButton, rowList } from '@/components/ui/controls'
import { contentLabel } from '@/lib/contentLabel'
import { describeApiError } from '@/lib/describeApiError'
import { explainError } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'
import { apiService } from '@/services/api'
import type { LoggedAnswer } from '@/services/api/knowledgeApi'
import { ERROR_CAUSE_LABELS } from './PointEvidence'

const PAGE_SIZE = 20

interface MistakesDialogProps {
  /** The point to list mistakes for; omitted to list mistakes across all points. */
  point?: { id: string; term: string }
  /** Called after a mistake was voided or counted again. */
  onChanged: () => void
  onClose: () => void
}

/** Every wrong answer of one point or of the whole account, newest first. */
export function MistakesDialog({ point, onChanged, onClose }: MistakesDialogProps): JSX.Element {
  const { t, i18n } = useTranslation()
  const [items, setItems] = useState<LoggedAnswer[]>([])
  const [total, setTotal] = useState(0)
  const [nextOffset, setNextOffset] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [moreError, setMoreError] = useState<string | null>(null)
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const aliveRef = useRef(true)
  const pendingRef = useRef(new Set<string>())
  const moreInFlightRef = useRef(false)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const close = () => {
    aliveRef.current = false
    onClose()
  }

  const loadFirst = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const page = await apiService.listKnowledgeAnswers({
        pointId: point?.id,
        wrongOnly: true,
        limit: PAGE_SIZE,
        offset: 0,
      })
      if (!aliveRef.current) return
      setItems(page.items)
      setTotal(page.total)
      setNextOffset(page.items.length)
    } catch (error) {
      if (!aliveRef.current) return
      setLoadError(describeApiError(error, 'knowledge-mistakes-load'))
    } finally {
      if (aliveRef.current) setLoading(false)
    }
  }, [point?.id])

  useEffect(() => {
    void loadFirst()
  }, [loadFirst])

  const loadMore = async () => {
    if (moreInFlightRef.current) return
    moreInFlightRef.current = true
    setLoadingMore(true)
    setMoreError(null)
    const requestOffset = nextOffset
    try {
      const page = await apiService.listKnowledgeAnswers({
        pointId: point?.id,
        wrongOnly: true,
        limit: PAGE_SIZE,
        offset: requestOffset,
      })
      if (!aliveRef.current) return
      setItems((previous) => {
        const seen = new Set(previous.map((answer) => answer.id))
        return [...previous, ...page.items.filter((answer) => !seen.has(answer.id))]
      })
      setTotal(page.total)
      setNextOffset(requestOffset + page.items.length)
    } catch (error) {
      if (!aliveRef.current) return
      setMoreError(describeApiError(error, 'knowledge-mistakes-load'))
    } finally {
      moreInFlightRef.current = false
      if (aliveRef.current) setLoadingMore(false)
    }
  }

  const markPending = (answerId: string, pending: boolean) => {
    if (pending) pendingRef.current.add(answerId)
    else pendingRef.current.delete(answerId)
    setPendingIds(new Set(pendingRef.current))
  }

  const toggleVoided = async (answer: LoggedAnswer) => {
    if (pendingRef.current.has(answer.id)) return
    const targetPointId = point?.id ?? answer.point_id
    const voided = answer.voided_at == null
    markPending(answer.id, true)
    setRowErrors((previous) => {
      const next = { ...previous }
      delete next[answer.id]
      return next
    })
    try {
      const result = await apiService.voidKnowledgeAnswer(targetPointId, answer.id, voided)
      if (!aliveRef.current) return
      setItems((previous) =>
        previous.map((item) =>
          item.id !== answer.id
            ? item
            : {
                ...item,
                voided_at: result.voided ? (item.voided_at ?? new Date().toISOString()) : null,
                counts_toward_mastery: !result.voided,
              },
        ),
      )
      onChanged()
    } catch (error) {
      if (!aliveRef.current) return
      setRowErrors((previous) => ({
        ...previous,
        [answer.id]: describeApiError(error, 'knowledge-answer-void'),
      }))
    } finally {
      if (aliveRef.current) markPending(answer.id, false)
      else pendingRef.current.delete(answer.id)
    }
  }

  const dateOf = (iso: string) => new Date(iso).toLocaleDateString(i18n.language)
  const hasMore = nextOffset < total

  return createPortal(
    <ModalFrame
      className="bg-popover"
      title={point ? t('All mistakes: {{term}}', { term: point.term }) : t('All mistakes')}
      onClose={close}
    >
      {loading ? (
        <p className="text-sm text-muted-foreground">{t('Loading...')}</p>
      ) : loadError ? (
        <div role="alert" className="flex items-center justify-between gap-row text-sm text-destructive">
          <p>{explainError(loadError, t)}</p>
          <button type="button" className={controlQuietButton} onClick={() => void loadFirst()}>
            {t('Retry')}
          </button>
        </div>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('No mistakes recorded.')}</p>
      ) : (
        <div className="space-y-row">
          <ul className={rowList}>
            {items.map((answer) => {
              const voided = answer.voided_at != null
              const counted = answer.counts_toward_mastery && !voided
              const rowError = rowErrors[answer.id]
              return (
                <li key={answer.id} className={cn('space-y-tight py-row', !counted && 'opacity-60')}>
                  {!point && (
                    <p {...contentLabel(answer.term)} className="text-xs font-medium text-muted-foreground">
                      <ContentText text={answer.term} />
                    </p>
                  )}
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
                  <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                    <span>{dateOf(answer.answered_at)}</span>
                    {!counted && <span>{t('Not counted toward mastery')}</span>}
                    <button
                      type="button"
                      className={controlQuietButton}
                      disabled={pendingIds.has(answer.id)}
                      onClick={() => void toggleVoided(answer)}
                    >
                      {voided ? t('Count it again') : t("Doesn't count")}
                    </button>
                  </div>
                  {rowError && (
                    <p role="alert" className="text-sm text-destructive">
                      {explainError(rowError, t)}
                    </p>
                  )}
                </li>
              )
            })}
          </ul>
          {moreError && (
            <div role="alert" className="flex items-center justify-between gap-row text-sm text-destructive">
              <p>{explainError(moreError, t)}</p>
              <button type="button" className={controlQuietButton} onClick={() => void loadMore()}>
                {t('Retry')}
              </button>
            </div>
          )}
          {hasMore && (
            <button type="button" className={controlQuietButton} disabled={loadingMore} onClick={() => void loadMore()}>
              {t('Load more')}
            </button>
          )}
        </div>
      )}
    </ModalFrame>,
    document.body,
  )
}
