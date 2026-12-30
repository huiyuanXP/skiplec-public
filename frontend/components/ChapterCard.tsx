import { memo, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import ReactMarkdown, { type Options as MarkdownOptions } from 'react-markdown'
import remarkMath from 'remark-math'
import remarkGfm from 'remark-gfm'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import { AlertTriangle, Check, ChevronDown, Focus } from 'lucide-react'
import { controlButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import type { ChapterStreamChapter } from '../types'
import {
  PROSE_CLASSES,
  markdownComponents,
  preprocessLatex,
  transformSourceMarkersToMarkdown,
} from './ChatInterface/markdownComponents'
import { contentLabel } from '@/lib/contentLabel'
import { contentLanguage } from '@/lib/contentLanguage'
import { rehypeBlockLanguages } from '@/lib/rehypeBlockLanguages'

const remarkPlugins = [remarkGfm, remarkMath]

const numberFormat = new Intl.NumberFormat('en-US')

/** Draft markdown as shown in the card: the card header already carries the `## title`, citations become pills. */
export function draftToDisplayMarkdown(text: string): string {
  const body = text.replace(/^\s*##\s+[^\n]*\n?/, '')
  return transformSourceMarkersToMarkdown(preprocessLatex(body))
}

/** Three pulsing dots; static under prefers-reduced-motion. */
export function GeneratingDots(): JSX.Element {
  return (
    <span className="inline-flex items-center gap-1" aria-hidden="true">
      <span className="size-1.5 rounded-full bg-current animate-pulse motion-reduce:animate-none" />
      <span className="size-1.5 rounded-full bg-current animate-pulse motion-reduce:animate-none [animation-delay:150ms]" />
      <span className="size-1.5 rounded-full bg-current animate-pulse motion-reduce:animate-none [animation-delay:300ms]" />
    </span>
  )
}

export function StatusIcon({
  status,
  active,
}: {
  status: ChapterStreamChapter['status']
  active: boolean
}): JSX.Element {
  if (status === 'done') return <Check className="size-3.5 text-muted-foreground" aria-hidden="true" />
  if (status === 'fallback')
    return <AlertTriangle className="size-3.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
  return (
    <span className="flex size-3.5 items-center justify-center" aria-hidden="true">
      <span
        className={cn(
          'size-1.5 rounded-full',
          active ? 'bg-primary animate-pulse motion-reduce:animate-none' : 'bg-muted-foreground/40',
        )}
      />
    </span>
  )
}

interface ChapterCardProps {
  chapter: ChapterStreamChapter
  /** False once the stream stopped (error or disconnect): drafts stay, generating cues stop. */
  active: boolean
  collapsed: boolean
  onToggle: (id: number) => void
  /** Shows the "Focus on this chapter" button. */
  onFocus?: (id: number) => void
  /** Extra header controls after the status icon. */
  actions?: ReactNode
}

/** One chapter being written: title, char count against its limit, status, and the live typewriter draft. */
export const ChapterCard = memo(function ChapterCard({
  chapter,
  active,
  collapsed,
  onToggle,
  onFocus,
  actions,
}: ChapterCardProps): JSX.Element {
  const { t } = useTranslation()
  const outputRef = useRef<HTMLDivElement>(null)
  const generating = active && chapter.status === 'generating'
  // Writers run a few at a time; a chapter without any text yet is still waiting for a free writer.
  const queued = generating && !chapter.text
  const displayMarkdown = useMemo(() => draftToDisplayMarkdown(chapter.text), [chapter.text])
  const draftLanguage = useMemo(() => contentLanguage(chapter.text), [chapter.text])
  const rehypePlugins = useMemo<MarkdownOptions['rehypePlugins']>(
    () => [[rehypeBlockLanguages, draftLanguage], rehypeKatex],
    [draftLanguage],
  )
  const headingId = `chapter-stream-${chapter.id}`

  // Keep the newest text in view while the chapter is being written.
  useEffect(() => {
    const el = outputRef.current
    if (el && generating && !collapsed) el.scrollTop = el.scrollHeight
  }, [chapter.text, generating, collapsed])

  const count = t('{{current}} / {{max}} chars', {
    current: numberFormat.format(chapter.chars),
    max: numberFormat.format(chapter.maxChars),
  })

  return (
    <section
      aria-labelledby={headingId}
      className={cn(
        'rounded-[var(--radius)] border bg-card',
        chapter.status === 'fallback' ? 'border-amber-500/40' : 'border-border',
      )}
    >
      <div className="flex items-center gap-2 px-4 py-3">
        <Tooltip>
          <button
            type="button"
            onClick={() => onToggle(chapter.id)}
            aria-expanded={!collapsed}
            aria-label={collapsed ? t('Expand chapter') : t('Collapse chapter')}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.06]"
          >
            <ChevronDown className={cn('size-4 transition-transform', collapsed && '-rotate-90')} aria-hidden="true" />
          </button>
        </Tooltip>
        <h4
          id={headingId}
          {...contentLabel(chapter.title)}
          className="min-w-0 flex-1 truncate font-serif text-base font-medium"
        >
          {chapter.title}
        </h4>
        <span
          className={cn(
            'shrink-0 text-xs tabular-nums',
            chapter.status === 'fallback' ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground',
          )}
        >
          {count}
        </span>
        <StatusIcon status={chapter.status} active={active} />
        {onFocus && (
          <button
            type="button"
            onClick={() => onFocus(chapter.id)}
            className={cn(controlButton, 'h-7 shrink-0 px-2 text-xs')}
          >
            <Focus aria-hidden="true" />
            {t('Focus on this chapter')}
          </button>
        )}
        {actions}
      </div>

      {collapsed ? (
        generating && (
          <div
            role="status"
            aria-label={t('Generating…')}
            className="flex items-center gap-2 border-t border-border px-4 py-2 text-xs text-muted-foreground"
          >
            <span>{queued ? t('Queued…') : t('Generating…')}</span>
            {!queued && <GeneratingDots />}
          </div>
        )
      ) : (
        <div
          ref={outputRef}
          className="max-h-80 overflow-y-auto border-t border-border px-4 py-3 text-sm leading-relaxed break-words text-foreground/90"
        >
          {chapter.text && (
            <div lang={draftLanguage} className={cn(PROSE_CLASSES, 'chapter-stream-draft')}>
              <ReactMarkdown
                remarkPlugins={remarkPlugins}
                rehypePlugins={rehypePlugins}
                components={markdownComponents}
              >
                {displayMarkdown}
              </ReactMarkdown>
            </div>
          )}
          {queued && <span className="text-muted-foreground">{t('Queued…')}</span>}
          {generating && !queued && <span className="chapter-stream-caret" aria-hidden="true" />}
          {!chapter.text && !generating && <span className="text-muted-foreground">—</span>}
        </div>
      )}
    </section>
  )
})
