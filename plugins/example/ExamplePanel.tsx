import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Square } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { OperationError, type PluginClient, type WorkbenchPanelOwner } from '@skiplec/plugin'
import {
  EmptyState,
  MarkdownRenderer,
  Tooltip,
  cn,
  controlButton,
  controlField,
  controlIconButton,
  controlPrimaryButton,
  controlQuietButton,
  rowList,
} from '@skiplec/plugin/components'

type PluginDocumentList = Awaited<ReturnType<PluginClient['documents']['list']>>
type PluginDocumentSummary = PluginDocumentList['documents'][number]
type PluginDocumentContent = Awaited<ReturnType<PluginClient['documents']['get']>>
type AgentTurn = Awaited<ReturnType<PluginClient['agent']['cancel']>>
type AgentResult = Awaited<ReturnType<PluginClient['agent']['get']>>

export type ExamplePanelProps = {
  skiplec: PluginClient
  note: Pick<WorkbenchPanelOwner['note'], 'taskId' | 'title' | 'resourceScope'>
}

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
}

function errorReason(error: unknown): string {
  if (error instanceof OperationError) {
    return typeof error.detail === 'string' ? error.detail : error.message
  }
  return error instanceof Error ? error.message : String(error)
}

/** Fold agent turn events the way the server replays them into the answer text. */
function applyEvents(text: string, events: AgentResult['events']): string {
  let next = text
  for (const item of events) {
    const event = (item as { event?: { type?: string; delta?: unknown; step?: { kind?: string } } }).event
    if (!event) continue
    if (event.type === 'text' && typeof event.delta === 'string') next += event.delta
    else if (event.type === 'reset') next = ''
    else if (event.type === 'step' && event.step?.kind === 'note') next = ''
  }
  return next
}

async function loadDocuments(skiplec: PluginClient, taskId: string, signal: AbortSignal) {
  const link = `note:${taskId}`
  const [listed, answers] = await Promise.all([
    skiplec.documents.list({ link, collection: 'questions', limit: 1 }),
    skiplec.documents.list({ link, collection: 'answers' }),
  ])
  if (signal.aborted) throw abortError()
  const [summary] = listed.documents
  const questions = summary ? await skiplec.documents.get(summary.id) : null
  if (signal.aborted) throw abortError()
  return { questions, answers: answers.documents }
}

function ErrorRow({ reason, onRetry }: { reason: string; onRetry?: () => void }) {
  const { t } = useTranslation()
  return (
    <div role="alert" className="flex flex-col items-start gap-1.5 text-sm text-destructive">
      <span className="break-words">{reason}</span>
      {onRetry && (
        <button type="button" className={controlButton} onClick={onRetry}>
          {t('Retry')}
        </button>
      )}
    </div>
  )
}

function AnswerItem({ skiplec, document }: { skiplec: PluginClient; document: PluginDocumentSummary }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [markdown, setMarkdown] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!open || markdown !== null) return
    let active = true
    setLoading(true)
    setError(null)
    skiplec.documents
      .get(document.id)
      .then((content) => {
        if (active) setMarkdown(content.markdown)
      })
      .catch((reason) => {
        if (active) setError(errorReason(reason))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [open, markdown, attempt, skiplec, document.id])

  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <div className="py-1">
      <button
        type="button"
        className={cn(controlQuietButton, 'w-full justify-start text-left')}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Chevron aria-hidden="true" />
        <span className="min-w-0 truncate">{document.title}</span>
      </button>
      {open && (
        <div className="px-2 py-1 text-sm">
          {loading && markdown === null ? (
            <p className="text-muted-foreground">{t('Loading answer…')}</p>
          ) : error ? (
            <ErrorRow reason={error} onRetry={() => setAttempt((value) => value + 1)} />
          ) : markdown !== null ? (
            <MarkdownRenderer content={markdown} baseImagePath="" />
          ) : null}
        </div>
      )}
    </div>
  )
}

export function ExamplePanel({ skiplec, note }: ExamplePanelProps) {
  const { t } = useTranslation()
  const taskId = note.taskId
  const noteTitle = note.title
  const noteFile = note.resourceScope?.file_name

  const [questions, setQuestions] = useState<PluginDocumentContent | null>(null)
  const [answers, setAnswers] = useState<PluginDocumentSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [suggesting, setSuggesting] = useState(false)
  const [suggestError, setSuggestError] = useState<string | null>(null)
  const [question, setQuestion] = useState('')
  const [answerText, setAnswerText] = useState('')
  const [asking, setAsking] = useState(false)
  const [turnId, setTurnId] = useState<string | null>(null)
  const [stopping, setStopping] = useState(false)
  const [askError, setAskError] = useState<string | null>(null)
  const [lastQuestion, setLastQuestion] = useState<string | null>(null)
  const operations = useRef(new Set<AbortController>())

  // Switching notes drops everything the previous note was showing or running.
  useEffect(() => {
    const active = operations.current
    setQuestions(null)
    setAnswers([])
    setLoading(false)
    setLoadError(null)
    setSuggesting(false)
    setSuggestError(null)
    setQuestion('')
    setAnswerText('')
    setAsking(false)
    setStopping(false)
    setAskError(null)
    setLastQuestion(null)
    setTurnId(null)
    return () => {
      for (const controller of active) controller.abort()
      active.clear()
    }
  }, [taskId])

  useEffect(() => {
    if (!taskId) return
    const active = operations.current
    const controller = new AbortController()
    active.add(controller)
    setLoading(true)
    setLoadError(null)
    void loadDocuments(skiplec, taskId, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return
        setQuestions(result.questions)
        setAnswers(result.answers)
        setLoading(false)
      })
      .catch((error) => {
        if (controller.signal.aborted || isAbort(error)) return
        setLoadError(errorReason(error))
        setLoading(false)
      })
      .finally(() => {
        active.delete(controller)
      })
    return () => {
      controller.abort()
      active.delete(controller)
    }
  }, [skiplec, taskId, reload])

  const startOperation = useCallback(() => {
    const controller = new AbortController()
    operations.current.add(controller)
    return controller
  }, [])

  const refreshDocuments = useCallback(
    async (signal: AbortSignal) => {
      if (!taskId) return
      const result = await loadDocuments(skiplec, taskId, signal)
      if (signal.aborted) return
      setQuestions(result.questions)
      setAnswers(result.answers)
    },
    [skiplec, taskId],
  )

  async function suggest() {
    if (!taskId) return
    const controller = startOperation()
    setSuggesting(true)
    setSuggestError(null)
    try {
      await skiplec.call(
        'suggest_questions',
        { note_id: taskId, note_title: noteTitle, note_file: noteFile },
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
      await refreshDocuments(controller.signal)
    } catch (error) {
      if (controller.signal.aborted || isAbort(error)) return
      setSuggestError(errorReason(error))
    } finally {
      operations.current.delete(controller)
      if (!controller.signal.aborted) setSuggesting(false)
    }
  }

  async function followTurn(id: string, prompt: string) {
    // A failed stop also offers Retry while the turn is still being followed.
    if (asking) return
    const controller = startOperation()
    setAsking(true)
    setStopping(false)
    setAskError(null)
    setTurnId(id)
    setAnswerText('')
    try {
      const result = await skiplec.agent.follow(id, {
        signal: controller.signal,
        onEvents: (events) => {
          if (controller.signal.aborted) return
          setAnswerText((current) => applyEvents(current, events))
        },
      })
      if (controller.signal.aborted) return
      setTurnId(null)
      setAnswerText(result.content)
      if (result.status === 'failed') {
        setAskError(result.error ?? t('The answer failed.'))
        return
      }
      setQuestion((current) => (current.trim() === prompt ? '' : current))
      try {
        await refreshDocuments(controller.signal)
      } catch (error) {
        if (controller.signal.aborted || isAbort(error)) return
        setLoadError(errorReason(error))
      }
    } catch (error) {
      if (controller.signal.aborted || isAbort(error)) return
      setAskError(errorReason(error))
    } finally {
      operations.current.delete(controller)
      if (!controller.signal.aborted) {
        setAsking(false)
        setStopping(false)
      }
    }
  }

  async function askQuestion(text: string) {
    const prompt = text.trim()
    if (!taskId || !prompt || asking) return
    const controller = startOperation()
    setLastQuestion(prompt)
    setAsking(true)
    setStopping(false)
    setAskError(null)
    setAnswerText('')
    setTurnId(null)
    let nextTurnId: string | null = null
    try {
      const turn = await skiplec.call<AgentTurn>(
        'ask',
        { note_id: taskId, note_title: noteTitle, note_file: noteFile, question: prompt },
        { signal: controller.signal },
      )
      if (!controller.signal.aborted) nextTurnId = turn.turn_id
    } catch (error) {
      if (!controller.signal.aborted && !isAbort(error)) setAskError(errorReason(error))
    } finally {
      operations.current.delete(controller)
      if (!controller.signal.aborted && nextTurnId === null) setAsking(false)
    }
    if (controller.signal.aborted || nextTurnId === null) return
    await followTurn(nextTurnId, prompt)
  }

  async function stop() {
    if (!turnId) return
    const controller = startOperation()
    setStopping(true)
    setAskError(null)
    try {
      await skiplec.agent.cancel(turnId)
    } catch (error) {
      if (controller.signal.aborted || isAbort(error)) return
      setAskError(errorReason(error))
    } finally {
      operations.current.delete(controller)
      if (!controller.signal.aborted) setStopping(false)
    }
  }

  if (!taskId) return null

  const retryLoad = () => setReload((value) => value + 1)

  const suggestButton = (
    <button
      type="button"
      className={questions ? controlButton : controlPrimaryButton}
      disabled={suggesting}
      onClick={() => void suggest()}
    >
      {suggesting ? t('Generating…') : questions ? t('Regenerate questions') : t('Suggest questions')}
    </button>
  )

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-3 py-3">
        <section className="flex flex-col gap-2" aria-label={t('Questions')}>
          {questions ? (
            <>
              <div className="min-w-0 text-sm">
                <MarkdownRenderer content={questions.markdown} baseImagePath="" />
              </div>
              <div className="flex flex-col items-start gap-2">{suggestButton}</div>
            </>
          ) : loadError ? (
            <ErrorRow reason={loadError} onRetry={retryLoad} />
          ) : loading ? (
            <p className="text-sm text-muted-foreground">{t('Loading questions…')}</p>
          ) : (
            <EmptyState title={t('No questions yet')} action={suggestButton}>
              {t('Generating questions calls the model for this note.')}
            </EmptyState>
          )}
          {loadError && questions && <ErrorRow reason={loadError} onRetry={retryLoad} />}
          {suggestError && <ErrorRow reason={suggestError} onRetry={() => void suggest()} />}
        </section>

        <section className="flex flex-col gap-2" aria-label={t('Ask a question about this note')}>
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              void askQuestion(question)
            }}
          >
            <input
              type="text"
              className={cn(controlField, 'h-8')}
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              placeholder={t('Ask a question about this note')}
              aria-label={t('Ask a question about this note')}
            />
            {asking ? (
              <Tooltip>
                <button
                  type="button"
                  className={controlIconButton}
                  aria-label={t('Stop')}
                  disabled={stopping || !turnId}
                  onClick={() => void stop()}
                >
                  <Square aria-hidden="true" />
                </button>
              </Tooltip>
            ) : (
              <button type="submit" className={controlPrimaryButton} disabled={question.trim() === ''}>
                {t('Ask')}
              </button>
            )}
          </form>
          {answerText !== '' && (
            <div className="whitespace-pre-wrap break-words text-sm" aria-live="polite">
              {answerText}
            </div>
          )}
          {askError && (
            <ErrorRow
              reason={askError}
              onRetry={
                turnId
                  ? () => void followTurn(turnId, lastQuestion ?? '')
                  : lastQuestion
                    ? () => void askQuestion(lastQuestion)
                    : undefined
              }
            />
          )}
        </section>

        <section className="flex flex-col gap-2" aria-label={t('Saved answers')}>
          <h3 className="text-xs font-medium text-muted-foreground">{t('Saved answers')}</h3>
          {answers.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('No answers yet.')}</p>
          ) : (
            <div className={rowList}>
              {answers.map((document) => (
                <AnswerItem key={document.id} skiplec={skiplec} document={document} />
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
