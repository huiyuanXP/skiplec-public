import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { Button } from '@/components/ui/button'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { apiService } from '../../services/api'
import type { KnowledgePointListItem } from '../../services/api/knowledgeApi'
import { describeApiError } from '../../lib/describeApiError'
import { PointPicker } from '../../components/KnowledgeMap/PointPicker'

interface MergeDialogProps {
  /** The duplicate that is folded away. */
  source: { id: string; term: string }
  onClose: () => void
  /** The merge succeeded; `targetId` absorbed the source point, which no longer exists. */
  onMerged: (targetId: string, result: { term: string; change_id: string | null }) => void
}

/** Chooses the point that keeps its identity and absorbs the duplicate's answers and prerequisites. */
export function MergeDialog({ source, onClose, onMerged }: MergeDialogProps): JSX.Element {
  const { t } = useTranslation()
  const [target, setTarget] = useState<KnowledgePointListItem | null>(null)
  const [seen, setSeen] = useState<KnowledgePointListItem[]>([])
  const [merging, setMerging] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submitting = useRef(false)

  const remember = useCallback((points: KnowledgePointListItem[]) => setSeen(points), [])

  const choose = (ids: string[]) => setTarget(seen.find((point) => point.id === ids[0]) ?? target)

  const merge = async () => {
    if (!target || submitting.current) return
    submitting.current = true
    setMerging(true)
    setError(null)
    try {
      const merged = await apiService.mergeKnowledgePoints(target.id, source.id)
      onMerged(target.id, { term: merged.term, change_id: merged.change_id })
    } catch (failure) {
      submitting.current = false
      setError(describeApiError(failure, 'knowledge-point-merge'))
      setMerging(false)
    }
  }

  return (
    <ModalFrame
      title={`${t('Merge into another point')}: ${source.term}`}
      onClose={onClose}
      busy={merging}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={merging}>
            {t('Cancel')}
          </Button>
          <Button onClick={() => void merge()} disabled={merging || !target}>
            {merging ? t('Merging...') : t('Merge')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground">
          {t('Answers, relations and review progress of "{{source}}" move to the point you choose. You can undo this for 7 days.', {
            source: source.term,
          })}
        </p>
        <PointPicker
          excludeId={source.id}
          multiple={false}
          selectedIds={target ? [target.id] : []}
          onChange={choose}
          onSeen={remember}
          ariaLabel={t('Point to keep')}
        />
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {explainError(error, t)}
          </p>
        )}
      </div>
    </ModalFrame>
  )
}
