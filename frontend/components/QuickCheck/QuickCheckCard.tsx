import { memo, useEffect, useId, useRef, useSyncExternalStore, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { LoaderCircle, X } from 'lucide-react'
import { controlPrimaryButton, controlQuietButton, controlButton, focusRing } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { useInterfaceLanguage } from '@/lib/interfaceLanguage'
import { cn } from '@/lib/utils'
import { FAILURE_MESSAGES, quickCheckFailureMessage } from './failureMessages'
import { useQuickCheck } from './quickCheckContext'
import { EMPTY_CARD, type QuickCheckStore } from './quickCheckStore'
import { QuizMarkdown } from './QuizMarkdown'
import { QuizQuestionItem } from './QuizQuestionItem'

interface QuickCheckCardProps {
  store: QuickCheckStore
  taskId: string
  chapterKey: string
  chapterIndex: number
  /** The container the panel is drawn into. */
  chapterEnd: HTMLElement
  scrollerRef: RefObject<HTMLElement | null>
  save: () => Promise<boolean>
}

const iconButton =
  'inline-flex size-8 shrink-0 items-center justify-center rounded-md text-foreground/70 transition-colors hover:bg-foreground/10 hover:text-foreground [@media(pointer:coarse)]:size-11 [&_svg]:size-4'
const touchButton = '[@media(pointer:coarse)]:min-h-10'

/** One chapter's Quick Check: a panel opened from the outline at the chapter's end. */
export const QuickCheckCard = memo(function QuickCheckCard({
  store,
  taskId,
  chapterKey,
  chapterIndex,
  chapterEnd,
  scrollerRef,
  save,
}: QuickCheckCardProps) {
  const { t } = useTranslation()
  const interfaceLanguage = useInterfaceLanguage()
  const quickCheck = useQuickCheck()
  const card = useSyncExternalStore(store.subscribe, () => store.getState().cards[chapterKey] ?? EMPTY_CARD)
  const load = useSyncExternalStore(store.subscribe, () => store.getState().load)
  const focusRequest = useSyncExternalStore(store.subscribe, () => store.getState().focus)
  const progress = useSyncExternalStore(store.subscribe, () => store.progressAt(chapterIndex))
  const bodyId = useId()
  const sectionRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const retryRef = useRef<HTMLButtonElement>(null)
  const focusAfterWork = useRef(false)
  const pressedInCard = useRef(false)
  const handledFocus = useRef<number | null>(null)
  const { set, working, failure } = card
  const busy = load === 'loading' || working !== null
  const open = card.open

  // A press anywhere starts over; it runs before the card's own handler marks a press inside.
  useEffect(() => {
    const forget = () => {
      pressedInCard.current = false
    }
    document.addEventListener('mousedown', forget, true)
    return () => document.removeEventListener('mousedown', forget, true)
  }, [])

  useEffect(() => {
    if (working || !focusAfterWork.current) return
    focusAfterWork.current = false
    const active = document.activeElement
    if (active !== document.body && !sectionRef.current?.contains(active)) return
    const target = failure ? retryRef.current : bodyRef.current
    target?.focus({ preventScroll: true })
  }, [working, failure])

  // Opening a chapter from the outline brings its panel into view and focuses the panel.
  useEffect(() => {
    if (!focusRequest || focusRequest.nonce === handledFocus.current) return
    handledFocus.current = focusRequest.nonce
    if (focusRequest.key !== chapterKey || !open) return
    const section = sectionRef.current
    if (!section) return
    section.focus({ preventScroll: true })
    const scroller = scrollerRef.current
    if (!scroller || typeof scroller.scrollTo !== 'function') return
    const top = section.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 180
    const reduced = typeof matchMedia === 'function' && Boolean(matchMedia('(prefers-reduced-motion: reduce)')?.matches)
    scroller.scrollTo({ top: Math.max(0, top), behavior: reduced ? 'auto' : 'smooth' })
  }, [focusRequest, chapterKey, open, scrollerRef, chapterEnd])

  const generate = () => {
    if (busy) return
    focusAfterWork.current = true
    void store.generate(chapterKey, save)
  }

  const close = () => {
    store.setOpen(chapterKey, false)
    if (quickCheck) {
      quickCheck.focusNote()
      return
    }
    const root = chapterEnd.closest<HTMLElement>('.tiptap')
    const target = root?.isContentEditable ? root : scrollerRef.current
    target?.focus({ preventScroll: true })
  }

  if (!open) return null

  const answered = set?.questions.filter((question) => question.status === 'answered').length ?? 0
  const total = set?.questions.length ?? 0
  const closed = set?.questions.filter((question) => question.status !== 'open').length ?? 0
  const correct = set?.questions.filter((question) => question.result?.correct === true).length ?? 0
  const allClosed = total > 0 && closed === total
  const percent = progress ? Math.round(progress.completion * 100) : null
  const completion = percent === null ? '' : t('Chapter {{percent}}% complete', { percent })
  const status =
    working === 'saving'
      ? t('Saving the note…')
      : working === 'writing'
        ? t('Writing questions for this chapter…')
        : load === 'loading'
          ? t('Loading the quiz…')
          : ''

  const retry = () => {
    focusAfterWork.current = true
    if (failure?.reason === 'missing') void store.reload(chapterKey)
    else generate()
  }

  const newSet = (label: string, className: string) => (
    <Tooltip
      hint={
        set?.questions.some((question) => question.status === 'open')
          ? t('Writes a new set of questions; unanswered ones are replaced')
          : t('Writes a new set of questions')
      }
    >
      <button
        type="button"
        aria-disabled={busy || undefined}
        className={cn(className, touchButton, 'aria-disabled:opacity-50')}
        onClick={generate}
      >
        {label}
      </button>
    </Tooltip>
  )

  return (
    <section
      ref={sectionRef}
      {...interfaceLanguage}
      tabIndex={-1}
      role="region"
      aria-label={t('Chapter {{number}} quiz', { number: chapterIndex + 1 })}
      className={cn(
        'rounded-xl bg-card px-4 pb-4 pt-2 text-left font-sans text-sm font-normal leading-normal text-foreground ring-1 ring-inset ring-border',
        focusRing,
      )}
      // Portal events reach the note surface, whose mouseup handler reads the note selection.
      // A click in the panel stays here; a drag that began in the note text ends there.
      onMouseDown={() => {
        pressedInCard.current = true
      }}
      onMouseUp={(event) => {
        if (pressedInCard.current) event.stopPropagation()
      }}
    >
      <div className="mb-2 flex items-center gap-2">
        <b className="font-semibold">{t('Quick Check')}</b>
        <span className="flex-1 text-xs tabular-nums text-muted-foreground">
          {set ? t('Answered {{answered}}/{{total}}', { answered, total }) : ''}
        </span>
        <Tooltip>
          <button type="button" aria-label={t('Collapse quiz')} className={cn(iconButton, focusRing)} onClick={close}>
            <X aria-hidden="true" />
          </button>
        </Tooltip>
      </div>

      {status ? (
        <div role="status" className="flex items-center gap-2 py-4 text-muted-foreground">
          <LoaderCircle aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />
          {status}
        </div>
      ) : (
        // Stays in the page so that screen readers announce what appears in it.
        <div role="status" className="sr-only">
          {card.acted ? completion : ''}
        </div>
      )}

      {load === 'failed' && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t('The quiz could not be loaded')}</span>
          <button type="button" className={cn(controlButton, touchButton)} onClick={store.retryLoad}>
            {t('Retry')}
          </button>
        </div>
      )}

      {failure?.reason === 'replaced' && (
        <div role="status" className="text-muted-foreground">
          {t(FAILURE_MESSAGES.replaced)}
        </div>
      )}
      {failure && failure.reason !== 'replaced' && (
        <div role="alert" className="flex flex-wrap items-center gap-3 py-3 text-destructive">
          <span className="min-w-0 flex-1 break-words">{quickCheckFailureMessage(failure, t)}</span>
          <button ref={retryRef} type="button" className={cn(controlPrimaryButton, touchButton)} onClick={retry}>
            {t('Retry')}
          </button>
        </div>
      )}

      {!set && !working && !failure && load === 'ready' && (
        <div className="py-2">
          <button type="button" className={cn(controlPrimaryButton, touchButton)} onClick={generate}>
            {t('Start quiz')}
          </button>
        </div>
      )}

      {set && open && (
        <div
          id={bodyId}
          ref={bodyRef}
          tabIndex={-1}
          role="group"
          aria-label={t('Quiz questions')}
          className={cn('-mx-1.5 flex flex-col gap-3 rounded-md border-t border-border px-1.5 pb-1 pt-3', focusRing)}
        >
          {set.stale && (
            <div className="flex flex-wrap items-center gap-3 rounded-md bg-foreground/[0.05] py-1.5 pl-3 pr-1.5">
              <span className="flex-1">
                {t('This chapter changed after you answered; these are the old questions.')}
              </span>
              {newSet(t('Write questions from the current text'), controlPrimaryButton)}
            </div>
          )}
          {set.dropped > 0 && (
            <div className="text-xs text-muted-foreground">
              {t('Questions left out because they did not pass the checks: {{number}}', { number: set.dropped })}
            </div>
          )}
          {set.example && (
            <details
              open={card.exampleOpen}
              onToggle={(event) => store.setExampleOpen(chapterKey, event.currentTarget.open)}
            >
              <summary className={cn('cursor-pointer rounded-sm font-medium', focusRing)}>
                {t('Worked example')}
              </summary>
              <div className="mt-2 flex flex-col gap-2 border-l-2 border-border pl-3">
                <QuizMarkdown content={set.example.stem} taskId={taskId} />
                <ol className="quiz-steps flex flex-col gap-1.5">
                  {set.example.steps.map((step, i) => (
                    <li key={i}>
                      <QuizMarkdown content={step.step} taskId={taskId} />
                      <div className="text-muted-foreground">
                        <QuizMarkdown content={step.reason} taskId={taskId} />
                      </div>
                    </li>
                  ))}
                </ol>
                <div>
                  <span className="text-xs font-medium text-muted-foreground">{t('Correct answer')}</span>
                  <QuizMarkdown content={set.example.answer} taskId={taskId} />
                </div>
              </div>
            </details>
          )}
          <ol className="quiz-questions flex flex-col gap-4">
            {set.questions.map((question, i) => (
              <QuizQuestionItem
                key={question.id}
                store={store}
                taskId={taskId}
                chapterKey={chapterKey}
                question={question}
                number={i + 1}
                chapterEnd={chapterEnd}
                scrollerRef={scrollerRef}
              />
            ))}
          </ol>
          {!set.stale && allClosed && (
            <div className="mt-4 flex flex-wrap items-center gap-1 border-t border-border pt-2">
              <b className="flex-1 font-semibold">{t('Score {{score}}/{{total}}', { score: correct, total })}</b>
              {newSet(t('New set'), controlQuietButton)}
              <button type="button" className={cn(controlQuietButton, touchButton)} onClick={close}>
                {t('Collapse')}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  )
})
