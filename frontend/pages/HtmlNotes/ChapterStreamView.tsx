import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { controlButton } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import { ChapterCard, GeneratingDots, StatusIcon } from '@/components/ChapterCard'
import type { OutlineDoc, OutlineFallback } from '../../services/api'
import type { ChapterStreamState } from '../../types'
import { OutlineEditor } from './OutlineEditor'
import { contentLabel } from '@/lib/contentLabel'

const numberFormat = new Intl.NumberFormat('en-US')

const STAGE_LABEL_KEYS: Record<NonNullable<ChapterStreamState['stage']>, string> = {
  merge: 'Merging chapters…',
  repair: 'Checking rendering…',
}

/** A paused generation: the outline to edit, and what happens when the user starts generating. */
export interface ChapterStreamReview {
  outline: OutlineDoc
  /** Unsubmitted editor edits stored on the generating note. */
  draft?: OutlineDoc
  onDraftChange?: (draft: OutlineDoc) => void
  onSubmit: (outline: OutlineDoc) => void
  /** The server's refusal of the last submit. */
  error?: string
  submitting?: boolean
  fallback?: OutlineFallback | null
  onRetry?: () => void
  retrying?: boolean
  retryError?: string
  retryErrorCode?: string
}

type ChapterStreamViewProps =
  | {
      chapterStream: ChapterStreamState
      /** True while the note stream is running. */
      active: boolean
      review?: undefined
    }
  | { review: ChapterStreamReview; chapterStream?: undefined; active?: undefined }

/**
 * Chaptered note view. While a generation waits for the outline review it is the editable outline; otherwise
 * the live view of the stream: the outline on top, then one collapsible typewriter card per chapter with its
 * own char counter.
 */
export function ChapterStreamView(props: ChapterStreamViewProps): JSX.Element {
  if (props.review) return <OutlineEditor {...props.review} />
  return <ChapterStreamCards chapterStream={props.chapterStream} active={props.active} />
}

function ChapterStreamCards({
  chapterStream,
  active,
}: {
  chapterStream: ChapterStreamState
  active: boolean
}): JSX.Element {
  const { t } = useTranslation()
  const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(() => new Set())
  const { chapters } = chapterStream

  // Stable callbacks keep memoized cards from re-rendering when only another chapter's text changed.
  const chapterIdsRef = useRef<number[]>([])
  chapterIdsRef.current = chapters.map((c) => c.id)

  const toggle = useCallback(
    (id: number) =>
      setCollapsed((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      }),
    [],
  )

  const focus = useCallback(
    (id: number) => setCollapsed(new Set(chapterIdsRef.current.filter((cid) => cid !== id))),
    [],
  )

  return (
    <div className="space-y-5">
      <div>
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 {...contentLabel(chapterStream.lectureTitle)} className="font-serif text-base font-medium">
            {chapterStream.lectureTitle}
          </h3>
          {collapsed.size > 0 && (
            <button
              type="button"
              onClick={() => setCollapsed(new Set())}
              className={cn(controlButton, 'h-7 px-2 text-xs')}
            >
              {t('Expand all')}
            </button>
          )}
        </div>
        <ol aria-label={t('Outline')} className="space-y-1">
          {chapters.map((chapter, index) => (
            <li key={chapter.id} className="flex items-center gap-2 text-sm">
              <span className="w-5 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{index + 1}.</span>
              <span {...contentLabel(chapter.title)} className="min-w-0 flex-1 truncate">
                {chapter.title}
              </span>
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {numberFormat.format(chapter.chars)}
              </span>
              <StatusIcon status={chapter.status} active={active} />
            </li>
          ))}
        </ol>
        {active && chapterStream.stage && (
          <p className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
            <span>{t(STAGE_LABEL_KEYS[chapterStream.stage])}</span>
            <GeneratingDots />
          </p>
        )}
      </div>

      {chapters.map((chapter) => (
        <ChapterCard
          key={chapter.id}
          chapter={chapter}
          active={active}
          collapsed={collapsed.has(chapter.id)}
          onToggle={toggle}
          onFocus={focus}
        />
      ))}
    </div>
  )
}
