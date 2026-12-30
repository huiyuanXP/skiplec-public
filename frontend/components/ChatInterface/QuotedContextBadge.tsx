import { ContentText } from '@/components/ContentText'
import { useTranslation } from 'react-i18next'
import { Quote, X } from 'lucide-react'
import { controlIconButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { QuotedContext } from '../QuotedContextPopup'
import { contentLanguage } from '@/lib/contentLanguage'

interface QuotedContextBadgeProps {
  confirmedContext: QuotedContext | null
  onClearConfirmedContext: () => void
  onUpdateConfirmedContext?: (context: QuotedContext) => void
  /** Legacy quoted text for backward compatibility */
  quotedText?: string
  /** Legacy callback to clear quoted text */
  onClearQuote?: () => void
  /** Whether there is an active (unconfirmed) quoted context */
  hasQuotedContext: boolean
}

function textToHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br />')
}

export function QuotedContextBadge({
  confirmedContext,
  onClearConfirmedContext,
  onUpdateConfirmedContext,
  quotedText,
  onClearQuote,
  hasQuotedContext,
}: QuotedContextBadgeProps): JSX.Element | null {
  const { t } = useTranslation()

  // Show confirmed context badge (after user clicks "Add to chat")
  if (confirmedContext) {
    return (
      <div className="mb-3 rounded-xl p-3 flex items-start gap-2 ring-1 ring-border bg-card">
        <Quote className="size-4 text-muted-foreground mt-0.5 shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="text-xs font-medium text-foreground mb-1">{t('Context added')}:</p>
          {onUpdateConfirmedContext ? (
            <textarea
              name="quoted-context-badge"
              lang={contentLanguage(confirmedContext.text)}
              value={confirmedContext.text}
              onChange={(event) => {
                const text = event.target.value
                onUpdateConfirmedContext({
                  text,
                  html: textToHtml(text),
                })
              }}
              className="block min-h-16 w-full resize-y rounded-md bg-card px-2 py-1 text-xs leading-5 text-foreground outline-none ring-1 ring-inset ring-foreground/20 focus:ring-2 focus:ring-foreground/40"
              aria-label={t('Context added')}
            />
          ) : (
            <p
              lang={contentLanguage(confirmedContext.text)}
              className="text-xs text-muted-foreground italic line-clamp-2"
            >
              <ContentText text={confirmedContext.text} />
            </p>
          )}
        </div>
        <Tooltip>
          <button
            onClick={onClearConfirmedContext}
            className={cn(controlIconButton, 'size-7')}
            aria-label={t('Dismiss')}
          >
            <X aria-hidden="true" />
          </button>
        </Tooltip>
      </div>
    )
  }

  // Legacy: Show old-style quoted text (for backward compatibility)
  if (quotedText && !hasQuotedContext) {
    return (
      <div className="mb-3 rounded-xl p-3 flex items-start gap-2 ring-1 ring-border bg-card">
        <Quote className="size-4 text-muted-foreground mt-0.5 shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="text-xs font-medium text-foreground mb-1">{t('Quoted from note')}:</p>
          <p lang={contentLanguage(quotedText)} className="text-xs text-muted-foreground italic line-clamp-2">
            <ContentText text={quotedText} />
          </p>
        </div>
        {onClearQuote && (
          <Tooltip>
            <button onClick={onClearQuote} className={cn(controlIconButton, 'size-7')} aria-label={t('Dismiss')}>
              <X aria-hidden="true" />
            </button>
          </Tooltip>
        )}
      </div>
    )
  }

  return null
}
