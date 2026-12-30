import { ContentText } from '@/components/ContentText'
import { memo, useEffect, useId, useRef, useSyncExternalStore, type FormEvent, type ReactNode, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, X } from 'lucide-react'
import { controlButton, controlField, controlPrimaryButton, focusRing } from '@/components/ui/controls'
import { contentLanguage, type ContentLanguage } from '@/lib/contentLanguage'
import { cn } from '@/lib/utils'
import type { QuizQuestion, QuizResult } from '@/services/api'
import { quickCheckFailureMessage } from './failureMessages'
import { EMPTY_QUESTION, type QuickCheckStore } from './quickCheckStore'
import { QuizMarkdown } from './QuizMarkdown'
import { SourceQuote } from './SourceQuote'

const MAX_ANSWER_LENGTH = 4000

/** Grader reasons the reader can act on; the others say no more than the verdict. */
const REASONS: Record<string, string> = {
  unit_mismatch: 'The unit does not match the expected one',
  unparseable_answer: 'No number could be read from the answer',
}

interface QuizQuestionItemProps {
  store: QuickCheckStore
  taskId: string
  chapterKey: string
  question: QuizQuestion
  number: number
  chapterEnd: HTMLElement
  scrollerRef: RefObject<HTMLElement | null>
}

export const QuizQuestionItem = memo(function QuizQuestionItem({
  store,
  taskId,
  chapterKey,
  question,
  number,
  chapterEnd,
  scrollerRef,
}: QuizQuestionItemProps) {
  const { t } = useTranslation()
  const entry = useSyncExternalStore(
    store.subscribe,
    () => store.getState().cards[chapterKey]?.questions[question.id] ?? EMPTY_QUESTION,
  )
  const id = useId()
  const labelId = `${id}-label`
  const stemId = `${id}-stem`
  const fieldId = `${id}-field`
  const unitId = `${id}-unit`
  const hintId = `${id}-hint`
  const blankId = `${id}-blank`
  const itemRef = useRef<HTMLLIElement>(null)
  const fieldRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null)
  const resultRef = useRef<HTMLDivElement>(null)
  const focusResult = useRef(false)
  const retryRef = useRef<HTMLButtonElement>(null)
  const open = question.status === 'open'
  const { pending, failure, blank, mastery, restated } = entry
  const result = question.result
  // Short pieces such as a unit or a term take the language of the question they belong to.
  const questionLanguage = contentLanguage(question.stem)
  // The term is interpolated into a sentence of the interface, so it is split out to say its own language.
  const TERM_SLOT = '\u0000'
  const [beforeTerm, afterTerm] = mastery
    ? t('Mastery of {{term}}: {{before}} → {{after}}', {
        term: TERM_SLOT,
        before: mastery.before,
        after: mastery.after,
      }).split(TERM_SLOT)
    : []

  // Focus follows the outcome of the reader's own request when the control they used is gone.
  useEffect(() => {
    if ((open && !failure) || !focusResult.current) return
    focusResult.current = false
    const active = document.activeElement
    if (active !== document.body && !itemRef.current?.contains(active)) return
    if (!open) resultRef.current?.focus({ preventScroll: true })
    else if (active === document.body) retryRef.current?.focus({ preventScroll: true })
  }, [open, failure])

  const answer = () => {
    focusResult.current = true
    void store.answer(chapterKey, question.id)
    if (store.getState().cards[chapterKey]?.questions[question.id]?.blank) fieldRef.current?.focus()
  }
  const reveal = () => {
    focusResult.current = true
    void store.reveal(chapterKey, question.id)
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    answer()
  }

  const describedBy = (...ids: Array<string | false | null>) => ids.filter(Boolean).join(' ')
  const textField = {
    id: fieldId,
    ref: fieldRef,
    value: entry.text,
    readOnly: pending !== null,
    maxLength: MAX_ANSWER_LENGTH,
    'aria-invalid': blank || undefined,
    lang: contentLanguage(entry.text) ?? questionLanguage,
    onChange: (event: { target: { value: string } }) => store.setText(chapterKey, question.id, event.target.value),
  }

  let field: ReactNode
  if (question.question_type === 'choice') {
    field = (
      <fieldset className="flex min-w-0 flex-col gap-1" aria-describedby={describedBy(stemId, blank && blankId)}>
        <legend className="mb-1 text-xs text-muted-foreground">
          {question.multiple ? t('Choose all that apply') : t('Choose one')}
        </legend>
        {question.options.map((option, i) => (
          <label
            key={option.label}
            className="flex cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 hover:bg-foreground/[0.04]"
          >
            <input
              ref={i === 0 ? fieldRef : undefined}
              type={question.multiple ? 'checkbox' : 'radio'}
              name={`quiz-${question.id}`}
              value={option.label}
              checked={entry.choices.includes(option.label)}
              onChange={() => store.toggleChoice(chapterKey, question.id, option.label, question.multiple)}
              className={cn('mt-0.5 size-4 shrink-0 accent-foreground', focusRing)}
            />
            <span className="font-medium">{option.label}.</span>
            <QuizMarkdown content={option.text} taskId={taskId} plainLinks />
          </label>
        ))}
      </fieldset>
    )
  } else if (question.question_type === 'numeric') {
    field = (
      <div className="flex flex-col gap-1">
        <label htmlFor={fieldId} className="text-xs text-muted-foreground">
          {t('Your answer')}
        </label>
        <div className="flex min-w-0 items-center gap-2">
          <input
            {...textField}
            type="text"
            autoComplete="off"
            aria-describedby={describedBy(stemId, question.unit && unitId, hintId, blank && blankId)}
            className={cn(controlField, 'h-8 max-w-56')}
          />
          {question.unit && (
            <span id={unitId} className="shrink-0 text-muted-foreground">
              <span className="sr-only">{t('Unit')} </span>
              <span lang={questionLanguage}>{question.unit}</span>
            </span>
          )}
        </div>
        <div id={hintId} className="text-xs text-muted-foreground">
          {question.decimals === null
            ? t('Decimals are allowed')
            : question.decimals === 0
              ? t('Round to a whole number')
              : t('Round to {{decimals}} decimal places', { decimals: question.decimals })}
          {question.unit && <> · {t('The number alone or with its unit')}</>}
        </div>
      </div>
    )
  } else {
    field = (
      <div className="flex flex-col gap-1">
        <label htmlFor={fieldId} className="text-xs text-muted-foreground">
          {t('Your answer')}
        </label>
        <textarea
          {...textField}
          rows={3}
          aria-describedby={describedBy(stemId, blank && blankId)}
          className={cn(controlField, 'py-2')}
        />
      </div>
    )
  }

  /** Choice labels read with their option text. */
  const answerText = (value: string) => {
    if (question.question_type === 'choice') {
      return value
        .split(',')
        .map((label) => {
          const option = question.options.find((item) => item.label === label.trim())
          return option ? `${option.label}. ${option.text}` : label
        })
        .join('\n\n')
    }
    const { unit } = question
    return unit && !value.includes(unit) ? `${value} ${unit}` : value
  }

  return (
    <li ref={itemRef} className="flex min-w-0 flex-col gap-2">
      <div id={labelId} className="text-xs font-medium text-muted-foreground">
        {t('Question {{number}}', { number })} · {question.stage === 'completion' ? t('Fill in the key step') : t('Variation')}
      </div>
      <div id={stemId}>
        <QuizMarkdown content={question.stem} taskId={taskId} />
      </div>

      {open && (
        <form noValidate onSubmit={submit} className="flex flex-col gap-2">
          {field}
          {blank && (
            <div id={blankId} role="alert" className="text-destructive">
              {t('Answer the question first')}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              aria-disabled={pending !== null || undefined}
              aria-describedby={labelId}
              className={cn(controlPrimaryButton, 'aria-disabled:opacity-50')}
            >
              {t('Submit')}
            </button>
            <button
              type="button"
              aria-disabled={pending !== null || undefined}
              aria-describedby={labelId}
              className={cn(controlButton, 'aria-disabled:opacity-50')}
              onClick={reveal}
            >
              {t('Show answer')}
            </button>
          </div>
        </form>
      )}

      {failure && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
          <span className="min-w-0 break-words">{quickCheckFailureMessage(failure, t)}</span>
          {open && (
            <button
              ref={retryRef}
              type="button"
              className={controlButton}
              onClick={() =>
                failure.reason === 'missing'
                  ? void store.reload(chapterKey)
                  : failure.action === 'answer'
                    ? answer()
                    : reveal()
              }
            >
              {t('Retry')}
            </button>
          )}
        </div>
      )}

      {/* Stays in the page so that screen readers announce what appears in it. */}
      <div
        ref={resultRef}
        role="status"
        tabIndex={-1}
        className={!open || pending ? cn('-mx-1.5 flex flex-col gap-1 rounded-md px-1.5 py-0.5', focusRing) : 'sr-only'}
      >
        {pending && <span className="text-muted-foreground">{pending === 'answer' ? t('Grading…') : t('Loading the answer…')}</span>}
        {question.status === 'answered' && (
          <span className={cn('flex items-center gap-1.5 font-semibold', !result?.correct && 'text-destructive')}>
            {result?.correct ? <Check aria-hidden className="size-4" /> : <X aria-hidden className="size-4" />}
            {result?.correct ? t('Answered correctly') : t('Answered incorrectly')}
          </span>
        )}
        {question.status === 'revealed' && <span className="font-semibold">{t('Not answered; still to verify')}</span>}
        {result?.reason && REASONS[result.reason] && <span>{t(REASONS[result.reason])}</span>}
        {mastery && (
          <span>
            {beforeTerm}
            <span lang={questionLanguage}>{mastery.term}</span>
            {afterTerm}
          </span>
        )}
        {restated && <span>{t('You answered this one correctly before, so it is not counted again')}</span>}
      </div>

      {result && (
        <Explanation
          result={result}
          questionLanguage={questionLanguage}
          answerText={answerText}
          plainAnswer={question.question_type !== 'choice'}
          taskId={taskId}
          chapterEnd={chapterEnd}
          scrollerRef={scrollerRef}
        />
      )}
    </li>
  )
})

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className="text-xs font-medium text-muted-foreground">{title}</div>
      {children}
    </div>
  )
}

function Explanation({
  result,
  questionLanguage,
  answerText,
  plainAnswer,
  taskId,
  chapterEnd,
  scrollerRef,
}: {
  result: QuizResult
  questionLanguage: ContentLanguage | undefined
  answerText: (value: string) => string
  /** The reader typed the answer, so it is shown as typed. */
  plainAnswer: boolean
  taskId: string
  chapterEnd: HTMLElement
  scrollerRef: RefObject<HTMLElement | null>
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-2">
      {result.user_answer !== null && (
        <Section title={t('Your answer')}>
          {plainAnswer ? (
            <div
              lang={contentLanguage(result.user_answer) ?? questionLanguage}
              className="whitespace-pre-wrap break-words"
            >
              <ContentText text={result.user_answer} />
            </div>
          ) : (
            <QuizMarkdown content={answerText(result.user_answer)} taskId={taskId} />
          )}
        </Section>
      )}
      {result.feedback && (
        <Section title={t('Feedback')}>
          <QuizMarkdown content={result.feedback} taskId={taskId} />
        </Section>
      )}
      <Section title={t('Correct answer')}>
        <QuizMarkdown content={answerText(result.expected_answer)} taskId={taskId} />
      </Section>
      {result.explanation && (
        <Section title={t('Explanation')}>
          <QuizMarkdown content={result.explanation} taskId={taskId} />
        </Section>
      )}
      {result.key_points.length > 0 && (
        <Section title={t('Key points')}>
          <ul className="quiz-key-points">
            {result.key_points.map((point, i) => (
              <li key={i}>
                <QuizMarkdown content={point} taskId={taskId} />
              </li>
            ))}
          </ul>
        </Section>
      )}
      {result.source_sentence && (
        <Section title={t('From the note')}>
          <SourceQuote sentence={result.source_sentence} taskId={taskId} chapterEnd={chapterEnd} scrollerRef={scrollerRef} />
        </Section>
      )}
    </div>
  )
}
