import { ContentText } from '@/components/ContentText'
import { contentLabel } from '@/lib/contentLabel'
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { ArrowLeft, Check, Loader2 } from 'lucide-react'
import {
  controlButton,
  controlPrimaryButton,
  controlQuietButton,
  controlSegmentButton,
  controlSegmentTrack,
  pageFrame,
  pageTitle,
  rowList,
} from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import { DefaultModelNotice } from '../../components/DefaultModelNotice'
import { KnowledgeSuggestionNotice } from '../../components/KnowledgeSuggestionNotice'
import { UserModelSelector } from '../../components/UserModelSelector'
import { useModelCatalog } from '../../contexts/ModelCatalogContext'
import { automaticChoice, blockNotice, modelBlock } from '../../lib/modelCatalog'
import { useOptionalEndpointConfig } from '../../contexts/EndpointConfigContext'
import { useMissingDefaults, usePurposeModelSelection } from '../../hooks/usePurposeModelSelection'
import { captureError } from '../../lib/errors'
import { ApiError } from '../../services/api/client'
import { apiService } from '../../services/api'
import type {
  GenerationModelSelection,
  RegenerateCatalog,
  RegenerateSourceTag,
  RegenerateStep,
  RegenerateStepAction,
  RegenerateStepwiseMessage,
  TaskCall,
  TaskStatus,
} from '../../services/api'
import { clearCacheByPattern } from '../../services/cacheService'
import type { ChapterStreamState } from '../../types'
import { ChapterStreamView } from './ChapterStreamView'
import { applyChapterStreamMessage } from './chapterStream'
import { explainError } from '../../lib/providerErrors'
import { useTranscriptionIssue } from '../../hooks/useTranscriptionIssue'
import { TranscriptionNotice } from '../../components/TranscriptionNotice'

type StepRunStatus = 'queued' | 'running' | 'done' | 'kept' | 'skipped' | 'failed'

interface StepRunState {
  status: StepRunStatus
  progress: number
  tokens?: number
  detail?: string
}

interface RunResult {
  updated: boolean
  keptCurrent?: boolean
  calls?: {
    note: TaskCall[]
    sources: Record<string, TaskCall[]>
  }
}

interface RunError {
  /** The server refused the dispatch before the task started, so the submitted plan stays. */
  dispatchRejected?: boolean
  message: string
  stepId?: string
  stepTitle?: string
}

const SOURCE_TAGS: ReadonlySet<string> = new Set(['slides', 'media'])

function parseChanged(raw: string | null): Set<RegenerateSourceTag> | null {
  if (raw === null) return null
  const kinds = new Set<RegenerateSourceTag>()
  for (const part of raw.split(',')) {
    const kind = part.trim().toLowerCase()
    if (SOURCE_TAGS.has(kind)) kinds.add(kind as RegenerateSourceTag)
  }
  return kinds
}

const OUTLINE_PRESELECTED_KINDS = new Set<RegenerateStep['kind']>(['outline', 'chapter', 'repair'])

/** Preselect Regenerate for steps reading the changed sources; with no query, all regenerable steps. */
function initialActions(
  steps: RegenerateStep[],
  changed: Set<RegenerateSourceTag> | null,
  outlineOnly: boolean,
): Record<string, RegenerateStepAction> {
  const actions: Record<string, RegenerateStepAction> = {}
  for (const step of steps) {
    if (outlineOnly) {
      actions[step.id] = OUTLINE_PRESELECTED_KINDS.has(step.kind)
        ? step.can_regenerate
          ? 'regenerate'
          : 'keep'
        : step.can_keep
          ? 'keep'
          : step.can_regenerate
            ? 'regenerate'
            : 'keep'
      continue
    }
    const readsChanged = changed !== null && step.reads.some((tag) => changed.has(tag))
    if (changed === null || readsChanged) {
      actions[step.id] = step.can_regenerate ? 'regenerate' : 'keep'
    } else if (step.can_keep) {
      actions[step.id] = 'keep'
    } else {
      actions[step.id] = step.can_regenerate ? 'regenerate' : 'keep'
    }
  }
  return actions
}

function actionAvailable(step: RegenerateStep, action: RegenerateStepAction): boolean {
  return action === 'keep' ? step.can_keep : step.can_regenerate
}

const REUSED_CHAPTER = 'Reused the finished chapter from the previous run'

function isSourceModelPurpose(
  purpose: string | null,
): purpose is 'slide_parsing' | 'lecture_parsing' {
  return purpose === 'slide_parsing' || purpose === 'lecture_parsing'
}

function isSourceStep(step: RegenerateStep): boolean {
  return step.kind === 'slides' || step.kind === 'transcript' || step.kind === 'screenshots'
}

function classifyStep(step: RegenerateStep, state: StepRunState, calls: RunResult['calls'], onlyNoteStep: boolean) {
  if (state.detail === REUSED_CHAPTER) return { outcome: 'reused' }
  if (isSourceStep(step)) {
    const sourceCalls = calls?.sources[step.kind]
    if (step.model_purpose && sourceCalls?.length === 0) return { outcome: 'withoutCall' }
    return { outcome: 'regenerated', calls: sourceCalls }
  }
  const regenerated = { outcome: 'regenerated', calls: calls?.note }
  if ((state.tokens ?? 0) > 0) return regenerated
  // Task calls identify the writer for a single note or the sole active note step, even at zero tokens.
  if (calls?.note.length && (step.kind === 'note' || onlyNoteStep)) return regenerated
  if (calls && !calls.note.some((call) => call.estimated || call.tokens === null)) return { outcome: 'withoutCall' }
  // Chapters and single notes require a writer. Outline and repair may finish without a call.
  if (step.kind === 'chapter' || step.kind === 'note') return regenerated
  return { outcome: 'finished' }
}

function sourceTaskIdsForRun(
  tasks: TaskStatus[],
  folder: string,
  taskId: string,
  kinds: Set<string>,
): Record<string, string> {
  const run = tasks.find((task) => task.task_id === taskId)
  if (!run) return {}
  const started = Date.parse(run.created_at)
  const latest = new Map<string, TaskStatus>()
  for (const task of tasks) {
    const kind = task.result?.workflow?.stepwise_source
    if (!kind || !kinds.has(kind) || task.short_id !== folder) continue
    const created = Date.parse(task.created_at)
    const previous = latest.get(kind)
    if (created >= started && (!previous || created > Date.parse(previous.created_at))) latest.set(kind, task)
  }
  return Object.fromEntries([...latest].map(([kind, task]) => [kind, task.task_id]))
}

/** Replay the choices of an unfinished run, keeping each step on an action the catalog allows. */
function unfinishedActions(
  steps: RegenerateStep[],
  unfinished: NonNullable<RegenerateCatalog['unfinished']>,
): Record<string, RegenerateStepAction> {
  const chosen = new Map(unfinished.steps.map((step) => [step.id, step.action]))
  const actions: Record<string, RegenerateStepAction> = {}
  for (const step of steps) {
    const action = chosen.get(step.id)
    actions[step.id] =
      action && actionAvailable(step, action)
        ? action
        : step.can_keep
          ? 'keep'
          : step.can_regenerate
            ? 'regenerate'
            : 'keep'
  }
  return actions
}

/**
 * `/notes/:taskFolder/regenerate`: choose Keep or Regenerate for every pipeline step of a note.
 * Only selected steps run and bill; progress, live chapter drafts and the result stream in place.
 */
export function NoteRegeneratePage(): JSX.Element {
  const { t } = useTranslation()
  const { taskFolder = '' } = useParams()
  const [searchParams] = useSearchParams()
  const changedParam = searchParams.get('changed')
  const stepsParam = searchParams.get('steps')
  const changed = useMemo(() => parseChanged(changedParam), [changedParam])
  const outlineOnly = useMemo(
    () => (stepsParam ?? '').split(',').some((part) => part.trim().toLowerCase() === 'outline'),
    [stepsParam],
  )

  const [loadedCatalog, setCatalog] = useState<RegenerateCatalog | null>(null)
  // The API names fixed steps in English; chapter titles and summaries are the note's own words.
  const catalog = useMemo(
    () =>
      loadedCatalog && {
        ...loadedCatalog,
        steps: loadedCatalog.steps.map((step) =>
          step.kind === 'chapter' ? step : { ...step, title: t(step.title), description: t(step.description) },
        ),
      },
    [loadedCatalog, t],
  )
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadNonce, setLoadNonce] = useState(0)
  const [actions, setActions] = useState<Record<string, RegenerateStepAction>>({})
  const [sourceSelections, setSourceSelections] = useState<Record<string, GenerationModelSelection>>({})

  const [phase, setPhase] = useState<'idle' | 'running' | 'done' | 'error'>('idle')
  const [stepStates, setStepStates] = useState<Record<string, StepRunState>>({})
  const [chapterStream, setChapterStream] = useState<ChapterStreamState>()
  const [contentPreview, setContentPreview] = useState('')
  const [error, setError] = useState<RunError | null>(null)
  const [result, setResult] = useState<RunResult | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const runIdRef = useRef(0)
  const errorRef = useRef<RunError | null>(null)
  const doneRef = useRef(false)
  const modelFieldId = useId()
  const tokenHintId = useId()

  const endpointConfig = useOptionalEndpointConfig()
  const endpoints = endpointConfig?.endpoints
  const { sources: catalogSources, status: catalogStatus } = useModelCatalog()
  const missingDefaults = useMissingDefaults()
  const rememberedWriter =
    loadedCatalog && loadedCatalog.task_folder === taskFolder ? loadedCatalog.writer : null
  const modelSelection = usePurposeModelSelection('note_generation', {
    resetKey: taskFolder,
    remembered: rememberedWriter,
  })
  const selectModel = modelSelection.select
  const selectedModel = modelSelection.model
  const writerSelection: GenerationModelSelection | null =
    selectedModel && modelSelection.provider
      ? { model: selectedModel, provider: modelSelection.provider }
      : null
  const unfinished = catalog?.unfinished ?? null
  const running = phase === 'running'
  const done = phase === 'done'
  const locked = running || done
  const transcriptStepRegenerating = Boolean(
    catalog?.steps.some((step) => step.kind === 'transcript' && actions[step.id] === 'regenerate'),
  )
  // The catalog covers both speech and subtitle imports. Dispatch checks which input needs STT.
  const transcription = useTranscriptionIssue(transcriptStepRegenerating && !done)

  useEffect(() => {
    let active = true
    setLoading(true)
    setLoadError(null)
    apiService
      .getRegenerateCatalog(taskFolder)
      .then((data) => {
        if (!active) return
        setCatalog(data)
        if (data.unfinished) {
          setActions(unfinishedActions(data.steps, data.unfinished))
          if (data.unfinished.model) selectModel(data.unfinished.model, data.unfinished.provider)
        } else {
          setActions(initialActions(data.steps, changed, outlineOnly))
        }
      })
      .catch((err: unknown) => {
        if (!active) return
        setCatalog(null)
        setLoadError(err instanceof Error && err.message ? err.message : 'Could not load regeneration steps.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [taskFolder, changed, outlineOnly, loadNonce, selectModel])

  // Leaving the page or switching notes cancels the stream, resets run state and ignores late events.
  useEffect(() => {
    runIdRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    doneRef.current = false
    errorRef.current = null
    setSourceSelections({})
    setPhase('idle')
    setStepStates({})
    setChapterStream(undefined)
    setContentPreview('')
    setError(null)
    setResult(null)
    return () => {
      runIdRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [taskFolder])

  const stepById = useMemo(() => new Map((catalog?.steps ?? []).map((step) => [step.id, step])), [catalog])

  // The stream can report a timeout for all chapters, which has no individual catalog row.
  const failedStepTitle = error?.stepId === 'chapters'
    ? t('Chapters')
    : (error?.stepId && stepById.get(error.stepId)?.title) || error?.stepTitle
  const failureMessage = error && explainError(error.message, (key, options) =>
    t(key, failedStepTitle && options?.stepTitle ? { ...options, stepTitle: failedStepTitle } : options),
  )
  const completed = done ? catalog?.steps.filter((step) => stepStates[step.id]?.status === 'done') ?? [] : []
  // New chapters can finish before the refreshed catalog includes them.
  const onlyNoteStep = done && Object.entries(stepStates).filter(([id, state]) => {
    const step = stepById.get(id)
    return state.status === 'done' && state.detail !== REUSED_CHAPTER && (!step || !isSourceStep(step))
  }).length === 1
  const outcomes = new Map(completed.map((step) => [
    step.id, classifyStep(step, stepStates[step.id], result?.calls, onlyNoteStep),
  ]))
  const regenerated = completed.filter((step) => outcomes.get(step.id)?.outcome === 'regenerated')
  const reused = completed.filter((step) => outcomes.get(step.id)?.outcome === 'reused')
  const withoutCall = completed.filter((step) => outcomes.get(step.id)?.outcome === 'withoutCall')
  const finished = completed.filter((step) => outcomes.get(step.id)?.outcome === 'finished')

  const selectedRegenerate = useMemo(
    () => (catalog?.steps ?? []).filter((step) => actions[step.id] === 'regenerate'),
    [catalog, actions],
  )
  const needsNoteModel = selectedRegenerate.some((step) => step.model_purpose === 'note_generation')
  const invalidStep = (catalog?.steps ?? []).some((step) => {
    const action = actions[step.id] ?? 'keep'
    return !actionAvailable(step, action)
  })
  const noRegenerate = catalog !== null && selectedRegenerate.length === 0
  const writerBlock =
    needsNoteModel && catalogStatus === 'ready' && selectedModel && modelSelection.provider
      ? modelBlock(catalogSources, 'note_generation', modelSelection.provider, selectedModel)
      : null
  const missingModel = needsNoteModel && (
    catalogStatus !== 'ready' ||
    !selectedModel ||
    !modelSelection.provider ||
    writerBlock !== null
  )
  function sourceChoice(step: RegenerateStep): GenerationModelSelection | null {
    const chosen = sourceSelections[step.id]
    if (chosen) return chosen
    if (step.provider) return { model: step.model ?? '', provider: step.provider }
    if (!isSourceModelPurpose(step.model_purpose)) return null
    return automaticChoice(catalogSources, step.model_purpose)
      ?? (step.model ? { model: step.model, provider: '' } : null)
  }
  const unavailableSource = selectedRegenerate.some((step) => {
    if (!isSourceModelPurpose(step.model_purpose)) return false
    const choice = sourceChoice(step)
    return (
      catalogStatus !== 'ready' ||
      !choice ||
      !choice.model ||
      !choice.provider ||
      modelBlock(catalogSources, step.model_purpose, choice.provider, choice.model) !== null
    )
  })

  let submitHint: string | null = null
  if (catalog) {
    if (invalidStep) submitHint = t('Choose a valid action for every step.')
    else if (noRegenerate) submitHint = t('Choose at least one step to regenerate.')
    else if (missingModel && !missingDefaults) {
      if (!selectedModel || !modelSelection.provider) submitHint = t('Choose a note generation model.')
      else if (writerBlock) submitHint = blockNotice(writerBlock, t)
    }
  }
  const canSubmit = catalog !== null && !locked && submitHint === null && !missingModel && !unavailableSource
  const showLoading = loading && (!catalog || catalog.task_folder !== taskFolder)

  const overallProgress = useMemo(() => {
    if (!catalog || !running) return 0
    const total = catalog.steps.length || 1
    const done = catalog.steps.reduce((sum, step) => {
      const state = stepStates[step.id]
      if (!state) return sum
      if (state.status === 'done' || state.status === 'kept' || state.status === 'skipped') return sum + 1
      if (state.status === 'running') return sum + state.progress / 100
      return sum
    }, 0)
    return Math.round((done / total) * 100)
  }, [catalog, running, stepStates])

  const noteHref = `/html-notes?note=${encodeURIComponent(catalog?.task_folder ?? taskFolder)}`

  function setAction(stepId: string, action: RegenerateStepAction): void {
    setActions((prev) => ({ ...prev, [stepId]: action }))
  }

  function sourceLabel(tag: RegenerateSourceTag): string {
    return tag === 'slides' ? t('lecture slides') : t('video and audio')
  }

  function formatModels(calls: TaskCall[]): string {
    return calls.map(({ model, endpoint }) => {
      const name = endpoints?.find((item) => item.endpoint_id === endpoint)?.display_name || endpoint
      return `${model} · ${name}`
    }).join(', ')
  }

  function modelLabel(step: RegenerateStep): string | null {
    if (!done) return step.model ? t('Model: {{model}}', { model: step.model }) : null
    const calls = outcomes.get(step.id)?.calls
    return calls?.length ? t('Model: {{model}}', { model: formatModels(calls) }) : null
  }

  function dependencyHint(step: RegenerateStep): string | null {
    if (step.depends_on.length === 0) return null
    const titles = (ids: string[]) => ids.map((id) => stepById.get(id)?.title ?? id).join(', ')
    const regenerated = step.depends_on.filter((id) => actions[id] === 'regenerate')
    if (regenerated.length > 0) {
      if (actions[step.id] === 'keep') {
        return t('{{steps}} will be regenerated, while this step stays kept.', { steps: titles(regenerated) })
      }
      return t('Uses the regenerated output of {{steps}}.', { steps: titles(regenerated) })
    }
    return t('Uses the saved output of {{steps}}.', { steps: titles(step.depends_on) })
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!catalog || !canSubmit) return

    runIdRef.current += 1
    const runId = runIdRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    errorRef.current = null
    doneRef.current = false

    setPhase('running')
    setError(null)
    setResult(null)
    setChapterStream(undefined)
    setContentPreview('')
    setStepStates(
      Object.fromEntries(
        catalog.steps.map((step) => [
          step.id,
          {
            status: actions[step.id] === 'regenerate' ? 'queued' : 'kept',
            progress: 0,
          } satisfies StepRunState,
        ]),
      ),
    )

    const noteModel = needsNoteModel
      ? { model: selectedModel, provider: modelSelection.provider }
      : { model: '', provider: '' }
    const folder = catalog.task_folder
    const completedSources = new Set<string>()
    const steps = catalog.steps.map((step) => {
      const regenerate = actions[step.id] === 'regenerate'
      const choice = regenerate && isSourceModelPurpose(step.model_purpose) ? sourceChoice(step) : null
      return {
        id: step.id,
        ...(choice ? { model: choice.model, provider: choice.provider } : undefined),
        action: regenerate ? ('regenerate' as const) : ('keep' as const),
      }
    })
    const outlineRegenerated = actions.outline === 'regenerate'
    const selectedChapterIds = new Set(
      catalog.steps
        .filter(
          (step) =>
            step.kind === 'chapter' &&
            step.chapter_id !== null &&
            actions[step.id] === 'regenerate',
        )
        .map((step) => step.chapter_id),
    )

    async function loadRunCalls(taskId: string): Promise<void> {
      try {
        const sources = completedSources.size
          ? sourceTaskIdsForRun((await apiService.getAllTasks()).tasks, folder, taskId, completedSources)
          : {}
        if (runIdRef.current !== runId) return
        const { calls } = await apiService.getTaskCalls([taskId, ...Object.values(sources)])
        if (runIdRef.current !== runId) return
        const forTask = (id: string) => calls.filter((call) => call.task_id === id)
        const runCalls = {
          note: forTask(taskId),
          sources: Object.fromEntries(Object.entries(sources).map(([kind, id]) => [kind, forTask(id)])),
        }
        setResult((current) => current && { ...current, calls: runCalls })
      } catch (err) {
        if (runIdRef.current === runId) captureError(err, 'regenerate-task-calls')
      }
    }

    function handleMessage(msg: RegenerateStepwiseMessage): void {
      if (runIdRef.current !== runId) return
      switch (msg.type) {
        case 'step_start':
          if (!msg.step_id) break
          setStepStates((prev) => ({
            ...prev,
            [msg.step_id as string]: { ...(prev[msg.step_id as string] ?? { progress: 0 }), status: 'running', progress: 0 },
          }))
          break
        case 'step_progress':
          if (!msg.step_id) break
          setStepStates((prev) => ({
            ...prev,
            [msg.step_id as string]: {
              ...(prev[msg.step_id as string] ?? { status: 'running', progress: 0 }),
              status: 'running',
              progress: Math.max(0, Math.min(100, msg.progress ?? 0)),
            },
          }))
          break
        case 'step_done': {
          if (!msg.step_id) break
          const step = stepById.get(msg.step_id)
          if (step && isSourceStep(step) && msg.status === 'done') completedSources.add(step.kind)
          setStepStates((prev) => {
            const current = prev[msg.step_id as string] ?? { status: 'queued', progress: 0 }
            const status: StepRunStatus =
              msg.status === 'kept' ? 'kept' : msg.status === 'skipped' ? 'skipped' : 'done'
            return {
              ...prev,
              [msg.step_id as string]: {
                ...current,
                status,
                progress: status === 'done' ? 100 : current.progress,
                tokens: msg.tokens,
                detail: msg.detail,
              },
            }
          })
          break
        }
        case 'outline': {
          const chapters = outlineRegenerated
            ? (msg.chapters ?? [])
            : (msg.chapters ?? []).filter((chapter) => selectedChapterIds.has(chapter.id))
          setChapterStream((prev) => applyChapterStreamMessage(prev, { ...msg, chapters }))
          break
        }
        case 'chapter_text':
        case 'chapter_done':
        case 'stage':
          setChapterStream((prev) => applyChapterStreamMessage(prev, msg))
          break
        case 'content':
          setContentPreview((prev) => prev + (msg.content ?? ''))
          break
        case 'done':
          doneRef.current = true
          setPhase('done')
          setResult({ updated: Boolean(msg.updated), keptCurrent: msg.kept_current === true })
          if (msg.task_id) void loadRunCalls(msg.task_id)
          setLoadNonce((n) => n + 1)
          void clearCacheByPattern(`markdown_${folder}`).catch(() => undefined)
          void clearCacheByPattern(`all_pages_${folder}`).catch(() => undefined)
          break
        case 'error': {
          const runError: RunError = {
            message: msg.message || 'An internal error occurred during regeneration',
            stepId: msg.step_id,
            stepTitle: msg.step_title,
          }
          errorRef.current = runError
          setError(runError)
          if (msg.step_id) {
            const failedStepId = msg.step_id
            setStepStates((prev) => ({
              ...prev,
              [failedStepId]: {
                ...(prev[failedStepId] ?? { progress: 0 }),
                status: 'failed',
              },
            }))
          }
          setPhase('error')
          setLoadNonce((n) => n + 1)
          break
        }
        default:
          break
      }
    }

    try {
      await apiService.regenerateNoteStepsStream(
        folder,
        {
          steps,
          ...noteModel,
          language: unfinished?.language || catalog.language,
        },
        handleMessage,
        controller.signal,
      )
      if (runIdRef.current !== runId || controller.signal.aborted) return
      if (doneRef.current) return
      setPhase((current) => (current === 'running' ? 'error' : current))
      if (!errorRef.current) {
        const connectionError: RunError = { message: 'The regeneration stream ended before it finished.' }
        errorRef.current = connectionError
        setError(connectionError)
        setLoadNonce((n) => n + 1)
      }
    } catch (err: unknown) {
      if (runIdRef.current !== runId || controller.signal.aborted) return
      if (!errorRef.current) {
        const dispatchRejected = err instanceof ApiError && err.modelRejection !== undefined
        const runError: RunError = {
          dispatchRejected,
          message: err instanceof Error && err.message ? err.message : 'Could not start regeneration.',
        }
        errorRef.current = runError
        setError(runError)
        // A dispatch refusal leaves the saved run untouched. Keep the choices the user just submitted.
        if (dispatchRejected) {
          setStepStates({})
          setChapterStream(chapterStream)
          setContentPreview(contentPreview)
        } else {
          setLoadNonce((n) => n + 1)
        }
      }
      setPhase('error')
    } finally {
      if (runIdRef.current === runId) abortRef.current = null
    }
  }

  function statusText(step: RegenerateStep, state: StepRunState): string {
    switch (state.status) {
      case 'queued':
        return t('Queued')
      case 'running':
        return t('Running {{progress}}%', { progress: state.progress })
      case 'done':
        return done && outcomes.get(step.id)?.outcome !== 'regenerated' ? t('Finished') : t('Regenerated')
      case 'kept':
        return t('Kept')
      case 'skipped':
        return t('Skipped')
      case 'failed':
        return t('Failed')
    }
  }

  return (
    <section className={cn(pageFrame, 'max-w-3xl text-foreground')}>
      <Link to={noteHref} className={cn(controlQuietButton, '-ml-2 self-start')}>
        <ArrowLeft aria-hidden="true" />
        {t('Back to note')}
      </Link>

      <h1 className={pageTitle}>{t('Regenerate Note')}</h1>
      {showLoading && <p role="status" className="text-sm text-muted-foreground">{t('Loading steps…')}</p>}

      {!showLoading && loadError && (
        <div role="alert">
          <p className="text-sm text-destructive">{explainError(loadError, t)}</p>
          <button type="button" className={cn(controlButton, 'mt-3')} onClick={() => setLoadNonce((n) => n + 1)}>
            {t('Try again')}
          </button>
        </div>
      )}

      {!showLoading && !loadError && catalog && (
        <form className="space-y-block [overflow-wrap:anywhere]" onSubmit={(event) => void handleSubmit(event)} noValidate>
          {done ? (
            completed.length > 0 && (
              <div className="space-y-tight text-sm text-muted-foreground">
                {regenerated.length > 0 && (
                  <p>{t('Regenerated in this run: {{steps}}.', {
                    steps: regenerated.map((step) => step.title).join(', '),
                  })}</p>
                )}
                {withoutCall.length > 0 && (
                  <p>{t('Finished without a model call: {{steps}}.', {
                    steps: withoutCall.map((step) => step.title).join(', '),
                  })}</p>
                )}
                {reused.length > 0 && (
                  <p>{t('Reused from the previous run: {{steps}}.', {
                    steps: reused.map((step) => step.title).join(', '),
                  })}</p>
                )}
                {finished.length > 0 && (
                  <>
                    <p>{t('Finished: {{steps}}.', { steps: finished.map((step) => step.title).join(', ') })}</p>
                    {result?.calls && (
                      <p>{t(
                        'The provider reported no token usage, so model calls cannot be matched to these steps. This note run used {{models}}.',
                        { models: formatModels(result.calls.note) },
                      )}</p>
                    )}
                  </>
                )}
              </div>
            )
          ) : unfinished ? (
            <p className="text-sm text-muted-foreground">
              {unfinished.finished_chapters.length > 0
                ? t(
                    'The last regeneration did not finish. Finished chapters kept: {{count}}. Continue with the same choices to reuse them without another model call; a chapter runs again only when its inputs changed.',
                    { count: unfinished.finished_chapters.length },
                  )
                : t('The last regeneration did not finish. Your previous choices are selected again.')}
            </p>
          ) : outlineOnly ? (
            <p className="text-sm text-muted-foreground">
              {t('Outline, every chapter and render repair are preselected to regenerate; sources stay kept.')}
            </p>
          ) : changed === null ? (
            <p className="text-sm text-muted-foreground">
              {t('All steps are preselected to regenerate. Choose Keep for the steps you want to reuse.')}
            </p>
          ) : changed.size > 0 ? (
            <p className="text-sm text-muted-foreground">
              {t('Changed sources: {{sources}}. Steps that read them are preselected to regenerate.', {
                sources: [...changed].map(sourceLabel).join(', '),
              })}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">
              {t('No changed sources matched this note; choose the steps to regenerate.')}
            </p>
          )}

          <ol className={rowList}>
            {catalog.steps.map((step) => {
              const runState = stepStates[step.id]
              const action = done ? (runState?.status === 'done' ? 'regenerate' : 'keep') : actions[step.id] ?? 'keep'
              const model = modelLabel(step)
              const selection = sourceChoice(step)
              const hint = done ? null : dependencyHint(step)
              const titleId = `regenerate-step-${step.id}`
              return (
                <li key={step.id} className="py-row first:pt-0 last:pb-0">
                  <div className="flex flex-col items-start justify-between gap-row sm:flex-row">
                    <div className="min-w-0 space-y-tight sm:flex-1">
                      <h2
                        {...contentLabel(step.kind === 'chapter' ? step.title : undefined)}
                        id={titleId}
                        className="font-medium text-foreground"
                      >
                        {step.title}
                      </h2>
                      {step.description && (
                        <p
                          {...contentLabel(step.kind === 'chapter' ? step.description : undefined)}
                          className="text-sm text-muted-foreground"
                        >
                          {step.description}
                        </p>
                      )}
                      {step.kind === 'transcript' && action === 'regenerate' && !locked && (
                        <>
                          {transcription.status === 'checking' && (
                            <p role="status" className="text-xs text-muted-foreground">
                              {t('Checking the transcription settings.')}
                            </p>
                          )}
                          {transcription.status === 'failed' && (
                            <div role="alert" className="flex items-center gap-row text-xs text-destructive">
                              <span>{t('Could not check the transcription settings.')}</span>
                              <button type="button" onClick={transcription.refresh} className={controlButton}>
                                {t('Retry')}
                              </button>
                            </div>
                          )}
                          {transcription.issue && <TranscriptionNotice issue={transcription.issue} />}
                        </>
                      )}
                      {(step.reads.length > 0 || model) && (
                        <p className="text-xs text-muted-foreground">
                          {step.reads.length > 0 && t('Reads {{sources}}', { sources: step.reads.map(sourceLabel).join(', ') })}
                          {step.reads.length > 0 && model && ' · '}
                          {model && <span {...contentLabel(model)}>{model}</span>}
                        </p>
                      )}
                      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
                      {!step.can_keep && !step.can_regenerate && (
                        <p className="text-xs text-destructive">{t('This step has no available action.')}</p>
                      )}
                      {!step.can_keep && step.can_regenerate && (
                        <p className="text-xs text-muted-foreground">{t('No saved output to keep.')}</p>
                      )}
                      {step.can_keep && !step.can_regenerate && (
                        <p className="text-xs text-muted-foreground">
                          {t('Cannot run from the current sources.')}
                        </p>
                      )}
                      {step.stale && (
                        <p className="text-xs text-muted-foreground">
                          {step.kind === 'slides' || step.kind === 'screenshots'
                            ? t(
                                'The saved output comes from an earlier source. Regenerating reuses what did not change.',
                              )
                            : t('The saved output comes from an earlier source.')}
                        </p>
                      )}
                    </div>

                    <div
                      role="group"
                      aria-labelledby={titleId}
                      className={cn(controlSegmentTrack, 'shrink-0', locked && 'pointer-events-none opacity-60')}
                    >
                      <button
                        type="button"
                        aria-pressed={action === 'keep'}
                        disabled={locked || !step.can_keep}
                        onClick={() => setAction(step.id, 'keep')}
                        className={controlSegmentButton}
                      >
                        {t('Keep')}
                      </button>
                      <button
                        type="button"
                        aria-pressed={action === 'regenerate'}
                        disabled={locked || !step.can_regenerate}
                        onClick={() => setAction(step.id, 'regenerate')}
                        className={controlSegmentButton}
                      >
                        {t('Regenerate')}
                      </button>
                    </div>
                  </div>

                  {!done && action === 'regenerate' && isSourceModelPurpose(step.model_purpose) && (
                    <div className="mt-3 max-w-xs">
                      <UserModelSelector
                        purpose={step.model_purpose}
                        selectedModel={selection?.model ?? ''}
                        selectedProvider={selection?.provider || undefined}
                        onModelSelect={(model, provider) =>
                          setSourceSelections((prev) => ({ ...prev, [step.id]: { model, provider } }))
                        }
                        disabled={locked}
                      />
                    </div>
                  )}

                  {runState && (
                    <div className="mt-3 space-y-2">
                      <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        {runState.status === 'running' && (
                          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                        )}
                        {runState.status === 'done' && <Check className="size-3.5" aria-hidden="true" />}
                        <span>{statusText(step, runState)}</span>
                        {runState.tokens !== undefined && runState.tokens > 0 && (
                          <span>· {t('Tokens used: {{tokens}}', { tokens: runState.tokens })}</span>
                        )}
                        {runState.detail && <span>· {t(runState.detail)}</span>}
                      </p>
                      {runState.status === 'running' && (
                        <div
                          role="progressbar"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={runState.progress}
                          aria-label={t('Progress for {{step}}', { step: step.title })}
                          className="h-1.5 overflow-hidden rounded-full bg-foreground/10"
                        >
                          <div
                            className="h-full rounded-full bg-foreground transition-[width]"
                            style={{ width: `${runState.progress}%` }}
                          />
                        </div>
                      )}
                    </div>
                  )}
                </li>
              )
            })}
          </ol>

          {!done && needsNoteModel && (
            <div className={cn('space-y-tight', locked && 'opacity-60')}>
              <label htmlFor={modelFieldId} className="text-xs text-muted-foreground">
                {t('Note Generation Model')}
              </label>
              <DefaultModelNotice model={selectedModel} />
              <UserModelSelector
                id={modelFieldId}
                disabled={locked}
                purpose="note_generation"
                selectedModel={selectedModel}
                selectedProvider={modelSelection.provider || undefined}
                onModelSelect={selectModel}
              />
              {catalog.suggest_points !== false && <KnowledgeSuggestionNotice writer={writerSelection} />}
            </div>
          )}

          {running && (
            <div className="space-y-2" role="status" aria-live="polite">
              <p className="text-sm text-muted-foreground">
                {t('Regenerating selected steps… {{progress}}%', { progress: overallProgress })}
              </p>
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={overallProgress}
                aria-label={t('Regeneration progress')}
                className="h-1.5 overflow-hidden rounded-full bg-foreground/10"
              >
                <div
                  className="h-full rounded-full bg-foreground transition-[width]"
                  style={{ width: `${overallProgress}%` }}
                />
              </div>
            </div>
          )}

          {error && (
            <div role="alert" className="space-y-tight">
              <p className="font-medium text-destructive">{t('Regeneration failed')}</p>
              {failedStepTitle && (
                <p className="text-sm text-foreground">{t('Failed step: {{step}}', { step: failedStepTitle })}</p>
              )}
              <p className="break-words text-sm text-muted-foreground">{failureMessage}</p>
              <p className="text-xs text-muted-foreground">
                {t('The selected steps did not finish. Your previous note is unchanged.')}
              </p>
            </div>
          )}

          {done && result && (
            <div role="status" className="space-y-row">
              <h2 className="font-serif text-xl">
                {result.updated ? t('Regeneration complete') : t('Selected steps finished')}
              </h2>
              <p className="text-sm text-muted-foreground">
                {result.keptCurrent
                  ? t('You edited this note while it was being generated, so your text stays. Open version history to view or use the generated version.')
                  : result.updated
                    ? t('Your note was updated.')
                    : t('Selected steps finished; your note is unchanged.')}
              </p>
              <Link to={noteHref} className={controlPrimaryButton}>
                {result.updated ? t('Open note') : t('Back to note')}
              </Link>
            </div>
          )}

          {!done && (
            <div className="flex flex-wrap items-center justify-end gap-row">
              <div className="space-y-tight text-sm sm:text-right">
                {submitHint && !running && <p className="text-destructive">{submitHint}</p>}
                <p id={tokenHintId} className="text-muted-foreground">
                  {t('Only the steps you regenerate consume tokens.')}
                </p>
              </div>
              <button type="submit" aria-describedby={tokenHintId} disabled={!canSubmit} className={controlPrimaryButton}>
                {running && <Loader2 className="animate-spin" aria-hidden="true" />}
                {running ? t('Regenerating…') : unfinished ? t('Continue regeneration') : t('Start regeneration')}
              </button>
            </div>
          )}
        </form>
      )}

      {chapterStream && chapterStream.chapters.length > 0 && (
        <section aria-label={t('Live output')}>
          <h2 className="mb-3 font-serif text-xl">{t('Live output')}</h2>
          <ChapterStreamView chapterStream={chapterStream} active={running} />
        </section>
      )}

      {contentPreview && !chapterStream && (
        <section aria-label={t('Live output')}>
          <h2 className="mb-3 font-serif text-xl">{t('Live output')}</h2>
          <pre
            {...contentLabel(contentPreview)}
            className="max-h-96 overflow-auto whitespace-pre-wrap text-sm text-foreground"
          >
            <ContentText text={contentPreview} />
          </pre>
        </section>
      )}
    </section>
  )
}
