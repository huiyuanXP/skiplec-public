import { useTranslation } from 'react-i18next'
import { controlBandButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import {
  DEFAULT_PAPER_READER_FONT_SIZE,
  MAX_PAPER_READER_FONT_SIZE,
  MIN_PAPER_READER_FONT_SIZE,
} from '@/lib/paperReaderFontSize'
import { cn } from '@/lib/utils'

interface PaperReaderFontSizeControlProps {
  fontSize: number
  onDecrease: () => void
  onIncrease: () => void
  onReset: () => void
}

export function PaperReaderFontSizeControl({
  fontSize,
  onDecrease,
  onIncrease,
  onReset,
}: PaperReaderFontSizeControlProps): JSX.Element {
  const { t } = useTranslation()
  const canDecrease = fontSize > MIN_PAPER_READER_FONT_SIZE
  const canIncrease = fontSize < MAX_PAPER_READER_FONT_SIZE
  const isDefault = fontSize === DEFAULT_PAPER_READER_FONT_SIZE
  const resetLabel = t(isDefault ? 'Font size {{size}}px (default)' : 'Reset font size to {{size}}px', {
    size: DEFAULT_PAPER_READER_FONT_SIZE,
  })

  return (
    <div
      role="group"
      aria-label={t('Reading font size')}
      data-testid="paper-reader-font-size-control"
      className="flex items-center gap-0.5"
    >
      <Tooltip>
        <button
          type="button"
          onClick={onDecrease}
          disabled={!canDecrease}
          aria-label={t('Decrease font size')}
          className={cn(controlBandButton, 'h-7 w-auto px-1.5 text-xs font-medium tracking-tight')}
        >
          A-
        </button>
      </Tooltip>
      <Tooltip>
        <button
          type="button"
          onClick={onReset}
          disabled={isDefault}
          aria-label={resetLabel}
          className={cn(
            controlBandButton,
            'h-7 w-auto min-w-[2.5rem] px-1.5 text-xs tabular-nums',
            isDefault && 'disabled:opacity-75',
          )}
        >
          {fontSize}px
        </button>
      </Tooltip>
      <Tooltip>
        <button
          type="button"
          onClick={onIncrease}
          disabled={!canIncrease}
          aria-label={t('Increase font size')}
          className={cn(controlBandButton, 'h-7 w-auto px-1.5 text-xs font-medium tracking-tight')}
        >
          A+
        </button>
      </Tooltip>
    </div>
  )
}
