import { ContentText } from '@/components/ContentText'
import { useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { Loader2 } from 'lucide-react'
import { controlButton, controlField, controlPrimaryButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import type { VibeRetellMode, VibeRetellRecording, VibeRetellTarget } from '../../services/api/vibeStudyApi'
import type { VibeRunContext } from './vibeAgents'
import { retellTargetKey } from './vibeDocuments'
import { retellSession } from './vibeSessions'
import { MarkdownRenderer } from '../MarkdownRenderer'
import { plainSourceMarkers } from './sourceMarkers'
import { RetellComparison } from './RetellComparison'
import { RetrySourceHint } from './RetrySourceHint'
import { useAgentTurns, useObservable, useVibeRuntime } from './vibeRuntime'
import { contentLanguage } from '@/lib/contentLanguage'

const MAX_RETELL_CHARS = 4000
const UNSAVED_HINT = 'Retelling is available once this is saved.'

/** Gives a disabled retelling control its reason while the content is not on the server. */
export function UnsavedRetellHint({ unsaved, children }: { unsaved: boolean; children: ReactElement }) {
  const { t } = useTranslation()
  return unsaved ? <Tooltip hint={t(UNSAVED_HINT)}>{children}</Tooltip> : children
}

interface RetellBoxProps {
  /** Names this box in the runtime, which keeps its words and verdict while the panel is away. */
  retellId: string
  /** The note whose saved retellings this box reads and writes. */
  taskId: string
  mode?: VibeRetellMode
  /** The stored content the server judges the retelling against. */
  target: VibeRetellTarget
  original: ReactNode
  /** What the learner is asked to retell. */
  stem: string
  context: VibeRunContext | null
  /** The content has not been saved on the server, so it cannot be judged yet. */
  unsaved?: boolean
  onExplore?: (term: string) => void
}

/**
 * Retell: the learner hides the explanation and writes the idea in their own words. The server
 * judges it against the stored content, saves it with its comparison and records it on the
 * learner's knowledge points; reopening the box shows the last result.
 */
export function RetellBox({
  retellId,
  taskId,
  mode = 'retell',
  target,
  original,
  stem,
  context,
  unsaved = false,
  onExplore,
}: RetellBoxProps): JSX.Element {
  const { t, i18n } = useTranslation()
  const { agents, documents } = useVibeRuntime()
  const selfTest = mode === 'self-test'
  const [showOriginal, setShowOriginal] = useState(false)
  const doc = useObservable(useMemo(() => documents.retell(retellId), [documents, retellId]))
  const session = retellSession(retellId)
  const turn = useAgentTurns(session)[0]
  const input = turn?.kind === 'retell' ? turn.input : null
  const runContext = turn?.error ? (turn.context ?? context) : context
  const text = doc.touched ? doc.text : (input?.retelling ?? doc.text)
  const { judged } = doc
  const judging = !!turn && !turn.error
  const phase = judging ? 'judging' : turn?.error ? 'failed' : judged ? 'judged' : 'writing'
  const close = () => documents.closeRetell(retellId)
  const targetKey = retellTargetKey(target)
  const targetValue = useMemo(() => JSON.parse(targetKey) as VibeRetellTarget, [targetKey])

  useEffect(() => {
    // A self-test that takes over a box starts with the answer out of sight.
    setShowOriginal(false)
    if (input) {
      documents.resumeRetell(retellId, input)
      return
    }
    documents.openRetell(retellId, mode)
    if (documents.retell(retellId).getSnapshot().target !== targetKey)
      void documents.loadRetell(retellId, taskId, targetValue)
  }, [documents, retellId, taskId, mode, targetKey, targetValue, input])

  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (!doc.focus) return
    field.current?.focus()
    documents.takeRetellFocus(retellId)
  }, [doc.focus, documents, retellId])

  const submit = () => {
    const retelling = text.trim().slice(0, MAX_RETELL_CHARS)
    if (!runContext || !retelling || unsaved || judging) return
    setShowOriginal(false)
    const language = (i18n.resolvedLanguage || i18n.language || 'en').toLowerCase()
    agents.prompt(session, {
      id: 'retell',
      lock: 'retell',
      kind: 'retell',
      context: runContext,
      input: { mode, target: targetValue, retelling, language: language.startsWith('zh') ? 'zh' : 'en' },
    })
  }

  return (
    <section
      aria-label={selfTest ? t('Self-test') : t('Retell')}
      className="space-y-3 rounded-xl bg-card p-3 ring-1 ring-inset ring-border"
    >
      <p className="text-sm font-medium">{selfTest ? t('Self-test') : t('Retell it in your own words')}</p>
      <p className={cn('break-words', selfTest ? 'font-serif text-base' : 'text-xs text-muted-foreground')}>{stem}</p>
      {(!selfTest || phase === 'judged') && (
        <button
          type="button"
          aria-expanded={showOriginal}
          className="text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
          onClick={() => setShowOriginal(!showOriginal)}
        >
          {selfTest
            ? showOriginal
              ? t('Hide reference answer')
              : t('View reference answer')
            : showOriginal
              ? t('Hide original')
              : t('View original')}
        </button>
      )}
      {showOriginal && <div className="space-y-3 border-l-2 border-border pl-3">{original}</div>}
      {phase !== 'judged' && (
        <>
          <textarea
            ref={field}
            aria-label={selfTest ? t('Your answer') : t('Your retelling')}
            className={cn(controlField, 'min-h-28 resize-y py-2')}
            value={text}
            maxLength={MAX_RETELL_CHARS}
            disabled={judging}
            onChange={(event) => documents.editRetell(retellId, { text: event.target.value })}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              submit()
            }}
            placeholder={
              selfTest
                ? t('Write your answer from memory.')
                : t('Explain the idea as you would to a friend, without looking back.')
            }
          />
          {unsaved && <p className="text-xs text-muted-foreground">{t(UNSAVED_HINT)}</p>}
          {phase === 'writing' && doc.readFailure && (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
              <span>{explainFailure('Your last attempt could not be loaded.', doc.readFailure.cause, t)}</span>
              <button
                type="button"
                className={controlButton}
                onClick={() => void documents.loadRetell(retellId, taskId, targetValue)}
              >
                {t('Retry')}
              </button>
            </div>
          )}
          {phase === 'failed' && turn?.error && (
            <div className="space-y-1">
              <p role="alert" className="break-words text-sm text-destructive">
                {explainError(turn.error, t)}
              </p>
              <RetrySourceHint context={runContext} current={context} />
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={controlPrimaryButton}
              disabled={!runContext || !text.trim() || unsaved || judging}
              onClick={submit}
            >
              {judging && <Loader2 aria-hidden="true" className="animate-spin" />}
              {judging ? t('Checking...') : selfTest ? t('Check my answer') : t('Check my retelling')}
            </button>
            <button type="button" className={controlButton} onClick={close}>
              {t('Cancel')}
            </button>
          </div>
        </>
      )}
      {phase === 'judged' && judged && (
        <div className="space-y-3">
          <blockquote
            lang={contentLanguage(judged.entry.retelling)}
            className="max-h-32 overflow-auto whitespace-pre-wrap break-words border-l-2 border-border pl-2 text-sm text-muted-foreground"
          >
            <ContentText text={judged.entry.retelling} />
          </blockquote>
          <p
            className={cn(
              'text-sm font-medium',
              !judged.entry.verdict.correct &&
                'text-destructive dark:text-[color:color-mix(in_oklab,oklch(var(--destructive)),oklch(var(--foreground)))]',
            )}
          >
            {judged.entry.verdict.correct ? t('You got the idea.') : t('Not quite yet.')}
          </p>
          {judged.entry.verdict.feedback && (
            <div className="prose prose-sm text-sm">
              <MarkdownRenderer content={plainSourceMarkers(judged.entry.verdict.feedback)} baseImagePath="" />
            </div>
          )}
          {judged.entry.verdict.comparison ? (
            <RetellComparison comparison={judged.entry.verdict.comparison} onExplore={onExplore} />
          ) : (
            <p className="text-xs text-muted-foreground">
              {t('The model returned only text. Try again to request a diagram.')}
            </p>
          )}
          <p className="text-xs text-muted-foreground" role="status">
            {judged.recording
              ? recordingText(judged.recording, t)
              : t('Saved on {{date}}', { date: new Date(judged.entry.created_at).toLocaleString() })}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={controlPrimaryButton}
              onClick={() => {
                setShowOriginal(false)
                documents.editRetell(retellId, {
                  judged: null,
                  focus: true,
                  ...(selfTest ? { text: '' } : {}),
                })
              }}
            >
              {selfTest ? t('Try again') : t('Retell again')}
            </button>
            <button type="button" className={controlButton} onClick={close}>
              {selfTest ? t('Finish self-test') : t('Show the explanation')}
            </button>
          </div>
        </div>
      )}
    </section>
  )
}

function recordingText(
  recording: VibeRetellRecording,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  switch (recording.kind) {
    case 'recorded':
      return t('Recorded as an answer on {{count}} knowledge points.', { count: recording.count })
    case 'already':
      return t('This question was already answered correctly, so it is not counted again.')
    case 'none':
      return t('None of your knowledge points appear here, so nothing was recorded.')
    case 'failed':
      return t('The retelling is saved, but it could not be recorded on your knowledge points.')
  }
}
