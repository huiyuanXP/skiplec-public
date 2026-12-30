import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { Tooltip } from '@/components/ui/Tooltip'
import { contentLabel } from '@/lib/contentLabel'

export interface QuestionTick {
  id: string
  /** The user's question, shown in the hover preview. */
  text: string
}

interface QuestionTickRailProps {
  questions: QuestionTick[]
  /** The scrolling list that holds one `[data-question-id="<id>"]` element per question. */
  scrollRef: RefObject<HTMLElement>
  /** Where Alt+Arrow Up/Down is listened for; defaults to the scroll list's parent (the panel). */
  scopeRef?: RefObject<HTMLElement>
  className?: string
}

/** Distance from the list's top within which a question counts as the one being read. */
const READING_LINE_PX = 24
/** After a jump, scroll events from the smooth scroll must not move the marker back. */
const JUMP_SETTLE_MS = 700

/** Elements whose Alt+Arrow keys keep their text-editing meaning. */
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

/**
 * Long-conversation navigation on a panel's edge: a slim tick per user question that opens a
 * preview list on hover or focus; click jumps to the question, Alt/Option+Arrow Up/Down steps
 * to the previous/next one. Shares HeadingRail's look so the two rails read as one family.
 * Used by Chat and available to any panel that lists questions (Vibe Study).
 */
export function QuestionTickRail({
  questions,
  scrollRef,
  scopeRef,
  className,
}: QuestionTickRailProps): JSX.Element | null {
  const { t } = useTranslation()
  const [activeId, setActiveId] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const settleUntilRef = useRef(0)
  const questionsRef = useRef(questions)
  questionsRef.current = questions
  const activeRef = useRef<string | null>(null)
  // Streaming re-creates the list on every token; only a changed set of questions needs a re-read.
  const questionKey = questions.map((question) => question.id).join('|')
  activeRef.current = activeId

  const findElement = useCallback(
    (id: string): HTMLElement | null =>
      scrollRef.current?.querySelector<HTMLElement>(`[data-question-id="${CSS.escape(id)}"]`) ?? null,
    [scrollRef],
  )

  /** The last question whose top has passed the reading line; the first one above all of them. */
  const readActive = useCallback((): string | null => {
    const list = scrollRef.current
    if (!list) return null
    const listTop = list.getBoundingClientRect().top
    let current: string | null = questionsRef.current[0]?.id ?? null
    for (const question of questionsRef.current) {
      const element = findElement(question.id)
      if (element && element.getBoundingClientRect().top - listTop <= READING_LINE_PX) current = question.id
    }
    return current
  }, [scrollRef, findElement])

  // eslint-disable-next-line react-hooks/exhaustive-deps -- questionKey stands for the question list
  useEffect(() => {
    const list = scrollRef.current
    if (!list) return
    setActiveId(readActive())
    let frame = 0
    const onScroll = () => {
      if (Date.now() < settleUntilRef.current) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => setActiveId(readActive()))
    }
    list.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      list.removeEventListener('scroll', onScroll)
    }
  }, [scrollRef, readActive, questionKey])

  const jumpTo = useCallback(
    (id: string) => {
      const element = findElement(id)
      if (!element) return
      settleUntilRef.current = Date.now() + JUMP_SETTLE_MS
      setActiveId(id)
      activeRef.current = id
      element.scrollIntoView({ behavior: 'smooth', block: 'start' })
    },
    [findElement],
  )

  useEffect(() => {
    const scope = scopeRef?.current ?? scrollRef.current?.parentElement
    if (!scope) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
      // While typing, Option+Arrow belongs to the text field (paragraph jumps on macOS).
      if ((event.target as HTMLElement | null)?.closest?.(EDITABLE)) return
      const list = questionsRef.current
      if (list.length < 2) return
      const index = list.findIndex((question) => question.id === activeRef.current)
      const next = event.key === 'ArrowUp' ? index - 1 : index + 1
      event.preventDefault()
      if (next < 0 || next >= list.length) return
      jumpTo(list[next].id)
    }
    scope.addEventListener('keydown', onKeyDown)
    return () => scope.removeEventListener('keydown', onKeyDown)
  }, [scopeRef, scrollRef, jumpTo])

  if (questions.length < 2) return null

  return (
    <nav
      aria-label={t('Question history')}
      className={cn('absolute right-1 top-4 z-20', className)}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') setOpen(false)
      }}
    >
      <Tooltip>
        <button
          type="button"
          aria-label={t('Show question history')}
          aria-expanded={open}
          onClick={() => setOpen(true)}
          className="flex max-h-[55vh] w-5 flex-col items-end gap-[5px] overflow-hidden rounded-md px-1 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/40"
        >
          {questions.map((question) => (
            <span
              key={question.id}
              data-testid="question-tick"
              data-active={question.id === activeId}
              aria-hidden="true"
              className={cn(
                'h-0.5 w-3 shrink-0 rounded-full transition-colors',
                question.id === activeId ? 'bg-foreground' : 'bg-foreground/25',
              )}
            />
          ))}
        </button>
      </Tooltip>
      {open && (
        <ol className="absolute right-0 top-0 max-h-[55vh] w-64 overflow-y-auto rounded-lg bg-popover p-1 shadow-lg ring-1 ring-border">
          {questions.map((question) => (
            <li key={question.id}>
              <button
                {...contentLabel(question.text)}
                type="button"
                aria-current={question.id === activeId ? 'location' : undefined}
                onClick={() => jumpTo(question.id)}
                className={cn(
                  'font-sans block w-full truncate rounded-md px-2 py-1 text-left text-[13px] leading-5 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/40',
                  question.id === activeId && 'bg-foreground/[0.06] font-medium text-foreground',
                )}
              >
                {question.text}
              </button>
            </li>
          ))}
        </ol>
      )}
    </nav>
  )
}
