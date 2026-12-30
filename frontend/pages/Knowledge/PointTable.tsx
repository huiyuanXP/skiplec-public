import { Fragment, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowDown, ArrowUp, ChevronRight, MoreHorizontal } from 'lucide-react'
import { ContentText } from '@/components/ContentText'
import { ProgressRing } from '@/components/ui/ProgressRing'
import { Tooltip } from '@/components/ui/Tooltip'
import { MenuButton, type MenuEntry } from '@/components/ui/Menu'
import { controlBandButton, focusRing } from '@/components/ui/controls'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import { KNOWLEDGE_KIND_LABELS } from '../../components/KnowledgePointFormDialog'
import type { KnowledgePointListItem, KnowledgePointSort } from '../../services/api/knowledgeApi'
import type { PointSorting } from './useKnowledgePoints'

export interface RowMenu {
  label: string
  entries: readonly MenuEntry[]
}

function formatDate(iso: string | null): string {
  return iso ? new Date(iso).toLocaleDateString() : '—'
}

function SortHeader({
  label,
  sortKey,
  sorting,
  onSort,
}: {
  label: string
  sortKey: KnowledgePointSort
  sorting: PointSorting
  onSort: (key: KnowledgePointSort) => void
}): JSX.Element {
  const active = sorting.key === sortKey
  return (
    <th
      scope="col"
      aria-sort={active ? (sorting.descending ? 'descending' : 'ascending') : 'none'}
      className="whitespace-nowrap text-left font-medium md:px-3 md:py-2"
    >
      <Tooltip>
        <button
          type="button"
          className={cn('inline-flex items-center gap-1 hover:text-foreground max-md:min-h-8', active && 'text-foreground')}
          onClick={() => onSort(sortKey)}
        >
          {label}
          {active &&
            (sorting.descending ? <ArrowDown className="size-3" aria-hidden="true" /> : <ArrowUp className="size-3" aria-hidden="true" />)}
        </button>
      </Tooltip>
    </th>
  )
}

interface PointTableProps {
  items: readonly KnowledgePointListItem[]
  sorting: PointSorting
  selected: ReadonlyMap<string, string>
  expandedPointId: string | null
  expandedRow: RefObject<HTMLTableRowElement>
  expandedContent: ReactNode
  courseNameById: ReadonlyMap<string, string>
  now: number
  onSort: (key: KnowledgePointSort) => void
  onToggleRow: (point: KnowledgePointListItem, rows: readonly KnowledgePointListItem[], extend: boolean) => void
  onTogglePage: (rows: readonly KnowledgePointListItem[]) => void
  rowMenu: (point: KnowledgePointListItem) => RowMenu
  onRowContextMenu: (event: ReactMouseEvent | ReactKeyboardEvent, point: KnowledgePointListItem) => void
  onShowPoint: (id: string | null, replace?: boolean) => void
}

/** The points table: grouping columns, per-row selection, details rows and the row menu trigger. */
export function PointTable({
  items,
  sorting,
  selected,
  expandedPointId,
  expandedRow,
  expandedContent,
  courseNameById,
  now,
  onSort,
  onToggleRow,
  onTogglePage,
  rowMenu,
  onRowContextMenu,
  onShowPoint,
}: PointTableProps): JSX.Element {
  const { t } = useTranslation()
  const selectedOnPage = items.filter((point) => selected.has(point.id)).length
  const allSelected = items.length > 0 && selectedOnPage === items.length
  const someSelected = selectedOnPage > 0 && !allSelected

  return (
    <table className="w-full text-sm max-md:block">
      <thead className="border-b border-border text-xs text-muted-foreground max-md:block">
        <tr className="max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-x-row max-md:py-1">
          <th scope="col" className="md:w-10 md:px-3 md:py-2">
            <Tooltip>
              <input
                type="checkbox"
                aria-label={t('Select all on this page')}
                checked={allSelected}
                ref={(element) => {
                  if (element) element.indeterminate = someSelected
                }}
                onChange={() => onTogglePage(items)}
              />
            </Tooltip>
          </th>
          <SortHeader label={t('Term')} sortKey="term" sorting={sorting} onSort={onSort} />
          <th scope="col" className="whitespace-nowrap px-3 py-2 text-left font-medium max-md:hidden">
            {t('Kind')}
          </th>
          <th scope="col" className="whitespace-nowrap px-3 py-2 text-left font-medium max-md:hidden">
            {t('Course')}
          </th>
          <SortHeader label={t('Mastery')} sortKey="mastery" sorting={sorting} onSort={onSort} />
          <SortHeader label={t('Next review')} sortKey="next_review" sorting={sorting} onSort={onSort} />
          <SortHeader label={t('Last answered')} sortKey="last_answered" sorting={sorting} onSort={onSort} />
          <th scope="col" className="px-3 py-2 text-right font-medium max-md:hidden">
            <span className="sr-only">{t('Actions')}</span>
          </th>
        </tr>
      </thead>
      <tbody className="max-md:block">
        {items.map((point) => {
          const expanded = point.id === expandedPointId
          const detailsId = `point-details-${point.id}`
          const due = point.next_review_at !== null && Date.parse(point.next_review_at) <= now
          const courseName = point.course_id ? courseNameById.get(point.course_id) : undefined
          const menu = rowMenu(point)
          return (
            <Fragment key={point.id}>
              <tr
                ref={expanded ? expandedRow : null}
                className="border-t border-border align-top first:border-t-0 max-md:grid max-md:grid-cols-[auto_1fr_auto] max-md:gap-x-row max-md:gap-y-2 max-md:py-row md:[&>td]:p-row"
                onContextMenu={(event) => onRowContextMenu(event, point)}
                onKeyDown={(event) => {
                  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) onRowContextMenu(event, point)
                }}
              >
                <td>
                  <Tooltip>
                    <input
                      type="checkbox"
                      aria-label={`${t('Select')}: ${point.term}`}
                      checked={selected.has(point.id)}
                      onClick={(event) => {
                        event.stopPropagation()
                        onToggleRow(point, items, event.shiftKey)
                      }}
                      onChange={() => undefined}
                    />
                  </Tooltip>
                </td>
                <td className="min-w-0 [overflow-wrap:anywhere]">
                  <Tooltip>
                    <button
                      type="button"
                      className={cn(focusRing, 'flex max-w-full items-start gap-1 text-left font-medium text-foreground hover:underline')}
                      aria-expanded={expanded}
                      aria-controls={expanded ? detailsId : undefined}
                      onClick={() => onShowPoint(expanded ? null : point.id)}
                    >
                      <ChevronRight aria-hidden="true" className={cn('mt-0.5 size-4 shrink-0', expanded && 'rotate-90')} />
                      <span {...contentLabel(point.term)} className="min-w-0">
                        {point.term}
                      </span>
                    </button>
                  </Tooltip>
                  {!expanded && point.definition_excerpt && (
                    <p {...contentLabel(point.definition_excerpt)} className="ml-5 mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                      <ContentText text={point.definition_excerpt} />
                    </p>
                  )}
                </td>
                <td className="whitespace-nowrap text-muted-foreground max-md:col-span-2 max-md:col-start-2 max-md:text-xs">{t(KNOWLEDGE_KIND_LABELS[point.kind])}</td>
                <td className={cn('max-w-48 text-muted-foreground max-md:col-span-2 max-md:col-start-2 max-md:text-xs', !courseName && 'max-md:hidden')}>
                  <span className="mr-2 md:hidden">{t('Course')}</span>
                  {courseName ? (
                    <Tooltip>
                      <span
                        {...contentLabel(courseName)}
                        className="inline-block max-w-36 truncate align-bottom"
                        title={courseName}
                      >
                        {courseName}
                      </span>
                    </Tooltip>
                  ) : (
                    '—'
                  )}
                </td>
                <td className="col-span-2 col-start-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground md:hidden">{t('Mastery')}</span>
                    <ProgressRing value={point.mastery / 100} label={`${t('Mastery')}: ${point.term}`} size={20} showValue={false} />
                    <span className="text-xs tabular-nums text-muted-foreground">{point.mastery}%</span>
                  </div>
                </td>
                <td className={cn('col-span-2 col-start-2 max-md:text-xs', !point.next_review_at && 'max-md:hidden')}>
                  <span className="mr-2 text-muted-foreground md:hidden">{t('Next review')}</span>
                  {formatDate(point.next_review_at)}
                  {due && (
                    <span className="ml-1.5 whitespace-nowrap rounded-sm bg-foreground/10 px-1.5 py-0.5 text-xs">{t('Due')}</span>
                  )}
                </td>
                <td className={cn('col-span-2 col-start-2 text-muted-foreground max-md:text-xs', !point.last_answered_at && 'max-md:hidden')}>
                  <span className="mr-2 md:hidden">{t('Last answered')}</span>
                  {formatDate(point.last_answered_at)}
                </td>
                <td className="max-md:col-start-3 max-md:row-start-1">
                  <div className="flex justify-end">
                    <MenuButton
                      label={`${t('More actions')}: ${point.term}`}
                      menuLabel={menu.label}
                      entries={menu.entries}
                      className={controlBandButton}
                    >
                      <MoreHorizontal aria-hidden="true" />
                    </MenuButton>
                  </div>
                </td>
              </tr>
              {expanded && (
                <tr id={detailsId} className="max-md:block">
                  <td colSpan={8} className="py-row max-md:block md:pl-12 md:pr-row">
                    {expandedContent}
                  </td>
                </tr>
              )}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}
