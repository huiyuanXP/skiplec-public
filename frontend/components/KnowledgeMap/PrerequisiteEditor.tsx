import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { controlButton } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import { Tooltip } from '@/components/ui/Tooltip'
import { apiService } from '../../services/api'
import { StalePrerequisitesError, type KnowledgePointListItem } from '../../services/api/knowledgeApi'
import { describeApiError } from '../../lib/describeApiError'
import { outcomeIsUncertain } from '../../lib/outcomeIsUncertain'
import { MapDialog } from './MapDialog'
import { PointPicker } from './PointPicker'
import { ERROR_TEXT } from './relationText'
import { contentLabel } from '@/lib/contentLabel'

/** Relations a write moved to Trash, offered for Undo. */
export interface Removal {
  /** Trash ids of kind `knowledge_relation`. */
  ids: string[]
  label: string
}

interface PrerequisiteEditorProps {
  point: { id: string; term: string }
  onClose: () => void
  /** The prerequisite set was saved; `removal` is what Undo can bring back. */
  onSaved: (removal: Removal | null) => void
  /** The stored set changed, or may have, without this save succeeding. */
  onChanged?: () => void
}

/**
 * Edits the points that one knowledge point requires. A save carries the set that was loaded, so a
 * change made elsewhere in the meantime reloads the set; the server also rejects cycles (409) and
 * self-loops (422).
 */
export function PrerequisiteEditor({ point, onClose, onSaved, onChanged }: PrerequisiteEditorProps): JSX.Element {
  const { t } = useTranslation()
  const [baseIds, setBaseIds] = useState<string[] | null>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [names, setNames] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | StalePrerequisitesError | null>(null)
  const requestRef = useRef(0)

  const load = useCallback(async () => {
    const request = ++requestRef.current
    setBaseIds(null)
    setLoadError(null)
    try {
      const { prerequisite_ids } = await apiService.getKnowledgePrerequisites(point.id)
      const details = await Promise.all(prerequisite_ids.map((id) => apiService.getKnowledgePoint(id)))
      if (request !== requestRef.current) return
      setNames((previous) => ({ ...previous, ...Object.fromEntries(details.map((detail) => [detail.id, detail.term])) }))
      setSelectedIds(prerequisite_ids)
      setBaseIds(prerequisite_ids)
    } catch (failure) {
      if (request === requestRef.current) setLoadError(describeApiError(failure, 'knowledge-prerequisites-load'))
    }
  }, [point.id])

  useEffect(() => {
    void load()
    return () => {
      requestRef.current += 1
    }
  }, [load])

  const remember = useCallback((seen: KnowledgePointListItem[]) => {
    setNames((previous) => ({ ...previous, ...Object.fromEntries(seen.map((item) => [item.id, item.term])) }))
  }, [])

  const save = async () => {
    if (!baseIds) return
    setSaving(true)
    setSaveError(null)
    try {
      const write = () => apiService.setKnowledgePrerequisites(point.id, selectedIds, baseIds)
      const { trash_ids } = await write().catch((failure: unknown) => {
        if (failure instanceof StalePrerequisitesError || !outcomeIsUncertain(failure)) throw failure
        // Repeating the same write recovers the Trash ids for Undo if the first answer was lost.
        return write()
      })
      const removed = baseIds.filter((id) => !selectedIds.includes(id)).map((id) => names[id] ?? id)
      onSaved(
        trash_ids.length > 0
          ? { ids: trash_ids, label: t('Removed prerequisites: {{names}}', { names: removed.join(', ') }) }
          : null,
      )
    } catch (failure) {
      setSaving(false)
      if (failure instanceof StalePrerequisitesError) {
        onChanged?.()
        setSaveError(failure)
        await load()
        return
      }
      if (outcomeIsUncertain(failure)) onChanged?.()
      setSaveError(describeApiError(failure, 'knowledge-prerequisites-save'))
    }
  }

  return (
    <MapDialog
      title={`${t('Prerequisites')}: ${point.term}`}
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {t('Cancel')}
          </Button>
          <Button onClick={() => void save()} disabled={saving || baseIds === null}>
            {saving ? t('Saving...') : t('Save')}
          </Button>
        </>
      }
    >
      <p className="text-sm text-muted-foreground">{t('Points to understand before this one.')}</p>
      {saveError && (
        <p role="alert" className={cn('text-sm', ERROR_TEXT)}>
          {saveError instanceof StalePrerequisitesError
            ? t('The prerequisites changed elsewhere. The latest set is loaded; make your change and save again.')
            : explainError(saveError, t)}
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
      {baseIds === null && !loadError && <p className="text-sm text-muted-foreground">{t('Loading...')}</p>}
      {baseIds && (
        <>
          <ul className="flex flex-wrap gap-1.5" aria-label={t('Selected prerequisites')}>
            {selectedIds.length === 0 && <li className="text-xs text-muted-foreground/70">{t('None')}</li>}
            {selectedIds.map((id) => (
              <li
                {...contentLabel(names[id] ?? id)}
                key={id}
                className="inline-flex h-7 items-center gap-1 rounded-md bg-foreground/[0.06] pl-2 pr-1 text-xs text-foreground/80 ring-1 ring-inset ring-foreground/10"
              >
                {names[id] ?? id}
                <Tooltip>
                  <button
                    type="button"
                    className="rounded p-0.5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
                    aria-label={`${t('Remove prerequisite')}: ${names[id] ?? id}`}
                    onClick={() => setSelectedIds(selectedIds.filter((chosen) => chosen !== id))}
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                </Tooltip>
              </li>
            ))}
          </ul>
          <PointPicker
            excludeId={point.id}
            multiple
            selectedIds={selectedIds}
            onChange={setSelectedIds}
            onSeen={remember}
            ariaLabel={t('Add prerequisite')}
          />
        </>
      )}
    </MapDialog>
  )
}
