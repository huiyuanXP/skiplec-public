import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { Button } from '@/components/ui/button'
import { controlButton } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import { apiService, ApiError } from '../../services/api'
import { restoreTrashItems } from '../../hooks/useTrashUndo'
import type { PointRelation, RelationRef } from '../../services/api/knowledgeApi'
import { describeApiError } from '../../lib/describeApiError'
import { captureError } from '../../lib/errors'
import { outcomeIsUncertain } from '../../lib/outcomeIsUncertain'
import { MapDialog } from './MapDialog'
import { PrerequisiteEditor, type Removal } from './PrerequisiteEditor'
import { ERROR_TEXT, relationKey, relationOrigin, relationSentence } from './relationText'
import { contentLabel } from '@/lib/contentLabel'
import { ContentText } from '@/components/ContentText'

interface PointRelationsDialogProps {
  point: { id: string; term: string }
  onClose: () => void
  /** The relations changed, or may have: read the map again. */
  onChanged?: () => void
}

/**
 * Everything one knowledge point is related to: the accepted relations of all kinds, each
 * removable, and the editor of its prerequisites. Undo sits inside the dialog, where its focus
 * trap lets the keyboard reach it.
 */
export function PointRelationsDialog({ point, onClose, onChanged }: PointRelationsDialogProps): JSX.Element {
  const [editing, setEditing] = useState(false)
  const [removals, setRemovals] = useState<Removal[]>([])
  const addRemoval = (removal: Removal): void => setRemovals((previous) => [...previous, removal])
  if (!editing) {
    return (
      <RelationList
        point={point}
        onClose={onClose}
        onChanged={onChanged}
        onEdit={() => setEditing(true)}
        removals={removals}
        onRemoved={addRemoval}
        onUndone={(removal, remaining) =>
          setRemovals((previous) =>
            previous.flatMap((item) => {
              if (item !== removal) return [item]
              return remaining.length > 0 ? [{ ...item, ids: remaining }] : []
            }),
          )
        }
      />
    )
  }
  return (
    <PrerequisiteEditor
      point={point}
      onClose={() => setEditing(false)}
      onSaved={(removal) => {
        if (removal) addRemoval(removal)
        setEditing(false)
        onChanged?.()
      }}
      onChanged={onChanged}
    />
  )
}

const refOf = ({ kind, from, to }: PointRelation): RelationRef => ({ kind, from_id: from.id, to_id: to.id })

function RelationList({
  point,
  onClose,
  onChanged,
  onEdit,
  removals,
  onRemoved,
  onUndone,
}: PointRelationsDialogProps & {
  onEdit: () => void
  removals: Removal[]
  onRemoved: (removal: Removal) => void
  /** `remaining` are the ids of `removal` that Undo can still bring back. */
  onUndone: (removal: Removal, remaining: string[]) => void
}): JSX.Element {
  const { t } = useTranslation()
  const [relations, setRelations] = useState<PointRelation[] | null>(null)
  const [missing, setMissing] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [writing, setWriting] = useState(false)
  const [writeError, setWriteError] = useState<{ message: string; restoring?: boolean } | null>(null)
  const [alreadyRemoved, setAlreadyRemoved] = useState(false)
  const requestRef = useRef(0)

  const load = async (): Promise<void> => {
    const request = ++requestRef.current
    setLoadError(null)
    try {
      const found = await apiService.listPointRelations(point.id)
      if (request === requestRef.current) setRelations(found.relations)
    } catch (failure) {
      if (request !== requestRef.current) return
      if (failure instanceof ApiError && failure.statusCode === 404) setMissing(true)
      else setLoadError(describeApiError(failure, 'knowledge-relations-load'))
    }
  }

  useEffect(() => {
    void load()
    return () => {
      requestRef.current += 1
    }
    // The dialog shows one point for its whole life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const remove = async (relation: PointRelation): Promise<void> => {
    setWriting(true)
    setWriteError(null)
    setAlreadyRemoved(false)
    const key = relationKey(refOf(relation))
    const drop = (): void => {
      setRelations((previous) => previous?.filter((item) => relationKey(refOf(item)) !== key) ?? null)
      onChanged?.()
    }
    try {
      const { trash_id } = await apiService.deleteRelation(refOf(relation))
      const sentence = relationSentence(t, relation.kind, relation.from.term, relation.to.term)
      onRemoved({ ids: [trash_id], label: t('Removed: {{relation}}', { relation: sentence }) })
      drop()
    } catch (failure) {
      if (failure instanceof ApiError && failure.statusCode === 404) {
        setAlreadyRemoved(true)
        drop()
        await load()
      } else {
        setWriteError({ message: describeApiError(failure, 'knowledge-relation-delete') })
        // The server may have removed it and lost the answer.
        if (outcomeIsUncertain(failure)) {
          onChanged?.()
          await load()
        }
      }
    } finally {
      setWriting(false)
    }
  }

  const undo = async (removal: Removal): Promise<void> => {
    setWriting(true)
    setWriteError(null)
    setAlreadyRemoved(false)
    const { restored, firstFailure, remaining } = await restoreTrashItems('knowledge_relation', removal.ids)
    onUndone(removal, remaining)
    if (firstFailure) {
      setWriteError({ message: captureError(firstFailure, 'knowledge-relation-restore'), restoring: true })
    }
    if (restored > 0 || (firstFailure && outcomeIsUncertain(firstFailure))) {
      onChanged?.()
      await load()
    }
    setWriting(false)
  }

  return (
    <MapDialog
      title={`${t('Relations')}: ${point.term}`}
      onClose={onClose}
      busy={writing}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={writing}>
            {t('Close')}
          </Button>
          <Button onClick={onEdit} disabled={writing || missing}>
            {t('Edit prerequisites')}
          </Button>
        </>
      }
    >
      {missing && (
        <p role="alert" className={cn('text-sm', ERROR_TEXT)}>
          {t('This knowledge point was not found.')}
        </p>
      )}
      {loadError && (
        <div role="alert" className={cn('flex flex-wrap items-center gap-2 text-sm', ERROR_TEXT)}>
          <span className="break-words">{explainError(loadError, t)}</span>
          <button type="button" className={controlButton} onClick={() => void load()}>
            {t('Retry')}
          </button>
        </div>
      )}
      {alreadyRemoved && (
        <p role="status" className="text-sm text-muted-foreground">
          {t('That relation was already removed.')}
        </p>
      )}
      {writeError && (
        <p role="alert" className={cn('text-sm', ERROR_TEXT)}>
          {writeError.restoring
            ? explainFailure('Failed to restore from Trash', writeError.message, t)
            : explainError(writeError.message, t)}
        </p>
      )}
      {removals.map((removal) => (
        <div
          key={removal.ids[0]}
          className="flex items-center justify-between gap-2 rounded-lg bg-foreground/[0.06] px-3 py-2 text-sm"
        >
          <p role="status" className="min-w-0 text-foreground [overflow-wrap:anywhere]">
            {removal.label}
          </p>
          <button
            type="button"
            className={controlButton}
            disabled={writing}
            aria-label={`${t('Undo')}: ${removal.label}`}
            onClick={() => void undo(removal)}
          >
            {t('Undo')}
          </button>
        </div>
      ))}
      {!relations && !missing && !loadError && <p className="text-sm text-muted-foreground">{t('Loading...')}</p>}
      {relations?.length === 0 && <p className="text-sm text-muted-foreground">{t('No relations yet.')}</p>}
      {relations && relations.length > 0 && (
        <ul className="flex flex-col gap-2" aria-label={t('Relations')}>
          {relations.map((relation) => {
            const sentence = relationSentence(t, relation.kind, relation.from.term, relation.to.term)
            return (
              <li
                key={relationKey(refOf(relation))}
                className="flex flex-col gap-1.5 rounded-lg p-3 ring-1 ring-inset ring-foreground/15"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <p className="text-sm font-medium text-foreground">{sentence}</p>
                    <p className="text-xs text-muted-foreground">
                      {relationOrigin(t, relation.source, relation.confidence)}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={controlButton}
                    disabled={writing}
                    aria-label={`${t('Remove')}: ${sentence}`}
                    onClick={() => void remove(relation)}
                  >
                    {t('Remove')}
                  </button>
                </div>
                {relation.quote && (
                  <blockquote
                    {...contentLabel(relation.quote)}
                    className="border-l-2 border-foreground/20 pl-2 text-xs text-foreground/80 [overflow-wrap:anywhere]"
                  >
                    <ContentText text={relation.quote} />
                  </blockquote>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </MapDialog>
  )
}
