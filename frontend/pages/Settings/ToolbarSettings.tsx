import { useMemo, useRef, useState } from 'react'
import { DndContext } from '@dnd-kit/core'
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { Loader2, MoreHorizontal } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { controlBandButton, controlButton, controlQuietButton, rowList } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { measuredCollapseMeasureClass, useMeasuredCollapse } from '@/hooks/useMeasuredCollapse'
import { useSortableDrop } from '@/hooks/useSortableDrop'
import { useToolbarPreferences } from '@/hooks/useToolbarPreferences'
import { INTERNAL_ACTION_IDS, READING_ACTIONS, actionLabel } from '@/lib/actions/registry'
import type { ReadingActionId } from '@/lib/actions/types'
import { explainError } from '@/lib/providerErrors'
import { DEFAULT_TOOLBAR_PREFERENCES } from '@/lib/toolbarPreferences'
import {
  createToolbarEditorState,
  moveToolbarRow,
  serializeToolbarEditorState,
  setToolbarRowChecked,
  toolbarDocumentsEqual,
  type ToolbarEditorRow,
  type ToolbarEditorState,
  type ToolbarSurface,
} from '@/lib/toolbarEditor'
import { cn } from '@/lib/utils'

interface ToolbarColumnProps {
  surface: ToolbarSurface
  title: string
  rows: ToolbarEditorRow[]
  disabled: boolean
  onToggle: (surface: ToolbarSurface, id: ReadingActionId, checked: boolean) => void
  onMove: (surface: ToolbarSurface, activeId: ReadingActionId, overId: ReadingActionId | null) => void
}

function SortableToolbarRow({
  row,
  surface,
  disabled,
  raised,
  onToggle,
}: {
  row: ToolbarEditorRow
  surface: ToolbarSurface
  disabled: boolean
  raised: boolean
  onToggle: (id: ReadingActionId, checked: boolean) => void
}): JSX.Element {
  const { t } = useTranslation()
  const reorderDisabled = disabled || !row.checked || row.positionFixed
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: row.id,
    disabled: reorderDisabled,
  })
  const action = READING_ACTIONS[row.id]
  const Icon = action.icon
  const label = t(actionLabel(action, surface))
  const checkboxLabel =
    surface === 'top'
      ? t('Show {{name}} on the top toolbar', { name: label })
      : t('Show {{name}} in the floating toolbar', { name: label })

  return (
    <li
      ref={setNodeRef}
      {...listeners}
      style={{ transform: transform ? `translateY(${transform.y}px)` : undefined, transition }}
      className={cn(
        'flex select-none items-center gap-2.5 py-3',
        raised && 'relative z-10',
        isDragging && 'rounded-md bg-popover shadow-lg',
      )}
    >
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2.5">
        <span className="min-w-0 break-words text-sm">{label}</span>
        {row.positionFixed && <span className="text-xs text-muted-foreground">{t('Position fixed')}</span>}
      </div>
      <input
        type="checkbox"
        checked={row.checked}
        disabled={disabled || row.fixed}
        onChange={(event) => onToggle(row.id, event.target.checked)}
        aria-label={checkboxLabel}
        aria-describedby={attributes['aria-describedby']}
        className="size-4 accent-foreground"
      />
    </li>
  )
}

function PreviewItem({
  id,
  surface,
  iconOnly,
}: {
  id: ReadingActionId
  surface: ToolbarSurface
  iconOnly: boolean
}): JSX.Element {
  const { t } = useTranslation()
  const action = READING_ACTIONS[id]
  const Icon = action.icon
  return (
    <span
      data-preview-action={id}
      className={
        surface === 'top' && !iconOnly
          ? cn(controlBandButton, 'w-auto gap-1 whitespace-nowrap px-2 text-xs font-medium')
          : controlBandButton
      }
    >
      <Icon aria-hidden="true" />
      {!iconOnly && <span>{t(actionLabel(action, surface))}</span>}
    </span>
  )
}

/** The toolbar as the current choice draws it; a picture only, so it takes no focus or clicks. */
function ToolbarPreview({ surface, rows }: { surface: ToolbarSurface; rows: ToolbarEditorRow[] }): JSX.Element {
  const { containerRef, fullMeasureRef, iconsMeasureRef, mode } = useMeasuredCollapse()
  const checked = rows.filter((row) => row.checked)

  if (surface === 'floating') {
    return (
      <div
        data-testid="toolbar-preview-floating"
        aria-hidden="true"
        className="pointer-events-none flex h-11 items-center"
      >
        <div className="flex max-w-full items-center gap-0.5 overflow-hidden rounded-lg bg-popover p-1 ring-1 ring-border">
          {checked.map((row) => (
            <PreviewItem key={row.id} id={row.id} surface={surface} iconOnly />
          ))}
          <span className={cn(controlBandButton, 'size-8')}>
            <MoreHorizontal />
          </span>
        </div>
      </div>
    )
  }

  const tools = checked.filter((row) => !row.positionFixed)
  // Actions with a fixed position live in the paper title row, apart from the tool group.
  const fixedPosition = checked.filter((row) => row.positionFixed)
  const bar = (iconOnly: boolean) => (
    <>
      <span className="flex shrink-0 items-center">
        {tools.map((row) => (
          <PreviewItem key={row.id} id={row.id} surface={surface} iconOnly={iconOnly} />
        ))}
      </span>
      {fixedPosition.length > 0 && (
        <span className="ml-auto flex shrink-0 items-center">
          {fixedPosition.map((row) => (
            <PreviewItem key={row.id} id={row.id} surface={surface} iconOnly={iconOnly} />
          ))}
        </span>
      )}
    </>
  )

  return (
    <div
      ref={containerRef}
      data-testid="toolbar-preview-top"
      aria-hidden="true"
      className="pointer-events-none relative flex h-11 items-center gap-row overflow-hidden"
    >
      {bar(mode !== 'full')}
      <div ref={fullMeasureRef} className={measuredCollapseMeasureClass}>
        {bar(false)}
      </div>
      <div ref={iconsMeasureRef} className={measuredCollapseMeasureClass}>
        {bar(true)}
      </div>
    </div>
  )
}

function ToolbarColumn({ surface, title, rows, disabled, onToggle, onMove }: ToolbarColumnProps): JSX.Element {
  const { t } = useTranslation()
  const listRef = useRef<HTMLUListElement>(null)
  const [raisedId, setRaisedId] = useState<ReadingActionId | null>(null)
  const ids = rows.map((row) => row.id)
  const drop = useSortableDrop<ReadingActionId>({
    containerRef: listRef,
    items: ids,
    canMove: (id) => {
      const row = rows.find((entry) => entry.id === id)
      return !disabled && Boolean(row?.checked) && !row?.positionFixed
    },
    nameOf: (id) => {
      const action = READING_ACTIONS[id]
      return action ? t(actionLabel(action, surface)) : String(id)
    },
    onMove: (activeId, overId) => {
      if (!disabled) onMove(surface, activeId, overId)
    },
    onDragStart: setRaisedId,
  })

  return (
    <div className="flex min-w-0 flex-col gap-row">
      <h3 className="text-sm font-medium">{title}</h3>
      <ToolbarPreview surface={surface} rows={rows} />
      <DndContext
        sensors={drop.sensors}
        collisionDetection={drop.collisionDetection}
        onDragStart={drop.onDragStart}
        onDragEnd={drop.onDragEnd}
        onDragCancel={() => setRaisedId(null)}
        accessibility={drop.accessibility}
      >
        <SortableContext items={ids} strategy={verticalListSortingStrategy}>
          <ul
            ref={listRef}
            aria-label={title}
            className={rowList}
            onPointerUpCapture={drop.onPointerUpCapture}
            onKeyDown={drop.onKeyDown}
          >
            {rows.map((row) => (
              <SortableToolbarRow
                key={row.id}
                row={row}
                surface={surface}
                disabled={disabled}
                raised={raisedId === row.id}
                onToggle={(id, checked) => onToggle(surface, id, checked)}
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

export function ToolbarSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { t } = useTranslation()
  const { preferences, loading, ready, error, saveState, saveError, savePreferences, resetPreferences, refresh } =
    useToolbarPreferences()
  const rows = useMemo(() => {
    const state = createToolbarEditorState(preferences)
    return { ...state, top: state.top.filter((row) => !INTERNAL_ACTION_IDS.has(row.id)) }
  }, [preferences])
  // "Saved" answers a change made here; a freshly loaded page stays quiet.
  const [changed, setChanged] = useState(false)

  if (!active) return null

  const disabled = !ready

  function commit(next: ToolbarEditorState): void {
    if (next === rows) return
    const before = serializeToolbarEditorState(rows)
    const after = serializeToolbarEditorState(next)
    if (!toolbarDocumentsEqual(before, after)) {
      setChanged(true)
      void savePreferences(after).catch(() => undefined)
    }
  }

  function handleToggle(surface: ToolbarSurface, id: ReadingActionId, checked: boolean): void {
    commit(setToolbarRowChecked(rows, surface, id, checked))
  }

  function handleMove(surface: ToolbarSurface, activeId: ReadingActionId, overId: ReadingActionId | null): void {
    commit(moveToolbarRow(rows, surface, activeId, overId))
  }

  function handleRestoreDefaults(): void {
    const current = serializeToolbarEditorState(rows)
    if (!toolbarDocumentsEqual(current, DEFAULT_TOOLBAR_PREFERENCES)) {
      setChanged(true)
      void resetPreferences().catch(() => undefined)
    }
  }

  function handleRetrySave(): void {
    setChanged(true)
    void savePreferences(serializeToolbarEditorState(rows)).catch(() => undefined)
  }

  function handleRetryLoad(): void {
    void refresh().catch(() => undefined)
  }

  let status: JSX.Element | null = null
  if (loading && !ready) {
    status = (
      <span className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
        {t('Loading...')}
      </span>
    )
  } else if (error) {
    status = (
      <>
        <span role="alert" className="text-sm text-destructive" aria-description={explainError(error, t)}>
          {t('Toolbar preferences are unavailable')}
        </span>
        <button type="button" className={controlButton} onClick={handleRetryLoad}>
          {t('Retry')}
        </button>
      </>
    )
  } else if (saveState === 'saving') {
    status = (
      <span className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
        {t('Saving')}
      </span>
    )
  } else if (saveState === 'failed') {
    status = (
      <>
        <span
          role="alert"
          className="text-sm text-destructive"
          aria-description={saveError ? explainError(saveError, t) : undefined}
        >
          {t('Changes not saved')}
        </span>
        <button type="button" className={controlButton} onClick={handleRetrySave}>
          {t('Retry')}
        </button>
      </>
    )
  }

  return (
    <PageSection
      title={t('Toolbars')}
      note={t('Choose the tools shown while reading and their order.')}
      aria-busy={loading}
      actions={
        <>
          {status}
          <span role="status" className="text-sm text-muted-foreground empty:hidden">
            {changed && ready && !status ? t('Saved') : null}
          </span>
          <button type="button" className={controlQuietButton} disabled={disabled} onClick={handleRestoreDefaults}>
            {t('Restore defaults')}
          </button>
        </>
      }
    >
      {(error || saveState === 'failed') && <SectionNotice kind="failed" />}
      <div className="grid gap-block md:grid-cols-2">
        <ToolbarColumn
          surface="top"
          title={t('Top toolbar')}
          rows={rows.top}
          disabled={disabled}
          onToggle={handleToggle}
          onMove={handleMove}
        />
        <ToolbarColumn
          surface="floating"
          title={t('Floating toolbar')}
          rows={rows.floating}
          disabled={disabled}
          onToggle={handleToggle}
          onMove={handleMove}
        />
      </div>
    </PageSection>
  )
}
