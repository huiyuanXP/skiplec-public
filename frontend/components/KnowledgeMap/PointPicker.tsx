import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { Search } from 'lucide-react'
import { controlFieldInner, controlFieldShell } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import { apiService } from '../../services/api'
import type { KnowledgePointListItem } from '../../services/api/knowledgeApi'
import { captureError } from '../../lib/errors'
import { contentLabel } from '@/lib/contentLabel'

const RESULTS_LIMIT = 20
const SEARCH_DEBOUNCE_MS = 250

interface PointPickerProps {
  /** Point the choice is made for; it never appears in the results. */
  excludeId: string
  /** Checkboxes pick several points, radio buttons exactly one. */
  multiple: boolean
  selectedIds: string[]
  onChange: (ids: string[]) => void
  /** Every point the picker has shown, so callers can name the chosen ones. */
  onSeen?: (points: KnowledgePointListItem[]) => void
  ariaLabel: string
}

/** Searchable list of the user's knowledge points with single or multiple selection. */
export function PointPicker({
  excludeId,
  multiple,
  selectedIds,
  onChange,
  onSeen,
  ariaLabel,
}: PointPickerProps): JSX.Element {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<KnowledgePointListItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      setLoading(true)
      apiService
        .listKnowledgePoints({ q: query.trim() || undefined, limit: RESULTS_LIMIT + 1 }, { signal: controller.signal })
        .then((page) => {
          const shown = page.items.filter((item) => item.id !== excludeId).slice(0, RESULTS_LIMIT)
          setResults(shown)
          setError(null)
          setLoading(false)
          onSeen?.(shown)
        })
        .catch((failure: unknown) => {
          if (controller.signal.aborted) return
          setError(captureError(failure, 'knowledge-point-picker'))
          setLoading(false)
        })
    }, query ? SEARCH_DEBOUNCE_MS : 0)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
    // `onSeen` only records names; a new callback identity must not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, excludeId])

  const toggle = (id: string) => {
    if (!multiple) return onChange([id])
    onChange(selectedIds.includes(id) ? selectedIds.filter((chosen) => chosen !== id) : [...selectedIds, id])
  }

  return (
    <div className="flex flex-col gap-2">
      <div className={cn(controlFieldShell, 'h-9 px-3')}>
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          className={controlFieldInner}
          value={query}
          placeholder={t('Search knowledge points')}
          aria-label={t('Search knowledge points')}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {explainError(error, t)}
        </p>
      )}
      <ul
        role={multiple ? undefined : 'radiogroup'}
        aria-label={ariaLabel}
        className="flex max-h-56 flex-col overflow-y-auto rounded-lg ring-1 ring-inset ring-foreground/15"
      >
        {results.map((point) => (
          <li key={point.id}>
            <label className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm hover:bg-foreground/[0.06]">
              <input
                type={multiple ? 'checkbox' : 'radio'}
                name="knowledge-point-picker"
                checked={selectedIds.includes(point.id)}
                onChange={() => toggle(point.id)}
              />
              <span {...contentLabel(point.term)} className="truncate">
                {point.term}
              </span>
            </label>
          </li>
        ))}
        {!loading && results.length === 0 && !error && (
          <li className="px-3 py-2 text-sm text-muted-foreground">{t('No knowledge points found')}</li>
        )}
        {loading && <li className="px-3 py-2 text-sm text-muted-foreground">{t('Loading...')}</li>}
      </ul>
    </div>
  )
}
