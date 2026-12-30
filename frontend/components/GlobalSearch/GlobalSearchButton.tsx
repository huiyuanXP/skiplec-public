import { useTranslation } from 'react-i18next'
import { Search } from 'lucide-react'
import { cn } from '@/lib/utils'
import { controlBandButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'

/** The title-row magnifier that opens the shared search dialog. */
export function GlobalSearchButton({
  open,
  onClick,
  className,
}: {
  open: boolean
  onClick: () => void
  className?: string
}): JSX.Element {
  const { t } = useTranslation()
  return (
    <Tooltip shortcut="⌘/Ctrl+K">
      <button
        type="button"
        onClick={onClick}
        className={cn(
          controlBandButton,
          '[@media(pointer:coarse)]:min-h-10 [@media(pointer:coarse)]:min-w-10',
          className,
        )}
        aria-label={t('Search')}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <Search aria-hidden="true" />
      </button>
    </Tooltip>
  )
}
