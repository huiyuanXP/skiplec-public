import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '../../lib/providerErrors'
import { Eraser, X } from 'lucide-react'
import { HighlightColorSwatches } from '../../components/HighlightColorPicker'
import { controlButton, controlIconButton } from '../../components/ui/controls'
import { Tooltip } from '../../components/ui/Tooltip'
import type { HighlightColor } from '../../lib/highlightColors'
import { cn } from '../../lib/utils'

const POPOVER_WIDTH = 224
const VIEWPORT_MARGIN = 12
const ANCHOR_GAP = 8

interface NoteHighlightPopoverProps {
  color: HighlightColor
  anchor: DOMRect
  onRecolor: (color: HighlightColor) => Promise<void>
  onDelete: () => Promise<void>
  onClose: () => void
  /** Focus target captured before the popover moved focus into its swatches. */
  returnFocus?: HTMLElement | null
}

/** Small card for an existing note highlight: recolor or remove it. */
export function NoteHighlightPopover({
  color,
  anchor,
  onRecolor,
  onDelete,
  onClose,
  returnFocus,
}: NoteHighlightPopoverProps): JSX.Element {
  const { t } = useTranslation()
  const cardRef = useRef<HTMLDivElement>(null)
  const fallbackFocusRef = useRef<HTMLElement | null>(null)
  const capturedFocusRef = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useLayoutEffect(() => {
    if (capturedFocusRef.current) return
    capturedFocusRef.current = true
    if (returnFocus === undefined) {
      const current = document.activeElement
      fallbackFocusRef.current = current instanceof HTMLElement ? current : null
    }
  }, [returnFocus])

  const close = useCallback(() => {
    const focus = returnFocus === undefined ? fallbackFocusRef.current : returnFocus
    onClose()
    if (focus?.isConnected && typeof focus.focus === 'function') focus.focus()
  }, [onClose, returnFocus])
  const maxHeight = window.innerHeight - 2 * VIEWPORT_MARGIN
  const [top, setTop] = useState(anchor.bottom + ANCHOR_GAP)

  useLayoutEffect(() => {
    const height = Math.min(cardRef.current?.offsetHeight ?? 0, maxHeight)
    const lowest = window.innerHeight - VIEWPORT_MARGIN - height
    const below = anchor.bottom + ANCHOR_GAP
    const above = anchor.top - ANCHOR_GAP - height
    setTop(below <= lowest ? below : above >= VIEWPORT_MARGIN ? above : Math.max(VIEWPORT_MARGIN, lowest))
  }, [anchor, error, maxHeight])

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      close()
    }
    const handlePointerDown = (event: PointerEvent) => {
      if (!cardRef.current?.contains(event.target as Node)) close()
    }
    document.addEventListener('keydown', handleKey)
    document.addEventListener('pointerdown', handlePointerDown)
    return () => {
      document.removeEventListener('keydown', handleKey)
      document.removeEventListener('pointerdown', handlePointerDown)
    }
  }, [close])

  const choose = async (next: HighlightColor) => {
    if (busy || next === color) return
    setBusy(true)
    setError(null)
    try {
      await onRecolor(next)
      setBusy(false)
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : t('Failed to update highlight'))
      setBusy(false)
    }
  }

  const remove = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await onDelete()
      close()
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : t('Failed to delete highlight'))
      setBusy(false)
    }
  }

  const left = Math.min(
    Math.max(anchor.left, VIEWPORT_MARGIN),
    Math.max(VIEWPORT_MARGIN, window.innerWidth - POPOVER_WIDTH - VIEWPORT_MARGIN),
  )

  return (
    <div
      ref={cardRef}
      role="dialog"
      aria-label={t('Note highlight')}
      className="fixed z-[70] space-y-2 overflow-y-auto rounded-xl bg-popover p-2.5 text-popover-foreground shadow-lg ring-1 ring-border"
      style={{ top, left, width: POPOVER_WIDTH, maxHeight }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">{t('Highlight')}</span>
        <Tooltip>
          <button type="button" aria-label={t('Close')} onClick={close} className={cn(controlIconButton, 'size-6')}>
            <X className="size-3.5" />
          </button>
        </Tooltip>
      </div>
      <HighlightColorSwatches
        ariaLabel={t('Highlight colors')}
        selected={color}
        busy={busy}
        autoFocus
        onPick={(next) => void choose(next)}
        onEscape={close}
        className="justify-between"
      />
      <button
        type="button"
        aria-disabled={busy || undefined}
        aria-busy={busy || undefined}
        onClick={() => void remove()}
        className={cn(
          controlButton,
          'w-full justify-start text-destructive aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
        )}
      >
        <Eraser aria-hidden="true" />
        {t('Remove highlight')}
      </button>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {explainError(error, t)}
        </p>
      )}
    </div>
  )
}
