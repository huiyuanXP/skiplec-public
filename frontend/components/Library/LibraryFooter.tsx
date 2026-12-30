import { useTranslation } from 'react-i18next'
import { MoreHorizontal, Trash } from 'lucide-react'
import { MenuButton, type MenuEntry } from '@/components/ui/Menu'
import { controlBandButton, controlPrimaryButton, controlQuietButton, panelFooter } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import type { LibraryPrimaryAction } from './types'

interface LibraryFooterProps {
  selecting: boolean
  selectedCount: number
  hiddenCount: number
  selectionEntries: readonly MenuEntry[]
  primary: LibraryPrimaryAction
  onOpenTrash?: () => void
  onDone: () => void
}

export function LibraryFooter({
  selecting,
  selectedCount,
  hiddenCount,
  selectionEntries,
  primary,
  onOpenTrash,
  onDone,
}: LibraryFooterProps): JSX.Element {
  const { t } = useTranslation()

  if (selecting) {
    const summary =
      hiddenCount > 0
        ? t('{{count}} selected, {{hidden}} hidden', { count: selectedCount, hidden: hiddenCount })
        : t('{{count}} selected', { count: selectedCount })
    return (
      <div data-library-footer="" data-band="side" className={panelFooter}>
        <span className="min-w-0 flex-1 truncate pl-1 text-sm" role="status">
          {summary}
        </span>
        <MenuButton
          label={t('Actions for selected items')}
          menuLabel={t('Actions for selected items')}
          entries={selectionEntries}
          className={cn(controlBandButton, '[@media(pointer:coarse)]:size-10')}
        >
          <MoreHorizontal aria-hidden="true" />
        </MenuButton>
        <button type="button" onClick={onDone} className={cn(controlQuietButton, 'h-8')}>
          {t('Done')}
        </button>
      </div>
    )
  }

  return (
    <div data-library-footer="" data-band="side" className={panelFooter}>
      <button
        type="button"
        data-onboarding={primary.onboarding}
        onClick={primary.onSelect}
        className={cn(controlPrimaryButton, 'h-9 min-w-0 flex-1')}
      >
        {primary.icon}
        <span className="truncate">{primary.label}</span>
      </button>
      {onOpenTrash && (
        <Tooltip>
          <button
            type="button"
            onClick={onOpenTrash}
            aria-label={t('Trash')}
            className={cn(controlBandButton, '[@media(pointer:coarse)]:size-10')}
          >
            <Trash aria-hidden="true" />
          </button>
        </Tooltip>
      )}
    </div>
  )
}
