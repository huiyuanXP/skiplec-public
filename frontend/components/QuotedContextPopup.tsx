import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { X, MessageSquareQuote, Send } from 'lucide-react'
import { controlButton, controlIconButton, controlPrimaryButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { contentLabel } from '@/lib/contentLabel'
import { withBundledInlineFonts } from '@/lib/htmlNoteFonts'
import { contentLanguage } from '@/lib/contentLanguage'
import { tagBlockLanguages } from '@/lib/tagBlockLanguages'
import { sanitizeRichHtml } from '../utils/markdownConverter'

export interface QuotedContext {
  /** The HTML content to display in the popup (rendered) */
  html: string
  /** The plain text content to send to the backend */
  text: string
}

interface QuotedContextPopupProps {
  /** The selected context from the note */
  context: QuotedContext
  /** Optional fixed viewport position. Used for selection-anchored popups. */
  position?: { top: number; left: number } | null
  /** Called when the user edits the selected context before confirming. */
  onContextChange?: (context: QuotedContext) => void
  /** Called when user confirms sending the context */
  onConfirm: () => void
  /** Called when user dismisses the popup */
  onDismiss: () => void
}

function textToHtml(text: string): string {
  const wrapper = document.createElement('div')
  wrapper.textContent = text
  return wrapper.innerHTML.replace(/\n/g, '<br />')
}

/**
 * QuotedContextPopup displays selected HTML content from notes
 * above the chat input area. It shows the rendered HTML preview
 * and allows users to confirm or dismiss the selection.
 */
export function QuotedContextPopup({
  context,
  position,
  onContextChange,
  onConfirm,
  onDismiss,
}: QuotedContextPopupProps): JSX.Element {
  const { t } = useTranslation()

  // Sanitize last so the inserted HTML is the sanitizer's direct output; DOMPurify keeps the lang and
  // data-runtime-lang attributes that tagBlockLanguages adds.
  const language = useMemo(() => contentLanguage(context.text), [context.text])
  const sanitizedHtml = useMemo(
    () => sanitizeRichHtml(tagBlockLanguages(withBundledInlineFonts(context.html), language)),
    [context.html, language],
  )
  const isEditable = Boolean(onContextChange)

  return (
    <div
      data-quoted-context-popup="true"
      className={`overflow-hidden rounded-xl bg-popover text-popover-foreground shadow-lg ring-1 ring-border ${
        position ? 'fixed z-[60] w-80 max-w-[calc(100vw-24px)]' : 'mb-3'
      }`}
      style={position ? { top: `${position.top}px`, left: `${position.left}px` } : undefined}
    >
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-border">
        <div className="flex items-center gap-2 text-muted-foreground">
          <MessageSquareQuote className="size-4" />
          <span className="text-xs font-medium">{t('Selected from note')}</span>
        </div>
        <Tooltip>
          <button onClick={onDismiss} className={cn(controlIconButton, 'size-7')} aria-label={t('Dismiss')}>
            <X aria-hidden="true" />
          </button>
        </Tooltip>
      </div>

      {isEditable ? (
        <textarea
          {...contentLabel(context.text)}
          name="quoted-context"
          value={context.text}
          onChange={(event) => {
            const text = event.target.value
            onContextChange?.({ text, html: textToHtml(text) })
          }}
          className="block max-h-40 min-h-24 w-full resize-y bg-card px-3 py-2 text-sm leading-6 text-foreground outline-none ring-1 ring-inset ring-foreground/20 placeholder:text-muted-foreground focus:ring-2 focus:ring-foreground/40"
          aria-label={t('Selected from note')}
        />
      ) : (
        <div
          lang={language}
          className="max-h-32 max-w-none overflow-y-auto px-3 py-2 text-sm prose prose-sm dark:prose-invert prose-p:my-1 prose-headings:my-1"
          dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
        />
      )}

      {/* Footer with action buttons */}
      <div className="flex items-center justify-end gap-2 px-3 py-2 border-t border-border">
        <button onClick={onDismiss} className={controlButton}>
          {t('Cancel')}
        </button>
        <button onClick={onConfirm} className={controlPrimaryButton}>
          <Send />
          {t('Add to chat')}
        </button>
      </div>
    </div>
  )
}
