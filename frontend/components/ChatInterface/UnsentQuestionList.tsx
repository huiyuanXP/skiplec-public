import { useTranslation } from 'react-i18next'
import { Quote } from 'lucide-react'
import { controlChip } from '@/components/ui/controls'
import { contentLabel } from '@/lib/contentLabel'

export interface UnsentQuestionItem {
  turnId: string
  text: string
  quote: { html: string; text: string } | null
  attachments: ReadonlyArray<{ id: string; name: string }>
  sending: boolean
}

interface UnsentQuestionListProps {
  items: ReadonlyArray<UnsentQuestionItem>
  disabled?: boolean
  onRestore: (turnId: string) => void
  onDiscard: (turnId: string) => void
}

/** Opening of the question that tells rows and their buttons apart in narrow panels. */
function openingLabel(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > 24 ? `${collapsed.slice(0, 24)}…` : collapsed
}

/** Questions the reader asked that did not reach the chat; each can go back into the input or be discarded. */
export function UnsentQuestionList({
  items,
  disabled = false,
  onRestore,
  onDiscard,
}: UnsentQuestionListProps): JSX.Element | null {
  const { t } = useTranslation()
  if (!items.length) return null

  return (
    <div role="region" aria-label={t('Unsent questions')} className="min-w-0">
      {items.map((item) => {
        const opening = openingLabel(item.text)
        const withOpening = (label: string) => (opening ? `${label}: ${opening}` : label)
        return (
          <div
            key={item.turnId}
            data-testid="unsent-question"
            className="mb-2 min-w-0 rounded-lg bg-foreground/[0.04] px-3 py-2 text-xs text-foreground ring-1 ring-inset ring-border"
          >
            <p className="font-medium">
              {item.sending ? t('Sending this question…') : t('This question was not sent.')}
            </p>
            <p
              {...contentLabel(item.text)}
              title={item.text}
              className="mt-1 line-clamp-2 break-words text-foreground/80"
            >
              {item.text}
            </p>
            {item.quote && (
              <div className="mt-1 flex min-w-0 items-center gap-1 text-muted-foreground">
                <Quote className="size-3 shrink-0" aria-hidden="true" />
                <span className="shrink-0">{t('Quote')}</span>
                <span
                  {...contentLabel(item.quote.text)}
                  title={item.quote.text}
                  className="min-w-0 truncate"
                >
                  {item.quote.text}
                </span>
              </div>
            )}
            {item.attachments.length > 0 && (
              <ul aria-label={t('Attachments')} className="mt-1 flex min-w-0 flex-wrap gap-1">
                {item.attachments.map((attachment) => (
                  <li
                    key={attachment.id}
                    {...contentLabel(attachment.name)}
                    title={attachment.name}
                    className="max-w-full truncate rounded bg-foreground/[0.06] px-1.5 py-0.5 text-foreground/80"
                  >
                    {attachment.name}
                  </li>
                ))}
              </ul>
            )}
            {!item.sending && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  className={controlChip}
                  aria-label={withOpening(t('Put back in the input'))}
                  disabled={disabled}
                  onClick={() => onRestore(item.turnId)}
                >
                  {t('Put back in the input')}
                </button>
                <button
                  type="button"
                  className={controlChip}
                  aria-label={withOpening(t('Discard'))}
                  disabled={disabled}
                  onClick={() => onDiscard(item.turnId)}
                >
                  {t('Discard')}
                </button>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
