import { useCallback, useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { controlIconButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'

interface ModalFrameProps {
  title: string
  onClose: () => void
  /** Blocks closing (overlay, Escape, close button) while a request is in flight. */
  busy?: boolean
  /** While busy, Escape and X can cancel the request and leave the dialog open. */
  onCancel?: () => void
  /** Leading control in the title row, such as a back button for a reading view. */
  leading?: ReactNode
  /** Trailing controls in the title row, before the close button. */
  actions?: ReactNode
  className?: string
  children: ReactNode
  footer?: ReactNode
}

const openDialogs: { dialog: HTMLElement; opener: Element | null }[] = []

function trapTab(dialog: HTMLElement, event: KeyboardEvent): void {
  const controls = Array.from(dialog.querySelectorAll<HTMLElement>(
    'a[href], button, textarea, input, select, [tabindex], [contenteditable="true"]',
  )).filter((control) =>
    control.tabIndex >= 0 &&
    !control.matches(':disabled, input[type="hidden"]') &&
    !control.closest('[hidden], [inert], .hidden') &&
    control.checkVisibility?.({ visibilityProperty: true }) !== false,
  )
  const active = document.activeElement
  const edge = event.shiftKey ? controls[0] : controls.at(-1)
  if (active !== edge && controls.some((control) => control === active)) return
  event.preventDefault()
  const next = event.shiftKey ? controls.at(-1) : controls[0]
  ;(next ?? dialog).focus()
}

export function ModalFrame({
  title,
  onClose,
  busy = false,
  onCancel,
  leading,
  actions,
  className,
  children,
  footer,
}: ModalFrameProps): JSX.Element {
  const { t } = useTranslation()
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  // React runs child autoFocus before the parent's layout effects.
  const openerRef = useRef(document.activeElement)

  useLayoutEffect(() => {
    const dialog = dialogRef.current!
    // A map editor can replace its parent dialog in the same commit.
    const previous = openDialogs.at(-1)
    if (previous && !previous.dialog.isConnected) openerRef.current = previous.opener
    if (!dialog.contains(document.activeElement)) dialog.focus()
  }, [])

  useEffect(() => {
    const dialog = dialogRef.current!
    const opener = openerRef.current
    const entry = { dialog, opener }
    const taggedOpener = opener instanceof HTMLElement && opener !== document.body ? opener : null
    taggedOpener?.setAttribute('data-dialog-opener', '')
    openDialogs.push(entry)
    // Children can finish requests and remove or disable a focused control independently.
    const observer = new MutationObserver(() => {
      const active = document.activeElement
      if (openDialogs.at(-1) !== entry) return
      if (active === document.body || (dialog.contains(active) && active?.matches(':disabled'))) dialog.focus()
    })
    observer.observe(dialog, { subtree: true, childList: true, attributeFilter: ['disabled'] })
    return () => {
      observer.disconnect()
      const wasTop = openDialogs.at(-1) === entry
      openDialogs.splice(openDialogs.indexOf(entry), 1)
      try {
        if (!wasTop || dialog.isConnected || document.activeElement !== document.body) return
        if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
        if (document.activeElement === document.body) openDialogs.at(-1)?.dialog.focus()
      } finally {
        taggedOpener?.removeAttribute('data-dialog-opener')
      }
    }
  }, [])

  const dismiss = busy ? onCancel : onClose
  const handleKey = useCallback((event: KeyboardEvent) => {
    const dialog = dialogRef.current
    if (!dialog || openDialogs.at(-1)?.dialog !== dialog || event.defaultPrevented || event.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      dismiss?.()
    } else if (event.key === 'Tab') {
      trapTab(dialog, event)
    }
  }, [dismiss])

  useEffect(() => {
    // Focus can briefly fall outside while the browser removes the active control.
    function handleOutsideKey(event: KeyboardEvent): void {
      if (!dialogRef.current?.contains(event.target as Node)) handleKey(event)
    }
    document.addEventListener('keydown', handleOutsideKey)
    return () => document.removeEventListener('keydown', handleOutsideKey)
  }, [handleKey])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div
        role="presentation"
        className="absolute inset-0 bg-black/50"
        onMouseDown={busy && onCancel ? (event) => event.preventDefault() : undefined}
        onClick={busy ? undefined : onClose}
      />
      <Card
        ref={dialogRef}
        variant="outline"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={(event) => handleKey(event.nativeEvent)}
        className={cn('relative mx-4 flex max-h-[90vh] w-full min-w-0 max-w-lg flex-col p-6 shadow-lg outline-none', className)}
      >
        <Tooltip>
          <button
            type="button"
            onClick={dismiss}
            disabled={!dismiss}
            aria-label={t(busy && onCancel ? 'Cancel' : 'Close')}
            className={`${controlIconButton} absolute right-4 top-4`}
          >
            <X aria-hidden="true" />
          </button>
        </Tooltip>
        {/* Title-row controls line up with the close button, which sits closer to the edge than the content. */}
        <div className={cn('flex min-w-0 items-center gap-2', (leading || actions) && 'sm:-mt-2')}>
          {leading}
          <h3
            id={titleId}
            className={cn(
              'min-w-0 flex-1 font-serif text-lg font-medium text-foreground [overflow-wrap:anywhere]',
              !actions && 'pr-10',
            )}
          >
            {title}
          </h3>
          {actions && <div className="flex shrink-0 items-center gap-2 pr-10 sm:pr-8">{actions}</div>}
        </div>
        {/* The scroll area clips focus rings, so it reaches slightly past the content on every side. */}
        <div className="-mx-1 mt-3 min-h-0 flex-1 overflow-y-auto p-1 [overflow-wrap:anywhere]">{children}</div>
        {footer && <div className="mt-6 flex justify-end gap-3">{footer}</div>}
      </Card>
    </div>
  )
}
