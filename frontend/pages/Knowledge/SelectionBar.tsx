import { useTranslation } from 'react-i18next'
import { MenuButton, type MenuEntry } from '@/components/ui/Menu'
import { controlButton, controlDangerButton, controlQuietButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'

interface SelectionBarProps {
  selectedCount: number
  otherPagesCount: number
  total: number
  selectingAll: boolean
  busy: boolean
  kindEntries: readonly MenuEntry[]
  courseEntries: readonly MenuEntry[]
  onSelectAll: () => void
  onExport: () => void
  onDelete: () => void
  onDone: () => void
}

/** The sticky bar for the current selection; it floats at the bottom while the table stays in place. */
export function SelectionBar({
  selectedCount,
  otherPagesCount,
  total,
  selectingAll,
  busy,
  kindEntries,
  courseEntries,
  onSelectAll,
  onExport,
  onDelete,
  onDone,
}: SelectionBarProps): JSX.Element {
  const { t } = useTranslation()
  const disabled = busy || selectingAll

  return (
    <div className="sticky bottom-0 z-20 -mx-4 flex flex-wrap items-center gap-tight border-t border-border bg-card px-4 py-2 text-sm">
      <span role="status" className="shrink-0">
        {t('{{count}} selected', { count: selectedCount })}
      </span>
      {otherPagesCount > 0 && (
        <span className="shrink-0 text-xs text-muted-foreground">
          {t('{{count}} on other pages', { count: otherPagesCount })}
        </span>
      )}
      {total > selectedCount && (
        <Tooltip>
          <button
            type="button"
            className={cn(controlQuietButton, 'h-7 px-2 text-xs')}
            disabled={disabled}
            aria-busy={selectingAll || undefined}
            onClick={onSelectAll}
          >
            {t('Select all {{count}} results', { count: total })}
          </button>
        </Tooltip>
      )}
      <span className="ml-auto flex flex-wrap items-center gap-tight">
        <MenuButton label={t('Change kind')} entries={kindEntries} className={controlButton} disabled={disabled}>
          {t('Change kind')}
        </MenuButton>
        <MenuButton label={t('Move to course')} entries={courseEntries} className={controlButton} disabled={disabled}>
          {t('Move to course')}
        </MenuButton>
        <Tooltip>
          <button type="button" className={controlButton} disabled={disabled} onClick={onExport}>
            {t('Export selected')}
          </button>
        </Tooltip>
        <Tooltip>
          <button type="button" className={controlDangerButton} disabled={disabled} onClick={onDelete}>
            {t('Delete selected')}
          </button>
        </Tooltip>
        <Tooltip>
          <button type="button" className={controlQuietButton} onClick={onDone}>
            {t('Done selecting')}
          </button>
        </Tooltip>
      </span>
    </div>
  )
}
