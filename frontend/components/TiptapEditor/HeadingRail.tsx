import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import type { TableOfContentData } from '@tiptap/extension-table-of-contents'
import { useTranslation } from 'react-i18next'
import { LoaderCircle } from 'lucide-react'
import { chapterHeadings, domChapterHeadings } from '@/lib/chapterHeadings'
import {
  MAX_CHAPTERS,
  chapterReadLabel,
  chapterReadStatus,
  chapterTitleLabel,
  completedReadChapters,
  quizComplete,
  quizCountLabel,
  readChaptersLabel,
  scoreLabel,
  type ChapterProgress,
  type ChapterReadSource,
  type ChapterReadStatus,
} from '@/lib/chapterProgress'
import { queryNoteElements } from '@/lib/noteOverlay'
import { cn } from '@/lib/utils'
import { Tooltip } from '@/components/ui/Tooltip'
import { quickCheckFailureMessage } from '../QuickCheck/failureMessages'
import { useQuickCheck } from '../QuickCheck/quickCheckContext'
import { EMPTY_CARD, type CardState, type QuickCheckState } from '../QuickCheck/quickCheckStore'

/** Holds the table of contents extension's latest headings so only the rail re-renders on scroll. */
export function createHeadingStore() {
  let headings: TableOfContentData = []
  const listeners = new Set<() => void>()
  return {
    get: () => headings,
    set: (next: TableOfContentData) => {
      headings = next
      listeners.forEach((listener) => listener())
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export type HeadingStore = ReturnType<typeof createHeadingStore>
export type { ChapterProgress }

/** Nearest scrolling ancestor of an element, the window when the page itself scrolls. */
export function findScrollParent(element: HTMLElement | null): HTMLElement | Window {
  for (let node = element?.parentElement; node; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node
  }
  return window
}

const noSnapshot = { taskId: null, reads: [] as number[] }
const noReads: ChapterReadSource = { subscribe: () => () => undefined, get: () => noSnapshot }

/** The furthest read of each chapter of `taskId`; empty when no progress is tracked. */
function useChapterReads(progress: ChapterProgress | undefined): number[] {
  const source = progress?.source ?? noReads
  const snapshot = useSyncExternalStore(source.subscribe, source.get, () => noSnapshot)
  return progress && snapshot.taskId === progress.taskId ? snapshot.reads : noSnapshot.reads
}

/** One heading of the outline, independent of where the note's headings come from. */
export interface RailHeading {
  id: string
  level: number
  text: string
  current: boolean
  /** The heading element the outline scrolls to; null for the single row of a headingless note. */
  element: HTMLElement | null
  /** The chapter the heading starts, or null for a heading that is not a chapter. */
  chapterIndex: number | null
}

const indent = ['pl-2', 'pl-4', 'pl-9']
const lineShape = ['w-4', 'ml-1 w-3', 'ml-2 w-2']
const dotShape: Record<ChapterReadStatus, string> = {
  unread: 'ring-foreground/40',
  in_progress: 'bg-foreground/40 ring-foreground/40',
  done: 'bg-foreground ring-foreground',
}

const NO_QUICK_STATE: QuickCheckState = {
  load: 'loading',
  cards: {},
  chapters: [],
  focus: null,
  progress: null,
  saved: null,
}
const noQuickSubscribe = () => () => undefined
const noQuickSnapshot = () => NO_QUICK_STATE

function depthOf(level: number): number {
  return Math.max(0, Math.min(level, indent.length) - 1)
}

function scrollBehavior(): ScrollBehavior {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)')?.matches ? 'auto' : 'smooth'
}

function scrollToHeading(element: HTMLElement) {
  const scroller = findScrollParent(element)
  if (typeof scroller.scrollTo !== 'function') return
  const top =
    scroller instanceof HTMLElement
      ? element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
      : element.getBoundingClientRect().top + window.scrollY
  scroller.scrollTo({ top, behavior: scrollBehavior() })
}

function sameHeadings(a: RailHeading[], b: RailHeading[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (heading, index) =>
        heading.id === b[index].id &&
        heading.level === b[index].level &&
        heading.text === b[index].text &&
        heading.current === b[index].current &&
        heading.element === b[index].element &&
        heading.chapterIndex === b[index].chapterIndex,
    )
  )
}

/**
 * Builds the outline from the editor's table of contents store. Chapter numbers come from
 * the document's H2 headings; without any, the first heading is the single chapter.
 */
function editorHeadings(toc: TableOfContentData, chapterOf: Map<number, number>): RailHeading[] {
  if (!toc.length) return []
  const activeId = (toc.find((heading) => heading.isActive) ?? toc[0]).id
  const hasChapters = chapterOf.size > 0
  return toc.map((heading, index) => ({
    id: heading.id,
    level: heading.level,
    text: heading.textContent,
    current: heading.id === activeId,
    element: heading.dom,
    chapterIndex: chapterOf.get(heading.pos) ?? (!hasChapters && index === 0 ? 0 : null),
  }))
}

/** The editor outline: headings from the table of contents extension of one editor. */
export function EditorHeadingRail({ store, progress }: { store: HeadingStore; progress?: ChapterProgress }) {
  const toc = useSyncExternalStore(store.subscribe, store.get)
  const doc = toc[0]?.editor?.state.doc
  const chapterOf = useMemo(() => {
    const indices = new Map<number, number>()
    if (doc)
      chapterHeadings(doc)
        .slice(0, MAX_CHAPTERS)
        .forEach(({ pos }, index) => indices.set(pos, index))
    return indices
  }, [doc])
  const headings = useMemo(() => editorHeadings(toc, chapterOf), [toc, chapterOf])
  return <HeadingRail headings={headings} progress={progress} />
}

function activeHeadingIndex(headings: RailHeading[], scroller: HTMLElement | Window): number {
  if (!headings.length) return 0
  if (scroller instanceof HTMLElement) {
    const max = scroller.scrollHeight - scroller.clientHeight
    if (max <= 0) return 0
    if (scroller.scrollTop >= max - 1) return headings.length - 1
    const top = scroller.getBoundingClientRect().top
    let active = 0
    headings.forEach((heading, index) => {
      if (heading.element && heading.element.getBoundingClientRect().top - top <= 24) active = index
    })
    return active
  }
  const root = document.documentElement
  const max = root.scrollHeight - window.innerHeight
  if (max <= 0) return 0
  if (window.scrollY >= max - 1) return headings.length - 1
  let active = 0
  headings.forEach((heading, index) => {
    if (heading.element && heading.element.getBoundingClientRect().top <= 24) active = index
  })
  return active
}

/**
 * Reads the outline of the read-only note from the rendered Markdown: its H1-H3 headings,
 * with the same chapter numbering as the reading tracker and the current heading by scroll.
 */
export function useDomRailHeadings(
  rootRef: RefObject<HTMLElement | null>,
  scrollerRef: RefObject<HTMLElement | null>,
  enabled: boolean,
): RailHeading[] {
  const [headings, setHeadings] = useState<RailHeading[]>([])

  useEffect(() => {
    if (!enabled) {
      setHeadings([])
      return
    }
    const root = rootRef.current
    if (!root) return
    let current: RailHeading[] = []
    const collect = (): RailHeading[] => {
      const elements = queryNoteElements<HTMLElement>(root, 'h1, h2, h3')
      const chapters = domChapterHeadings(root).slice(0, MAX_CHAPTERS)
      const chapterOf = new Map<HTMLElement, number>()
      chapters.forEach(({ element }, index) => chapterOf.set(element, index))
      const hasChapters = chapters.length > 0
      return elements.map((element, index) => ({
        id: element.id ? `${element.id}-${index}` : `rail-heading-${index}`,
        level: Number(element.tagName.slice(1)),
        text: (element.textContent ?? '').trim(),
        current: false,
        element,
        chapterIndex: chapterOf.get(element) ?? (!hasChapters && index === 0 ? 0 : null),
      }))
    }
    const scroller = () => scrollerRef.current ?? findScrollParent(root)
    const update = () => {
      const base = collect()
      const active = activeHeadingIndex(base, scroller())
      const next = base.map((heading, index) => ({ ...heading, current: index === active }))
      if (sameHeadings(current, next)) return
      current = next
      setHeadings(next)
    }
    update()
    const observer = new MutationObserver(update)
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    const onScroll = () => update()
    const target = scroller()
    target.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    return () => {
      observer.disconnect()
      target.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
    }
  }, [rootRef, scrollerRef, enabled])

  return headings
}

interface QuizStatus {
  text: string
  hint: string
  bad?: boolean
  strong?: boolean
  spinning?: boolean
  retryLoad?: boolean
}

function finishedCard(card: CardState | undefined): boolean {
  const set = card?.set
  if (!set) return false
  return quizComplete({
    total: set.questions.length,
    closed: set.questions.filter((q) => q.status !== 'open').length,
    stale: set.stale,
  })
}

function quizStatusOf(
  quick: QuickCheckState | null,
  key: string | undefined,
  t: (key: string, values?: Record<string, unknown>) => string,
): QuizStatus | null {
  if (!quick || quick.load === 'loading') return null
  if (quick.load === 'failed') {
    return {
      text: t('Could not read the quiz'),
      hint: t('Click to read the quiz again'),
      bad: true,
      retryLoad: true,
    }
  }
  if (!key) return null
  const card = quick.cards[key] ?? EMPTY_CARD
  if (card.working !== null) {
    return {
      text: t('Writing questions'),
      hint: t('When ready this will show “Not done”'),
      spinning: true,
    }
  }
  if (card.failure && card.failure.reason !== 'replaced') {
    return { text: t('Not generated'), hint: quickCheckFailureMessage(card.failure, t), bad: true }
  }
  const set = card.set
  if (set?.stale) {
    return {
      text: t('Text changed'),
      hint: t('This chapter changed after you answered; open it to write questions for the new text'),
    }
  }
  if (set) {
    const total = set.questions.length
    const closed = set.questions.filter((question) => question.status !== 'open').length
    const correct = set.questions.filter((question) => question.result?.correct === true).length
    if (total > 0 && closed === total) {
      return {
        text: scoreLabel(correct, total, t),
        hint: t('Open to review'),
        strong: true,
      }
    }
    if (closed > 0) {
      return {
        text: t('Done {{done}}/{{total}}', { done: closed, total }),
        hint: t('Continue where you left off'),
      }
    }
    return {
      text: t('Not done'),
      hint: t('{{count}} questions are ready', { count: total }),
    }
  }
  return {
    text: t('Not done'),
    hint: t('Click to have the selected model write {{count}} questions; this counts toward usage.', { count: 3 }),
  }
}

/**
 * The chapter outline: slim lines in the margin that expand over the text on hover,
 * keyboard focus or touch, with each chapter's reading status and quiz state, plus a
 * summary of the whole note.
 */
export function HeadingRail({ headings, progress }: { headings: RailHeading[]; progress?: ChapterProgress }) {
  const { t } = useTranslation()
  const reads = useChapterReads(progress)
  const quickCheck = useQuickCheck()
  const quickState = useSyncExternalStore(
    quickCheck ? quickCheck.store.subscribe : noQuickSubscribe,
    quickCheck ? quickCheck.store.getState : noQuickSnapshot,
    noQuickSnapshot,
  )
  const [open, setOpen] = useState(false)
  const navRef = useRef<HTMLElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const hovered = useRef(false)
  const keyboardFocusIn = useRef(false)
  const suppressFocus = useRef(false)
  const lastKeyboard = useRef(true)

  const rows: RailHeading[] = headings.length
    ? headings
    : [{ id: 'rail-full-text', level: 1, text: '', current: true, element: null, chapterIndex: 0 }]
  const chapterTotal = rows.reduce(
    (max, row) => (row.chapterIndex === null ? max : Math.max(max, row.chapterIndex + 1)),
    1,
  )
  const keyByIndex = new Map(quickState.chapters.map((chapter) => [chapter.index, chapter.key]))

  useLayoutEffect(() => {
    if (!open) return
    const container = listRef.current
    const active = container?.querySelector<HTMLElement>('[aria-current="location"]')
    if (container && active) container.scrollTop = Math.max(0, active.offsetTop - container.clientHeight / 2)
  }, [open])

  useEffect(() => {
    const onKeyDown = () => {
      lastKeyboard.current = true
    }
    const onPointerDown = () => {
      lastKeyboard.current = false
    }
    const onOutside = (event: Event) => {
      const nav = navRef.current
      if (!nav || nav.contains(event.target as Node)) return
      const active = document.activeElement
      const trigger = triggerRef.current
      if (trigger && active instanceof Node && nav.contains(active) && active !== trigger) {
        suppressFocus.current = true
        trigger.focus({ preventScroll: true })
      }
      setOpen(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerdown', onOutside, true)
    document.addEventListener('mousedown', onOutside, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerdown', onOutside, true)
      document.removeEventListener('mousedown', onOutside, true)
    }
  }, [])

  const onPointerEnter = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === 'touch') return
    hovered.current = true
    setOpen(true)
  }
  const onPointerLeave = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === 'touch') return
    hovered.current = false
    if (!keyboardFocusIn.current) setOpen(false)
  }
  const onFocus = () => {
    if (suppressFocus.current) {
      suppressFocus.current = false
      keyboardFocusIn.current = false
      return
    }
    keyboardFocusIn.current = lastKeyboard.current
    setOpen(true)
  }
  const onBlur = (event: ReactFocusEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    keyboardFocusIn.current = false
    suppressFocus.current = false
    if (!hovered.current) setOpen(false)
  }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || !open) return
    event.stopPropagation()
    setOpen(false)
    keyboardFocusIn.current = false
    const trigger = triggerRef.current
    if (trigger && document.activeElement !== trigger) {
      suppressFocus.current = true
      trigger.focus()
    }
  }
  const openRail = () => {
    suppressFocus.current = false
    setOpen(true)
  }

  const readDone = completedReadChapters(
    Array.from({ length: chapterTotal }, (_, index) => reads[index] ?? 0),
  )
  const quizDone = Array.from({ length: chapterTotal }, (_, index) =>
    finishedCard(quickState.cards[keyByIndex.get(index) ?? '']),
  ).filter(Boolean).length
  const quickAvailable = quickCheck !== undefined

  const jump = (row: RailHeading, event: { currentTarget: HTMLButtonElement }) => {
    if (row.element) {
      scrollToHeading(row.element)
    } else {
      const scroller = findScrollParent(navRef.current)
      if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top: 0, behavior: scrollBehavior() })
    }
    event.currentTarget.blur()
  }

  return (
    <div className="pointer-events-none sticky top-0 z-20 h-0">
      <nav
        ref={navRef}
        data-heading-rail
        aria-label={t('Chapter outline')}
        className="pointer-events-auto absolute left-1 top-20"
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onFocus={onFocus}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
      >
        <Tooltip>
          <button
            ref={triggerRef}
            type="button"
            aria-label={t('Show outline, chapter progress and quizzes')}
            aria-expanded={open}
            onClick={openRail}
            className={cn(
              'flex max-h-[55vh] min-h-7 w-7 flex-col justify-center overflow-hidden rounded-md px-1.5 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/40 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:w-11',
              // Long notes pack the lines tighter so the whole outline stays in the rail.
              rows.length > 40 ? 'gap-[3px]' : 'gap-[5px]',
            )}
          >
            {rows.map((heading) => (
              <span
                key={heading.id}
                aria-hidden="true"
                className={cn(
                  'h-0.5 shrink-0 rounded-full transition-colors',
                  lineShape[depthOf(heading.level)],
                  heading.current ? 'bg-foreground' : 'bg-foreground/25',
                )}
              />
            ))}
          </button>
        </Tooltip>
        <div
          ref={listRef}
          data-rail-list
          aria-hidden={open ? undefined : true}
          className={cn(
            'absolute left-0 top-0 max-h-[55vh] w-[356px] overflow-y-auto rounded-lg bg-popover p-1 text-foreground shadow-lg ring-1 ring-border transition-opacity duration-150 motion-reduce:transition-none',
            open ? 'visible opacity-100' : 'invisible opacity-0',
          )}
        >
          <p data-rail-sum className="flex gap-4 px-2 pb-1.5 pt-1 text-xs tabular-nums text-muted-foreground">
            <span>{readChaptersLabel(readDone, chapterTotal, t)}</span>
            <span>{quizCountLabel(quizDone, chapterTotal, t)}</span>
          </p>
          <ol>
            {rows.map((heading) => {
              const chapter = heading.chapterIndex
              const read = chapter === null ? 0 : (reads[chapter] ?? 0)
              const readStatus = chapterReadStatus(read)
              const readText = chapterReadLabel(read, t)
              const key = chapter === null ? undefined : keyByIndex.get(chapter)
              const quiz = chapter === null || !quickAvailable ? null : quizStatusOf(quickState, key, t)
              return (
                <li
                  key={heading.id}
                  className={cn(
                    'group/h flex items-center rounded-md hover:bg-foreground/[0.06]',
                    heading.current && 'bg-foreground/[0.06]',
                  )}
                >
                  <button
                    type="button"
                    tabIndex={open ? undefined : -1}
                    data-level={heading.level}
                    aria-current={heading.current ? 'location' : undefined}
                    onClick={(event) => jump(heading, event)}
                    className={cn(
                      'flex min-w-0 flex-1 items-center rounded-md py-1.5 pr-2 text-left text-[13px] leading-5 transition-colors hover:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/40 [@media(pointer:coarse)]:py-3',
                      indent[depthOf(heading.level)],
                      depthOf(heading.level) === 0 && 'font-serif',
                      heading.current ? 'font-medium text-foreground' : 'text-foreground/70',
                    )}
                  >
                    {chapter !== null && (
                      <span
                        aria-hidden="true"
                        data-chapter-status={readStatus}
                        className={cn('mr-2 size-1.5 shrink-0 rounded-full ring-1 ring-inset', dotShape[readStatus])}
                      />
                    )}
                    <span className="min-w-0 flex-1 truncate">
                      {chapter === null ? heading.text : chapterTitleLabel(heading.text, t)}
                    </span>
                    {chapter !== null && (
                      <span className="shrink-0 pl-2 text-xs font-normal tabular-nums text-muted-foreground">
                        {readText}
                      </span>
                    )}
                  </button>
                  {quiz && chapter !== null && (
                    <Tooltip hint={quiz.hint}>
                      <button
                        type="button"
                        tabIndex={open ? undefined : -1}
                        aria-label={t('Chapter {{number}} quiz: {{status}}', {
                          number: chapter + 1,
                          status: quiz.text,
                        })}
                        onClick={() => {
                          if (quiz.retryLoad) {
                            quickCheck?.store.retryLoad()
                            return
                          }
                          if (!key || !quickCheck) return
                          setOpen(false)
                          quickCheck.openChapter(key)
                        }}
                        className={cn(
                          'mr-0.5 flex h-7 w-[84px] shrink-0 items-center justify-end gap-1 whitespace-nowrap rounded-md px-2 text-xs tabular-nums hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/40 [@media(pointer:coarse)]:h-11',
                          quiz.bad
                            ? 'text-destructive'
                            : quiz.strong
                              ? 'font-medium text-foreground'
                              : 'text-foreground/70',
                        )}
                      >
                        {quiz.spinning && (
                          <LoaderCircle
                            aria-hidden="true"
                            className="size-3 shrink-0 animate-spin motion-reduce:animate-none"
                          />
                        )}
                        {quiz.text}
                      </button>
                    </Tooltip>
                  )}
                </li>
              )
            })}
          </ol>
        </div>
      </nav>
    </div>
  )
}
