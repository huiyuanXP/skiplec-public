import { useRef } from 'react'
import { DndContext } from '@dnd-kit/core'
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { isEndpointEnabled, type EndpointTestStatus } from '../../lib/endpointState'
import type { EndpointConfig } from '../../services/api'
import { cn } from '@/lib/utils'
import { controlButton, focusRing } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { useSortableDrop } from '@/hooks/useSortableDrop'
import { explainError } from '@/lib/providerErrors'

interface EndpointListProps {
  endpoints: EndpointConfig[]
  selectedEndpointId: string
  status: Record<string, EndpointTestStatus>
  onSelect: (endpoint: EndpointConfig) => void
  /** Adding an endpoint is a self-hosted capability; hosted administrators manage the built-in endpoint. */
  onAdd?: () => void
  onReorder: (endpointIds: string[]) => void
}

const tagClass = 'shrink-0 rounded-sm px-1.5 py-0.5 text-xs'
const neutralTagClass = cn(tagClass, 'bg-foreground/[0.06] text-muted-foreground')
const problemTagClass = cn(tagClass, 'bg-destructive/10 text-destructive')

function SortableEndpointRow({
  endpoint,
  selected,
  selfHosted,
  status,
  onSelect,
}: {
  endpoint: EndpointConfig
  selected: boolean
  selfHosted: boolean
  status: EndpointTestStatus | undefined
  onSelect: (endpoint: EndpointConfig) => void
}): JSX.Element {
  const { t } = useTranslation()
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: endpoint.endpoint_id,
  })
  const enabled = isEndpointEnabled(endpoint)
  const failure =
    status?.state === 'error'
      ? [explainError(status.message, t), status.latencyMs != null ? `${status.latencyMs} ms` : '']
          .filter(Boolean)
          .join(' · ')
      : ''

  const selectButton = (
    <button
      type="button"
      data-row-open=""
      onClick={() => onSelect(endpoint)}
      aria-current={selected ? 'true' : undefined}
      aria-describedby={attributes['aria-describedby']}
      // Tags that do not fit move under the name, so the name always reads in full.
      className={cn(
        'flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-tight rounded-md py-2 pl-2 pr-2 text-left',
        focusRing,
      )}
    >
      <span
        className={cn(
          'min-w-0 flex-auto break-words text-sm font-medium',
          enabled ? 'text-foreground' : 'text-muted-foreground',
        )}
      >
        {endpoint.display_name}
      </span>{' '}
      {!endpoint.api_key_configured && <span className={neutralTagClass}>{t('Missing key')}</span>}{' '}
      {selfHosted && endpoint.api_key_configured && !endpoint.model_ids.length && (
        <span className={problemTagClass}>{t('No models selected')}</span>
      )}
      {failure && <span className={problemTagClass}>{t('Connection failed')}</span>}{' '}
      {!enabled && <span className={neutralTagClass}>{t('Disabled')}</span>}{' '}
      {endpoint.is_active && <span className="shrink-0 text-xs text-muted-foreground">{t('Default')}</span>}
    </button>
  )

  return (
    <li
      ref={setNodeRef}
      {...listeners}
      style={{ transform: transform ? `translateY(${transform.y}px)` : undefined, transition }}
      className={cn(
        'flex select-none items-stretch rounded-md',
        selected ? 'bg-foreground/[0.06]' : 'hover:bg-foreground/[0.03]',
        isDragging && 'opacity-40',
      )}
    >
      {failure ? <Tooltip hint={failure}>{selectButton}</Tooltip> : selectButton}
    </li>
  )
}

export function EndpointList({
  endpoints,
  selectedEndpointId,
  status,
  onSelect,
  onAdd,
  onReorder,
}: EndpointListProps): JSX.Element {
  const { t } = useTranslation()
  const listRef = useRef<HTMLUListElement>(null)
  const ids = endpoints.map((endpoint) => endpoint.endpoint_id)
  const drop = useSortableDrop<string>({
    containerRef: listRef,
    items: ids,
    nameOf: (id) => endpoints.find((endpoint) => endpoint.endpoint_id === id)?.display_name ?? id,
    onMove: (activeId, overId) => {
      if (!overId || activeId === overId) return
      const from = ids.indexOf(activeId)
      const to = ids.indexOf(overId)
      if (from === -1 || to === -1) return
      onReorder(arrayMove(ids, from, to))
    },
  })

  return (
    <div className="min-w-0 border-b border-border pb-block lg:border-b-0 lg:border-r lg:pb-0 lg:pr-block">
      {endpoints.length === 0 && (
        <div className="grid justify-items-start gap-row">
          <p className="text-sm text-muted-foreground">{t('No endpoint yet')}</p>
          {onAdd && (
            <button type="button" onClick={onAdd} className={controlButton}>
              <Plus aria-hidden="true" /> {t('New endpoint')}
            </button>
          )}
        </div>
      )}
      <DndContext
        sensors={drop.sensors}
        collisionDetection={drop.collisionDetection}
        onDragStart={drop.onDragStart}
        onDragEnd={drop.onDragEnd}
        accessibility={drop.accessibility}
      >
        <SortableContext items={ids} strategy={verticalListSortingStrategy}>
          <ul
            ref={listRef}
            aria-label={t('Endpoints')}
            className="max-h-[40vh] space-y-1 overflow-y-auto p-1 lg:max-h-[70vh]"
            onPointerUpCapture={drop.onPointerUpCapture}
            onKeyDown={drop.onKeyDown}
          >
            {endpoints.map((endpoint) => (
              <SortableEndpointRow
                key={endpoint.endpoint_id}
                endpoint={endpoint}
                selfHosted={Boolean(onAdd)}
                selected={selectedEndpointId === endpoint.endpoint_id}
                status={status[endpoint.endpoint_id]}
                onSelect={onSelect}
              />
            ))}
          </ul>
        </SortableContext>
      </DndContext>
      <span aria-live="polite" className="sr-only">
        {drop.announcement}
      </span>
    </div>
  )
}
