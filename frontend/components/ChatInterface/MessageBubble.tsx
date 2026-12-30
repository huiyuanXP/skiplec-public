import { ContentText } from '@/components/ContentText'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import ReactMarkdown, { type Options as MarkdownOptions } from 'react-markdown'
import remarkMath from 'remark-math'
import remarkGfm from 'remark-gfm'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import { File, FileText, Image, OctagonX, Quote, RotateCcw, ThumbsDown, ThumbsUp } from 'lucide-react'
import { controlChip, controlField, controlIconButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { contentLabel } from '@/lib/contentLabel'
import { contentLanguage } from '@/lib/contentLanguage'
import { rehypeBlockLanguages } from '@/lib/rehypeBlockLanguages'
import type { ChatAgentStep, ChatAttachment, UsedSource } from '../../services/api'
import type { ChatFeedbackRating, ChatMessageFeedback, ChatTokenUsage } from '../../types'
import { formatTokenAmount } from '../../lib/tokenUsage'
import { AgentStepTrail } from './AgentStepTrail'
import { BranchNavigator, type BranchNavigation } from './BranchNavigator'
import { CopyButton } from './CopyButton'
import {
  PROSE_CLASSES,
  markdownComponents,
  preprocessLatex,
  transformCitationSpansToMarkdown,
  transformSourceMarkersToMarkdown,
} from './markdownComponents'

const remarkPlugins = [remarkGfm, remarkMath]

export interface MessageBubbleProps {
  role: 'user' | 'assistant'
  content: string
  quotedText?: string
  /** Files attached to this user message. */
  attachments?: ReadonlyArray<ChatAttachment>
  /** Notes, courses and attachments the server drew context from for this assistant reply. */
  sources?: ReadonlyArray<UsedSource>
  /** Some source content was trimmed to fit the context budget. */
  truncated?: boolean
  /** The output limit cut this assistant reply short. */
  outputTruncated?: boolean
  isStreaming?: boolean
  steps?: ReadonlyArray<ChatAgentStep>
  /** `stopped` marks a reply the reader cut short; `failed` marks one that broke off with `error`. */
  status?: 'stopped' | 'failed'
  error?: string
  /** Offered under a stopped or failed reply; resends the question it answers. */
  onRetry?: () => void
  /** Offered on the latest assistant reply; asks the same question again as a sibling branch. */
  onRegenerate?: () => void
  /** Offered on a sent question; puts its text back in the composer to resend as a sibling branch. */
  onEdit?: () => void
  /** Sibling navigation when this message shares its parent with other messages. */
  branch?: BranchNavigation
  /** The reader's like or dislike of this assistant reply. */
  feedback?: ChatMessageFeedback
  /** Token usage of this assistant reply. */
  usage?: ChatTokenUsage
  /** Offered on a finished assistant answer; stores a rating, updates its reason, or clears it (`null`). */
  onFeedback?: (rating: ChatFeedbackRating | null, reason?: string) => void
  /** Note markdown of the paragraph this answer rewrites; lets the reader apply it as an edit. */
  rewriteOf?: string
  /** Shown on finished answers; receives the answer text. */
  onInsertIntoNote?: (content: string) => void
  /** Shown on finished rewrite answers; receives the original paragraph and the answer text. */
  onApplyAsEdit?: (original: string, content: string) => void
}

/** Memoized so streaming a reply re-renders only the live bubble, not the history. */
export const MessageBubble = memo(function MessageBubble({
  role,
  content,
  quotedText,
  attachments,
  sources,
  truncated,
  outputTruncated,
  isStreaming,
  steps,
  status,
  error,
  onRetry,
  onRegenerate,
  onEdit,
  branch,
  feedback,
  onFeedback,
  usage,
  rewriteOf,
  onInsertIntoNote,
  onApplyAsEdit,
}: MessageBubbleProps): JSX.Element {
  const { t } = useTranslation()
  const isUser = role === 'user'
  const [reasonDraft, setReasonDraft] = useState(feedback?.reason ?? '')
  useEffect(() => {
    setReasonDraft(feedback?.reason ?? '')
  }, [feedback?.rating, feedback?.reason])
  const submitReason = useCallback(() => {
    if (!feedback || !onFeedback) return
    const value = reasonDraft.trim()
    if (value === (feedback.reason ?? '')) return
    onFeedback(feedback.rating, value || undefined)
  }, [feedback, onFeedback, reasonDraft])
  const [showTooltip, setShowTooltip] = useState(false)
  const [tooltipPosition, setTooltipPosition] = useState<{ top: number; left: number } | null>(null)
  const quoteIconRef = useRef<HTMLDivElement>(null)

  const processedContent = useMemo(() => {
    if (role !== 'assistant') return content
    return transformSourceMarkersToMarkdown(transformCitationSpansToMarkdown(preprocessLatex(content)))
  }, [content, role])

  const language = useMemo(() => contentLanguage(content), [content])
  const rehypePlugins = useMemo<MarkdownOptions['rehypePlugins']>(
    () => [[rehypeBlockLanguages, language], rehypeKatex],
    [language],
  )

  const hideTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showPopup = useCallback(() => {
    if (hideTimeoutRef.current) {
      clearTimeout(hideTimeoutRef.current)
      hideTimeoutRef.current = null
    }
    if (quoteIconRef.current) {
      const rect = quoteIconRef.current.getBoundingClientRect()
      setTooltipPosition({
        top: rect.bottom + 4,
        left: isUser ? rect.right - 256 : rect.left,
      })
    }
    setShowTooltip(true)
  }, [isUser])

  const hidePopup = useCallback(() => {
    // Small delay so the mouse can travel from icon to popup without closing
    hideTimeoutRef.current = setTimeout(() => setShowTooltip(false), 150)
  }, [])

  return (
    <div className={cn('flex', isUser && 'justify-end')}>
      <div className={cn('flex max-w-[85%] flex-col gap-2', isUser && 'items-end')}>
        {steps && steps.length > 0 && <AgentStepTrail steps={steps} live={isStreaming} />}
        {attachments && attachments.length > 0 && (
          <ul
            className="flex max-w-full flex-wrap justify-end gap-1.5"
            aria-label={t('Attachments')}
            data-testid="message-attachments"
          >
            {attachments.map((attachment) => {
              const Icon = attachment.kind === 'image' ? Image : attachment.kind === 'pdf' ? FileText : File
              return (
                <li
                  key={attachment.id}
                  data-testid="message-attachment"
                  className="inline-flex max-w-[220px] items-center gap-1.5 rounded-md bg-foreground/[0.06] px-2 py-1 text-xs text-foreground/80 ring-1 ring-inset ring-foreground/10"
                >
                  <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                  <span {...contentLabel(attachment.name)} className="truncate">
                    {attachment.name}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
        {content && (
          <div className="relative">
            {quotedText && (
              <div
                ref={quoteIconRef}
                className={cn('absolute -top-1', isUser ? '-left-5' : '-right-5')}
                onMouseEnter={showPopup}
                onMouseLeave={hidePopup}
              >
                <div className="cursor-help rounded-full bg-foreground/10 p-0.5 text-muted-foreground transition-colors hover:bg-foreground/15">
                  <Quote className="size-2.5" />
                </div>
              </div>
            )}
            {showTooltip && quotedText && tooltipPosition && (
              <div
                className="fixed w-64 max-w-xs"
                style={{
                  top: tooltipPosition.top,
                  left: Math.max(8, tooltipPosition.left),
                  zIndex: 99999,
                }}
                onMouseEnter={showPopup}
                onMouseLeave={hidePopup}
              >
                <div className="rounded-xl bg-popover p-3 text-popover-foreground shadow-xl ring-1 ring-border">
                  <p className="mb-1 text-xs font-medium text-muted-foreground">{t('Referenced context')}</p>
                  <p
                    {...contentLabel(quotedText)}
                    className="max-h-40 overflow-y-auto whitespace-pre-wrap text-xs text-muted-foreground/70 select-text"
                  >
                    <ContentText text={quotedText} />
                  </p>
                </div>
              </div>
            )}
            <div
              lang={language}
              className={cn(
                'rounded-2xl px-4 py-3 text-sm',
                isUser
                  ? 'rounded-tr-sm bg-foreground text-background'
                  : 'rounded-tl-sm bg-foreground/[0.04] text-foreground ring-1 ring-inset ring-border',
              )}
            >
              {role === 'assistant' ? (
                <div className={PROSE_CLASSES}>
                  <ReactMarkdown
                    remarkPlugins={remarkPlugins}
                    rehypePlugins={rehypePlugins}
                    components={markdownComponents}
                  >
                    {processedContent}
                  </ReactMarkdown>
                  {isStreaming && <span className="ml-1 inline-block h-4 w-0.5 animate-pulse bg-foreground/30" />}
                </div>
              ) : (
                <div lang={language} className="whitespace-pre-wrap break-words">
                  <ContentText text={content} />
                </div>
              )}
            </div>
          </div>
        )}
        {!isStreaming && !isUser && sources && sources.length > 0 && (
          <div className="flex max-w-full flex-wrap items-center gap-1.5" data-testid="message-sources">
            <span className="text-[10px] font-medium text-muted-foreground">{t('Sources')}</span>
            {sources.map((source) => (
              <span
                key={`${source.kind}-${source.id}`}
                data-testid="message-source"
                className="inline-flex max-w-[220px] items-center rounded-md bg-foreground/[0.06] px-1.5 py-0.5 text-[11px] text-foreground/80 ring-1 ring-inset ring-foreground/10"
              >
                <span {...contentLabel(source.label || source.id)} className="truncate">
                  {source.label || source.id}
                </span>
                {source.truncated && (
                  <span className="ml-1 shrink-0 text-muted-foreground">{t('(truncated)')}</span>
                )}
              </span>
            ))}
          </div>
        )}
        {!isStreaming && !isUser && truncated && (
          <p className="text-[10px] text-muted-foreground" role="status" data-testid="message-truncated">
            {t('Some source content was truncated.')}
          </p>
        )}
        {!isStreaming && !isUser && outputTruncated && (
          <p className="text-[10px] text-muted-foreground" role="status" data-testid="message-output-truncated">
            {t('The output reached its limit, so this answer is incomplete.')}
          </p>
        )}
        {!isStreaming && !isUser && usage && (
          <p className="text-[10px] text-muted-foreground" data-testid="message-usage">
            {t('Token usage: {{prompt}} prompt, {{completion}} completion', {
              prompt: formatTokenAmount(usage.promptTokens),
              completion: formatTokenAmount(usage.completionTokens),
            })}
          </p>
        )}
        {status && !isStreaming && (
          <p
            role="status"
            className={cn(
              'flex items-center gap-1.5 text-xs',
              status === 'failed' ? 'text-destructive' : 'text-muted-foreground',
            )}
          >
            <OctagonX className="size-3.5 shrink-0" aria-hidden="true" />
            {status === 'stopped' ? t('Stopped') : explainError(error ?? '', t)}
          </p>
        )}
        {!isStreaming && branch && branch.count > 1 && <BranchNavigator {...branch} />}
        {!isStreaming && (content || (status && onRetry)) && (
          <div className="flex flex-wrap items-center gap-2">
            {content && !isUser && rewriteOf && onApplyAsEdit && (
              <button type="button" className={controlChip} onClick={() => onApplyAsEdit(rewriteOf, content)}>
                {t('Apply as edit')}
              </button>
            )}
            {content && !isUser && onInsertIntoNote && (
              <button type="button" className={controlChip} onClick={() => onInsertIntoNote(content)}>
                {t('Insert into note')}
              </button>
            )}
            {content && isUser && onEdit && (
              <button type="button" className={controlChip} onClick={onEdit}>
                {t('Edit')}
              </button>
            )}
            {status && onRetry && (
              <button type="button" className={controlChip} onClick={onRetry}>
                <RotateCcw className="size-3" aria-hidden="true" />
                {t('Retry')}
              </button>
            )}
            {content && !isUser && onRegenerate && (
              <button type="button" className={controlChip} onClick={onRegenerate}>
                <RotateCcw className="size-3" aria-hidden="true" />
                {t('Regenerate')}
              </button>
            )}
            {content && !isUser && onFeedback && (
              <>
                <Tooltip>
                  <button
                    type="button"
                    className={cn(
                      controlIconButton,
                      'size-7 [&_svg]:size-3.5',
                      feedback?.rating === 'up' && 'bg-foreground/10 text-foreground ring-foreground/30',
                    )}
                    aria-label={t('Like this answer')}
                    aria-pressed={feedback?.rating === 'up'}
                    onClick={() => onFeedback(feedback?.rating === 'up' ? null : 'up')}
                  >
                    <ThumbsUp aria-hidden="true" />
                  </button>
                </Tooltip>
                <Tooltip>
                  <button
                    type="button"
                    className={cn(
                      controlIconButton,
                      'size-7 [&_svg]:size-3.5',
                      feedback?.rating === 'down' && 'bg-foreground/10 text-foreground ring-foreground/30',
                    )}
                    aria-label={t('Dislike this answer')}
                    aria-pressed={feedback?.rating === 'down'}
                    onClick={() => onFeedback(feedback?.rating === 'down' ? null : 'down')}
                  >
                    <ThumbsDown aria-hidden="true" />
                  </button>
                </Tooltip>
              </>
            )}
            {content && <CopyButton text={content} />}
          </div>
        )}
        {!isStreaming && content && !isUser && onFeedback && feedback && (
          <input
            type="text"
            value={reasonDraft}
            maxLength={500}
            aria-label={t('Feedback reason (optional)')}
            placeholder={t('Add a reason (optional)')}
            onChange={(event) => setReasonDraft(event.target.value)}
            onBlur={submitReason}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              submitReason()
              event.currentTarget.blur()
            }}
            className={cn(controlField, 'h-8 max-w-xs text-xs')}
            data-testid="feedback-reason"
          />
        )}
      </div>
    </div>
  )
})
