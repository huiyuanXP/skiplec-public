import { useTranslation } from 'react-i18next'
import { MoreHorizontal } from 'lucide-react'
import { cn } from '@/lib/utils'
import { controlBandButton } from '@/components/ui/controls'
import { MenuButton, type MenuEntry } from '@/components/ui/Menu'

interface OverflowMenuProps {
  items: readonly MenuEntry[]
  /** Accessible name for the trigger and the menu. */
  label?: string
  menuLabel?: string
  className?: string
  triggerClassName?: string
}

/** Icon trigger that folds a panel header's secondary actions into an accessible menu. */
export function OverflowMenu({
  items,
  label,
  menuLabel,
  className,
  triggerClassName,
}: OverflowMenuProps): JSX.Element | null {
  const { t } = useTranslation()

  if (items.length === 0) return null

  const triggerLabel = label ?? t('More actions')

  return (
    <MenuButton
      label={triggerLabel}
      menuLabel={menuLabel}
      entries={items}
      rootClassName={className}
      className={cn(controlBandButton, triggerClassName)}
    >
      <MoreHorizontal aria-hidden="true" />
    </MenuButton>
  )
}
