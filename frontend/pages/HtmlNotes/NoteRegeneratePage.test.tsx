import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { captureError } from '../../lib/errors'
import { setTestLanguage } from '../../test/localeI18n'
import type {
  RegenerateCatalog,
  RegenerateStepAction,
  RegenerateStepwiseMessage,
} from '../../services/api'

const getRegenerateCatalog = vi.fn()
const getAllTasks = vi.fn()
const getTaskCalls = vi.fn()
const getTranscriptionSettings = vi.fn()
const auth = vi.hoisted(() => ({ local: false }))
const regenerateNoteStepsStream = vi.fn()
const clearCacheByPattern = vi.fn().mockResolvedValue(undefined)
const selectorProps = vi.hoisted(() => ({
  current: null as null | {
    selectedModel: string
    selectedProvider?: string
    onModelSelect: (model: string, provider: string) => void
  },
}))
const catalogState = vi.hoisted(() => {
  const makeSource = (
    source: string,
    label: string,
    models: string[],
    isDefault = false,
    kind: 'endpoint' | 'agent' = 'endpoint',
  ) => ({
    source,
    provider_id: kind === 'agent' ? source.slice('agent:'.length) : 'pi',
    endpoint_id: kind === 'endpoint' ? source : '',
    label,
    kind,
    driver: kind === 'endpoint' ? 'openai_chat' : '',
    is_default: isDefault,
    usable: true,
    code: '',
    reason: '',
    models: models.map((id) => ({ id, label: id, thinking_options: [], blocked: {} })),
  })
  return {
    status: 'ready' as const,
    error: null,
    refresh: async () => undefined,
    sources: [
      makeSource('prov-2', 'My Endpoint', ['gpt-6-luna', 'gpt-alt', 'gpt-4o-mini'], true),
      makeSource('studio', 'Studio', ['gpt-6-luna', 'gpt-alt']),
      makeSource('parse', 'Parse', ['gpt-4o-mini', 'gpt-alt']),
      makeSource('gone-prov', 'Deleted after load', ['gone-model', 'gpt-alt']),
    ],
  }
})

vi.mock('react-i18next', async () => (await import('../../test/localeI18n')).keyLabelMock)
vi.mock('../../lib/errors', () => ({ captureError: vi.fn() }))
vi.mock('../../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return auth.local
  },
}))
vi.mock('../../contexts/EndpointConfigContext', () => ({
  useOptionalEndpointConfig: () => ({
    endpoints: [
      { endpoint_id: 'prov-2', display_name: 'My Endpoint' },
      { endpoint_id: 'studio', display_name: 'Studio' },
      { endpoint_id: 'gone-prov', display_name: 'Deleted after load' },
    ],
  }),
}))

const modelDefaultsState = vi.hoisted(() => ({
  current: null as {
    defaults: Record<string, { endpoint_id: string; model: string; source: string; invalidated: null }> | null
    loading?: boolean
    error?: string | null
    savingPurpose?: null
    refreshDefaults?: () => Promise<void>
    saveDefault?: () => Promise<boolean>
  } | null,
}))

vi.mock('../../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => modelDefaultsState.current,
  useModelDefaults: () => modelDefaultsState.current,
}))
vi.mock('../../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => catalogState,
  useOptionalModelCatalog: () => catalogState,
}))

vi.mock('../../services/api', async () => {
  const client = await vi.importActual<typeof import('../../services/api/client')>('../../services/api/client')
  return {
    API_BASE_URL: '/api',
    ApiError: client.ApiError,
    authFetch: client.authFetch,
    getAuthHeaders: client.getAuthHeaders,
    apiService: {
      getAllTasks: () => getAllTasks(),
      getTaskCalls: (ids: string[]) => getTaskCalls(ids),
      getRegenerateCatalog: (...args: unknown[]) => getRegenerateCatalog(...args),
      getTranscriptionSettings: () => getTranscriptionSettings(),
      regenerateNoteStepsStream: (...args: unknown[]) => regenerateNoteStepsStream(...args),
    },
  }
})

vi.mock('../../services/cacheService', () => ({
  clearCacheByPattern: (...args: unknown[]) => clearCacheByPattern(...args),
}))

vi.mock('../../components/UserModelSelector', async () => {
  const { useModelPicker } = await import('../../hooks/useModelPicker')
  return {
    UserModelSelector: (props: {
      purpose: string
      selectedModel: string
      selectedProvider?: string
      onModelSelect: (model: string, provider: string) => void
      id?: string
      disabled?: boolean
    }) => {
      const picker = useModelPicker({
        purpose: props.purpose,
        selectedModel: props.selectedModel,
        selectedProvider: props.selectedProvider,
        showSetDefault: false,
      })
      selectorProps.current = props
      return (
        <div
          data-testid="model-selector"
          data-purpose={props.purpose}
          data-model={props.selectedModel}
          data-provider={props.selectedProvider ?? ''}
        >
          <span>{picker.label}</span>
          <button
            id={props.id}
            type="button"
            disabled={props.disabled}
            aria-label={props.purpose + ' model'}
            onClick={() => props.onModelSelect('gpt-alt', 'prov-2')}
          >
            change model
          </button>
        </div>
      )
    },
  }
})

import { NoteRegeneratePage } from './NoteRegeneratePage'
import { ApiError } from '../../services/api/client'

function makeCatalog(overrides: Partial<RegenerateCatalog> = {}): RegenerateCatalog {
  return {
    task_folder: 'task-1',
    mode: 'chaptered',
    note_model: 'gpt-6-luna',
    language: 'English',
    writer: null,
    suggest_points: true,
    steps: [
      {
        id: 'slides',
        kind: 'slides',
        title: 'Lecture slides',
        description: 'Describe each slide page.',
        reads: ['slides'],
        depends_on: [],
        can_keep: true,
        can_regenerate: true,
        stale: false,
        model: 'gpt-4o-mini',
        provider: null,
        model_purpose: 'slide_parsing',
        chapter_id: null,
      },
      {
        id: 'transcript',
        kind: 'transcript',
        title: 'Recording transcript',
        description: 'Transcribe the recording.',
        reads: ['media'],
        depends_on: [],
        can_keep: true,
        can_regenerate: true,
        stale: false,
        model: null,
        provider: null,
        model_purpose: null,
        chapter_id: null,
      },
      {
        id: 'outline',
        kind: 'outline',
        title: 'Outline',
        description: 'Plan chapters.',
        reads: ['slides', 'media'],
        depends_on: ['slides', 'transcript'],
        can_keep: true,
        can_regenerate: true,
        stale: false,
        model: 'gpt-6-luna',
        provider: null,
        model_purpose: 'note_generation',
        chapter_id: null,
      },
      {
        id: 'chapter:1',
        kind: 'chapter',
        title: 'Chapter 1: Intro',
        description: 'Intro chapter.',
        reads: ['slides', 'media'],
        depends_on: ['outline', 'slides', 'transcript'],
        can_keep: true,
        can_regenerate: true,
        stale: false,
        model: 'gpt-6-luna',
        provider: null,
        model_purpose: 'note_generation',
        chapter_id: 1,
      },
    ],
    unfinished: null,
    ...overrides,
  }
}

function repairStep(): RegenerateCatalog['steps'][number] {
  return {
    ...makeCatalog().steps[2], id: 'repair', kind: 'repair', title: 'Render repair',
    description: 'Check rendering.', depends_on: ['chapter:1'],
  }
}

function makeUnfinishedCatalog(
  steps: { id: string; action: RegenerateStepAction }[],
  options: { model?: string; provider?: string; language?: string | null; finished_chapters?: number[] } = {},
): RegenerateCatalog {
  return makeCatalog({
    unfinished: {
      steps,
      model: options.model ?? 'gpt-alt',
      provider: options.provider ?? 'prov-2',
      language: options.language ?? null,
      finished_chapters: options.finished_chapters ?? [1],
    },
  })
}

const run = { task_id: 'run-1', created_at: '2026-01-01T10:00:00Z' }
const slides = {
  task_id: 'slide-task', short_id: 'task-1', created_at: '2026-01-01T10:02:00Z',
  result: { workflow: { stepwise_source: 'slides' } },
}
const transcript = { ...slides, task_id: 'transcription', result: { workflow: { stepwise_source: 'transcript' } } }
const slideCall = { task_id: slides.task_id, model: 'slides-new', endpoint: 'prov-2', estimated: false, tokens: 12 }
const estimatedCall = { task_id: run.task_id, model: 'writer', endpoint: 'prov-2', estimated: true, tokens: 12 }

function renderPage(entry = '/notes/task-1/regenerate') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/notes/:taskFolder/regenerate" element={<NoteRegeneratePage />} />
        <Route path="/html-notes" element={<div>notes page</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

function renderPageWithNoteLink() {
  return render(
    <MemoryRouter initialEntries={['/notes/task-1/regenerate']}>
      <Link to="/notes/task-2/regenerate">next note</Link>
      <Routes>
        <Route path="/notes/:taskFolder/regenerate" element={<NoteRegeneratePage />} />
      </Routes>
    </MemoryRouter>,
  )
}

function actionGroup(stepTitle: string): HTMLElement {
  return screen.getByRole('group', { name: stepTitle })
}

function stepRow(stepTitle: string): HTMLElement {
  const row = actionGroup(stepTitle).closest('li')
  if (!row) throw new Error(`Missing row for ${stepTitle}`)
  return row
}

function modelSelectorFor(purpose: string): HTMLElement {
  const selector = screen.getAllByTestId('model-selector').find((node) => node.dataset.purpose === purpose)
  if (!selector) throw new Error(`Missing ${purpose} model selector`)
  return selector
}

function pressedAction(stepTitle: string): 'Keep' | 'Regenerate' | null {
  const group = actionGroup(stepTitle)
  if (group.querySelector('button[aria-pressed="true"]')?.textContent === 'Keep') return 'Keep'
  if (group.querySelector('button[aria-pressed="true"]')?.textContent === 'Regenerate') return 'Regenerate'
  return null
}

/** A stream the test drives: `send` delivers messages, `finish`/`fail` settle the request. */
function controlledStream() {
  let onMessage: (msg: RegenerateStepwiseMessage) => void = () => undefined
  let signal: AbortSignal | undefined
  let settle: { resolve: () => void; reject: (error: Error) => void } = { resolve: () => {}, reject: () => {} }
  regenerateNoteStepsStream.mockImplementation(
    (_task: string, _request: unknown, handler: typeof onMessage, abort?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        onMessage = handler
        signal = abort
        settle = { resolve, reject }
      }),
  )
  return {
    send: (msg: RegenerateStepwiseMessage) => act(() => onMessage(msg)),
    finish: () => act(async () => settle.resolve()),
    fail: (message: string) => act(async () => settle.reject(new Error(message))),
    signal: () => signal,
  }
}

describe('NoteRegeneratePage', () => {
  beforeEach(() => {
    getAllTasks.mockReset().mockResolvedValue({ tasks: [] })
    getTaskCalls.mockReset().mockResolvedValue({ calls: [] })
    vi.mocked(captureError).mockClear()
    getRegenerateCatalog.mockReset()
    getTranscriptionSettings.mockReset().mockResolvedValue({ settings: null, issue: null })
    auth.local = false
    regenerateNoteStepsStream.mockReset()
    clearCacheByPattern.mockClear()
    selectorProps.current = null
    modelDefaultsState.current = {
      defaults: {
        note_generation: {
          endpoint_id: 'prov-2',
          model: 'gpt-6-luna',
          source: 'saved',
          invalidated: null,
        },
      },
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    getRegenerateCatalog.mockResolvedValue(makeCatalog())
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('says which model organizes knowledge suggestions when an external Agent writes the note', async () => {
    auth.local = true
    const previousSources = catalogState.sources
    catalogState.sources = [
      ...previousSources,
      {
        source: 'agent:codex',
        provider_id: 'codex',
        endpoint_id: '',
        label: 'Codex',
        kind: 'agent',
        driver: '',
        is_default: false,
        usable: true,
        code: '',
        reason: '',
        models: [{ id: 'gpt-5-codex', label: 'gpt-5-codex', thinking_options: [], blocked: {} }],
      },
    ]
    modelDefaultsState.current = {
      ...modelDefaultsState.current!,
      defaults: {
        note_generation: {
          endpoint_id: 'agent:codex',
          model: 'gpt-5-codex',
          source: 'saved',
          invalidated: null,
        },
      },
    }
    try {
      renderPage()
      await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
      expect(screen.getByTestId('knowledge-suggestion-note')).toHaveTextContent(
        'After generation, knowledge suggestions are organized automatically with gpt-5-codex (Codex, Uses login quota).',
      )
    } finally {
      catalogState.sources = previousSources
    }
  })

  it('shows the knowledge suggestion model only when the note annotates knowledge points', async () => {
    getRegenerateCatalog.mockResolvedValue(makeCatalog({ suggest_points: false }))
    const hidden = renderPage()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(screen.queryByTestId('knowledge-suggestion-note')).toBeNull()
    hidden.unmount()

    getRegenerateCatalog.mockResolvedValue(makeCatalog())
    renderPage()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(screen.getByTestId('knowledge-suggestion-note')).toBeInTheDocument()
  })

  it('lists every step with accessible Keep / Regenerate toggles and dependency hints', async () => {
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    for (const title of ['Lecture slides', 'Recording transcript', 'Outline', 'Chapter 1: Intro']) {
      expect(actionGroup(title)).toBeInTheDocument()
      expect(pressedAction(title)).toBe('Regenerate')
    }
    expect(screen.getByRole('button', { name: 'Start regeneration' })).toHaveAccessibleDescription(
      'Only the steps you regenerate consume tokens.',
    )
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'gpt-6-luna')
    expect(
      screen.getByText('Uses the regenerated output of Lecture slides, Recording transcript.'),
    ).toBeInTheDocument()

    fireEvent.click(within(actionGroup('Lecture slides')).getByRole('button', { name: 'Keep' }))

    expect(pressedAction('Lecture slides')).toBe('Keep')
    expect(screen.getByText('Uses the regenerated output of Recording transcript.')).toBeInTheDocument()
    expect(screen.queryByText('Uses the regenerated output of Lecture slides, Recording transcript.')).toBeNull()
  })

  it('preselects the outline, every chapter and repair from ?steps=outline and keeps sources', async () => {
    const catalog = makeCatalog()
    getRegenerateCatalog.mockResolvedValue({
      ...catalog,
      steps: [
        ...catalog.steps,
        {
          id: 'repair',
          kind: 'repair',
          title: 'Render repair',
          description: 'Repair blocks.',
          reads: ['slides', 'media'],
          depends_on: ['outline', 'chapter:1'],
          can_keep: true,
          can_regenerate: true,
          stale: false,
          model: 'gpt-6-luna',
          provider: null,
          model_purpose: 'note_generation',
          chapter_id: null,
        },
      ],
    })
    renderPage('/notes/task-1/regenerate?steps=outline')

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Outline' })).toBeInTheDocument())
    expect(pressedAction('Lecture slides')).toBe('Keep')
    expect(pressedAction('Recording transcript')).toBe('Keep')
    expect(pressedAction('Outline')).toBe('Regenerate')
    expect(pressedAction('Chapter 1: Intro')).toBe('Regenerate')
    expect(pressedAction('Render repair')).toBe('Regenerate')
    expect(
      screen.getByText(
        'Outline, every chapter and render repair are preselected to regenerate; sources stay kept.',
      ),
    ).toBeInTheDocument()
  })

  it('preselects steps that read changed sources from ?changed=media and still allows changing them', async () => {
    renderPage('/notes/task-1/regenerate?changed=media')

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(
      screen.getByText('Changed sources: video and audio. Steps that read them are preselected to regenerate.'),
    ).toBeInTheDocument()
    expect(pressedAction('Lecture slides')).toBe('Keep')
    expect(pressedAction('Recording transcript')).toBe('Regenerate')
    expect(pressedAction('Outline')).toBe('Regenerate')
    expect(pressedAction('Chapter 1: Intro')).toBe('Regenerate')

    fireEvent.click(within(actionGroup('Lecture slides')).getByRole('button', { name: 'Regenerate' }))
    expect(pressedAction('Lecture slides')).toBe('Regenerate')
    fireEvent.click(within(actionGroup('Outline')).getByRole('button', { name: 'Keep' }))
    expect(pressedAction('Outline')).toBe('Keep')
    expect(
      screen.getByText('Lecture slides, Recording transcript will be regenerated, while this step stays kept.'),
    ).toBeInTheDocument()
  })

  it('marks saved outputs from earlier sources and keeps the full-regeneration wording for steps that reuse unchanged parts', async () => {
    const catalog = makeCatalog()
    getRegenerateCatalog.mockResolvedValue({
      ...catalog,
      steps: [
        ...catalog.steps.map((step) => ({ ...step, stale: true })),
        {
          id: 'screenshots',
          kind: 'screenshots',
          title: 'Recording screenshots',
          description: 'Describe frames.',
          reads: ['media'],
          depends_on: [],
          can_keep: true,
          can_regenerate: true,
          stale: true,
          model: 'gpt-4o-mini',
          provider: null,
          model_purpose: 'lecture_parsing',
          chapter_id: null,
        },
      ],
    })
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    const long = screen.getAllByText(
      'The saved output comes from an earlier source. Regenerating reuses what did not change.',
    )
    expect(long).toHaveLength(2)
    for (const title of ['Lecture slides', 'Recording screenshots']) {
      const step = screen.getByRole('heading', { name: title }).closest('li')
      expect(
        within(step as HTMLElement).getByText(
          'The saved output comes from an earlier source. Regenerating reuses what did not change.',
        ),
      ).toBeInTheDocument()
    }
    const short = screen.getAllByText('The saved output comes from an earlier source.')
    expect(short).toHaveLength(3)
    for (const title of ['Recording transcript', 'Outline', 'Chapter 1: Intro']) {
      const step = screen.getByRole('heading', { name: title }).closest('li')
      expect(within(step as HTMLElement).getByText('The saved output comes from an earlier source.')).toBeInTheDocument()
    }
    expect(screen.getAllByText(/The saved output comes from an earlier source/)).toHaveLength(5)
  })

  it('does not mark saved outputs when no source was replaced', async () => {
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(screen.queryByText(/The saved output comes from an earlier source/)).toBeNull()
  })

  it('submits an empty model and endpoint and queries only the completed transcript source', async () => {
    getAllTasks.mockResolvedValue({ tasks: [run, slides, transcript] })
    const stream = controlledStream()
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'note_generation model' }))
    for (const title of ['Lecture slides', 'Outline', 'Chapter 1: Intro']) {
      fireEvent.click(within(actionGroup(title)).getByText('Keep'))
    }
    expect(screen.queryByTestId('model-selector')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))

    expect(regenerateNoteStepsStream.mock.calls[0][1]).toMatchObject({
      steps: [
        { id: 'slides', action: 'keep' },
        { id: 'transcript', action: 'regenerate' },
        { id: 'outline', action: 'keep' },
        { id: 'chapter:1', action: 'keep' },
      ],
      model: '',
      provider: '',
    })
    stream.send({ type: 'step_done', step_id: 'slides', status: 'kept' })
    stream.send({ type: 'step_done', step_id: 'transcript', status: 'done' })
    stream.send({ type: 'done', task_id: 'run-1', updated: false })
    await stream.finish()
    expect(getTaskCalls).toHaveBeenCalledWith(['run-1', 'transcription'])
  })

  it('submits the plan with the chosen model and renders streamed step progress, drafts and completion', async () => {
    const stream = controlledStream()
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(screen.getByLabelText('Note Generation Model')).toBe(
      screen.getByRole('button', { name: 'note_generation model' }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'note_generation model' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    expect(screen.getByRole('button', { name: 'note_generation model' })).toBeDisabled()

    expect(regenerateNoteStepsStream).toHaveBeenCalledWith(
      'task-1',
      {
        steps: [
          { id: 'slides', model: 'gpt-6-luna', provider: 'prov-2', action: 'regenerate' },
          { id: 'transcript', action: 'regenerate' },
          { id: 'outline', action: 'regenerate' },
          { id: 'chapter:1', action: 'regenerate' },
        ],
        model: 'gpt-alt',
        provider: 'prov-2',
        language: 'English',
      },
      expect.any(Function),
      expect.any(AbortSignal),
    )

    stream.send({ type: 'start', task_id: 'run-1' })
    stream.send({ type: 'step_start', step_id: 'slides', kind: 'slides', title: 'Lecture slides' })
    stream.send({ type: 'step_progress', step_id: 'slides', progress: 55 })
    expect(screen.getByText('Running 55%')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Progress for Lecture slides' })).toHaveAttribute(
      'aria-valuenow',
      '55',
    )
    stream.send({ type: 'step_done', step_id: 'slides', status: 'done', tokens: 120 })
    expect(screen.getByText('Regenerated')).toBeInTheDocument()
    expect(screen.getByText(/Tokens used: 120/)).toBeInTheDocument()

    stream.send({ type: 'step_done', step_id: 'transcript', status: 'kept' })
    stream.send({ type: 'step_start', step_id: 'outline', kind: 'outline', title: 'Outline' })
    stream.send({
      type: 'outline',
      lecture_title: 'Lecture 1',
      chapters: [{ id: 1, title: 'Intro', summary: 'Intro chapter', max_chars: 900 }],
    })
    stream.send({ type: 'step_start', step_id: 'chapter:1', kind: 'chapter', title: 'Chapter 1: Intro' })
    stream.send({ type: 'chapter_text', chapter_id: 1, text: '## Intro\n\nnew draft', chars: 20 })
    expect(await screen.findByRole('region', { name: 'Intro' })).toHaveTextContent('new draft')

    stream.send({ type: 'chapter_done', chapter_id: 1, status: 'done', chars: 20, rewrite_rounds: 0 })
    stream.send({ type: 'step_done', step_id: 'outline', status: 'done', tokens: 40 })
    stream.send({ type: 'step_done', step_id: 'chapter:1', status: 'done', tokens: 60 })
    stream.send({
      type: 'done',
      task_id: 'run-1',
      updated: true,
      final_content: '# Lecture 1',
      note_path: '/tmp/note.md',
    })
    await stream.finish()

    expect(screen.getByText('Regeneration complete')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('link', { name: 'Open note' })).toHaveAttribute('href', '/html-notes?note=task-1')
    expect(clearCacheByPattern).toHaveBeenCalledWith('markdown_task-1')
    expect(clearCacheByPattern).toHaveBeenCalledWith('all_pages_task-1')
  })

  it('offers the source selector when the original parse source is a disabled Agent and submits the reselected source', async () => {
    const previousSources = catalogState.sources
    catalogState.sources = [
      ...previousSources,
      {
        source: 'agent:claude',
        provider_id: 'claude',
        endpoint_id: '',
        label: 'Claude Code',
        kind: 'agent',
        driver: '',
        is_default: false,
        usable: false,
        code: 'provider_disabled',
        reason: 'Claude Code is disabled.',
        models: [{ id: 'claude-agent', label: 'claude-agent', thinking_options: [], blocked: {} }],
      },
    ]
    const catalog = makeCatalog()
    catalog.steps[0].model = 'claude-agent'
    catalog.steps[0].provider = 'agent:claude'
    getRegenerateCatalog.mockResolvedValue(catalog)
    const stream = controlledStream()
    try {
      renderPage()
      await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
      const row = stepRow('Lecture slides')
      const selector = within(row).getByTestId('model-selector')
      expect(selector).toHaveAttribute('data-purpose', 'slide_parsing')
      expect(selector).toHaveAttribute('data-model', 'claude-agent')
      expect(selector).toHaveAttribute('data-provider', 'agent:claude')
      expect(selector).toHaveTextContent('Source disabled')
      const submit = screen.getByRole('button', { name: 'Start regeneration' })
      expect(submit).toBeDisabled()

      fireEvent.click(within(row).getByRole('button', { name: 'slide_parsing model' }))
      expect(submit).not.toBeDisabled()
      fireEvent.click(submit)

      expect(regenerateNoteStepsStream.mock.calls[0][1]).toEqual({
        steps: [
          { id: 'slides', model: 'gpt-alt', provider: 'prov-2', action: 'regenerate' },
          { id: 'transcript', action: 'regenerate' },
          { id: 'outline', action: 'regenerate' },
          { id: 'chapter:1', action: 'regenerate' },
        ],
        model: 'gpt-6-luna',
        provider: 'prov-2',
        language: 'English',
      })
      stream.send({ type: 'done', task_id: 'run-1', updated: false })
      await stream.finish()
    } finally {
      catalogState.sources = previousSources
    }
  })

  it('submits a slides-only regeneration with empty top-level model and provider', async () => {
    const stream = controlledStream()
    renderPage()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    for (const title of ['Recording transcript', 'Outline', 'Chapter 1: Intro']) {
      fireEvent.click(within(actionGroup(title)).getByRole('button', { name: 'Keep' }))
    }
    expect(screen.queryByRole('button', { name: 'note_generation model' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))

    expect(regenerateNoteStepsStream.mock.calls[0][1]).toEqual({
      steps: [
        { id: 'slides', model: 'gpt-6-luna', provider: 'prov-2', action: 'regenerate' },
        { id: 'transcript', action: 'keep' },
        { id: 'outline', action: 'keep' },
        { id: 'chapter:1', action: 'keep' },
      ],
      model: '',
      provider: '',
      language: 'English',
    })
    stream.send({ type: 'done', task_id: 'run-1', updated: false })
    await stream.finish()
  })

  it('explains that the user edits were kept while regeneration completed and keeps the note entry', async () => {
    const stream = controlledStream()
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    stream.send({ type: 'step_done', step_id: 'chapter:1', status: 'done', tokens: 60 })
    stream.send({
      type: 'done',
      task_id: 'run-1',
      updated: false,
      kept_current: true,
      final_content: '# My edits',
      note_path: '/tmp/note.md',
    })
    await stream.finish()

    const summary = screen.getByRole('status')
    expect(within(summary).getByText(
      'You edited this note while it was being generated, so your text stays. Open version history to view or use the generated version.',
    )).toBeInTheDocument()
    expect(within(summary).queryByText('Your note was updated.')).toBeNull()
    expect(within(summary).queryByText('Selected steps finished; your note is unchanged.')).toBeNull()
    expect(within(summary).getByRole('link', { name: 'Back to note' })).toHaveAttribute(
      'href',
      '/html-notes?note=task-1',
    )
  })

  it('shows the normal completion summary when the generated note became current', async () => {
    const stream = controlledStream()
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Start regeneration' }))
    stream.send({ type: 'done', task_id: 'run-1', updated: true, final_content: '# Lecture 1', note_path: '/tmp/note.md' })
    await stream.finish()

    const summary = screen.getByRole('status')
    expect(within(summary).getByText('Your note was updated.')).toBeInTheDocument()
    expect(within(summary).queryByText(
      'You edited this note while it was being generated, so your text stays. Open version history to view or use the generated version.',
    )).toBeNull()
  })

  it('shows only regenerated chapters in the live output when another chapter is kept', async () => {
    const catalog = makeCatalog()
    const chapterTwo = {
      ...catalog.steps[3],
      id: 'chapter:2',
      title: 'Chapter 2: Graphs',
      description: 'Graphs chapter.',
      chapter_id: 2,
    }
    getRegenerateCatalog.mockResolvedValue({ ...catalog, steps: [...catalog.steps, chapterTwo] })
    const stream = controlledStream()
    renderPage()

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Chapter 2: Graphs' })).toBeInTheDocument(),
    )
    for (const title of ['Lecture slides', 'Recording transcript', 'Outline', 'Chapter 2: Graphs']) {
      fireEvent.click(within(actionGroup(title)).getByRole('button', { name: 'Keep' }))
    }
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))

    stream.send({
      type: 'outline',
      lecture_title: 'Lecture 1',
      chapters: [
        { id: 1, title: 'Intro', summary: 'Intro chapter', max_chars: 900 },
        { id: 2, title: 'Graphs', summary: 'Graphs chapter', max_chars: 900 },
      ],
    })
    stream.send({ type: 'chapter_text', chapter_id: 1, text: '## Intro\n\nnew draft', chars: 20 })
    stream.send({ type: 'chapter_done', chapter_id: 1, status: 'done', chars: 20, rewrite_rounds: 0 })
    stream.send({ type: 'step_done', step_id: 'chapter:1', status: 'done', tokens: 60 })
    stream.send({ type: 'done', task_id: 'run-1', updated: true, final_content: '# Lecture 1', note_path: '/tmp/note.md' })
    await stream.finish()

    const live = screen.getByRole('region', { name: 'Live output' })
    expect(within(live).getByRole('region', { name: 'Intro' })).toHaveTextContent('new draft')
    expect(within(live).queryByRole('region', { name: 'Graphs' })).toBeNull()
    expect(within(live).queryByText('Graphs')).toBeNull()
  })

  it('shows new outline chapters in live output and reports them in catalog order after the run', async () => {
    const refreshed = makeCatalog()
    for (const [id, title] of [[2, 'Graphs'], [3, 'Extra']] as const) {
      refreshed.steps.push({
        ...refreshed.steps[3],
        id: `chapter:${id}`,
        chapter_id: id,
        title: `Chapter ${id}: ${title}`,
        reads: ['media'],
      })
    }
    getRegenerateCatalog.mockResolvedValueOnce(makeCatalog()).mockResolvedValueOnce(refreshed)
    const stream = controlledStream()
    renderPage('/notes/task-1/regenerate?changed=slides')

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(within(actionGroup('Lecture slides')).getByText('Keep'))
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))

    stream.send({ type: 'step_done', step_id: 'outline', status: 'done', tokens: 20 })
    stream.send({
      type: 'outline',
      lecture_title: 'Lecture 1',
      chapters: [
        { id: 1, title: 'Intro', summary: 'Intro chapter', max_chars: 900 },
        { id: 2, title: 'Graphs', summary: 'Graphs chapter', max_chars: 900 },
        { id: 3, title: 'Extra', summary: 'Extra chapter', max_chars: 900 },
      ],
    })
    stream.send({ type: 'chapter_text', chapter_id: 2, text: '## Graphs\n\nnew graphs', chars: 22 })
    stream.send({ type: 'chapter_text', chapter_id: 3, text: '## Extra\n\nnew extra', chars: 20 })
    for (const id of [3, 1, 2]) {
      stream.send({ type: 'step_done', step_id: `chapter:${id}`, status: 'done', tokens: 40 })
    }
    stream.send({
      type: 'done',
      task_id: 'run-1',
      updated: true,
      final_content: '# Lecture 1',
      note_path: '/tmp/note.md',
    })
    await stream.finish()

    expect(await screen.findByText(
      'Regenerated in this run: Outline, Chapter 1: Intro, Chapter 2: Graphs, Chapter 3: Extra.',
    )).toBeInTheDocument()
    expect(pressedAction('Chapter 2: Graphs')).toBe('Regenerate')
    expect(pressedAction('Chapter 3: Extra')).toBe('Regenerate')
    expect(screen.queryByText(/preselected|Uses the regenerated output/)).toBeNull()
    const live = screen.getByRole('region', { name: 'Live output' })
    expect(within(live).getByRole('region', { name: 'Intro' })).toBeInTheDocument()
    expect(within(live).getByRole('region', { name: 'Graphs' })).toHaveTextContent('new graphs')
    expect(within(live).getByRole('region', { name: 'Extra' })).toHaveTextContent('new extra')
  })

  it('refreshes the catalog after a completed run', async () => {
    const refreshed = makeCatalog()
    refreshed.steps = refreshed.steps.map((step) =>
      step.kind === 'chapter' ? { ...step, title: 'Chapter 1: Refreshed' } : step,
    )
    getRegenerateCatalog.mockResolvedValueOnce(makeCatalog()).mockResolvedValueOnce(refreshed)
    const stream = controlledStream()
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    stream.send({
      type: 'done',
      task_id: 'run-1',
      updated: true,
      final_content: '# Lecture 1',
      note_path: '/tmp/note.md',
    })
    await stream.finish()

    await waitFor(() => expect(screen.getByText('Regeneration complete')).toBeInTheDocument())
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Chapter 1: Refreshed' })).toBeInTheDocument(),
    )
    expect(getRegenerateCatalog).toHaveBeenCalledTimes(2)
  })

  it.each([
    { tokens: 0, reported: 0 },
    { tokens: 0, reported: null },
    { tokens: 75, reported: null },
  ])('credits the single note writer for $tokens step tokens and $reported call tokens', async ({ tokens, reported }) => {
    getRegenerateCatalog.mockResolvedValue(makeCatalog({
      mode: 'single',
      steps: [{ ...makeCatalog().steps[2], id: 'note', kind: 'note', title: 'Note', depends_on: [] }],
    }))
    getTaskCalls.mockResolvedValue({ calls: [{ ...estimatedCall, estimated: false, tokens: reported }] })
    const stream = controlledStream()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Start regeneration' }))
    stream.send({ type: 'step_done', step_id: 'note', status: 'done', tokens })
    stream.send({ type: 'done', task_id: run.task_id, updated: true })
    await stream.finish()

    expect(screen.queryByText(/Finished without a model call/)).toBeNull()
    expect(screen.getByText('Regenerated in this run: Note.')).toBeInTheDocument()
    const row = within(stepRow('Note'))
    expect(row.getByText('Model: writer · My Endpoint')).toBeInTheDocument()
    if (tokens) expect(row.getByText(/Tokens used: 75$/)).toBeInTheDocument()
  })

  it.each([
    { tokens: undefined, estimated: false, called: false },
    { tokens: 0, estimated: false, called: false },
    { tokens: 12, estimated: false, called: true },
    { tokens: 0, estimated: true, called: true },
  ])('reports render repair with $tokens tokens and estimated=$estimated', async ({ tokens, estimated, called }) => {
    getRegenerateCatalog.mockResolvedValue(makeCatalog({ steps: [repairStep()] }))
    getTaskCalls.mockResolvedValue({
      calls: called ? [{ task_id: 'run-1', model: 'writer', endpoint: 'studio', estimated, tokens: 12 }] : [],
    })
    const stream = controlledStream()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Start regeneration' }))
    stream.send({ type: 'step_done', step_id: 'repair', status: 'done', tokens })
    stream.send({ type: 'done', task_id: 'run-1', updated: true })
    await stream.finish()

    const row = within(stepRow('Render repair'))
    if (called) {
      expect(screen.getByText('Regenerated in this run: Render repair.')).toBeInTheDocument()
      expect(row.getByText('Model: writer · Studio')).toBeInTheDocument()
      expect(row.getByText('Regenerated')).toBeInTheDocument()
    } else {
      expect(screen.getByText('Finished without a model call: Render repair.')).toBeInTheDocument()
      expect(row.getByText('Finished')).toBeInTheDocument()
      expect(screen.queryByText(/^Model:|Regenerated/)).toBeNull()
    }
    expect(pressedAction('Render repair')).toBe('Regenerate')
    expect(getAllTasks).not.toHaveBeenCalled()
    expect(getTaskCalls).toHaveBeenCalledOnce()
    expect(getTaskCalls).toHaveBeenCalledWith(['run-1'])
  })

  it.each([null, 0])('credits a single repair with %s reported tokens', async (tokens) => {
    getRegenerateCatalog.mockResolvedValue(makeCatalog({ steps: [repairStep()] }))
    getTaskCalls.mockResolvedValue({
      calls: [{ task_id: 'run-1', model: 'writer', endpoint: 'studio', estimated: false, tokens }],
    })
    const stream = controlledStream()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Start regeneration' }))
    stream.send({ type: 'step_done', step_id: 'repair', status: 'done', tokens: 0 })
    stream.send({ type: 'done', task_id: 'run-1', updated: true })
    await stream.finish()

    const row = within(stepRow('Render repair'))
    expect(screen.queryByText(/Finished without a model call/)).toBeNull()
    expect(screen.getByText('Regenerated in this run: Render repair.')).toBeInTheDocument()
    expect(row.getByText('Model: writer · Studio')).toBeInTheDocument()
  })

  async function finishChapterAndRepair(submit: string) {
    getRegenerateCatalog.mockResolvedValue(makeCatalog({ steps: [makeCatalog().steps[3], repairStep()] }))
    const stream = controlledStream()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: submit }))
    stream.send({ type: 'step_done', step_id: 'chapter:1', status: 'done', tokens: 0 })
    stream.send({ type: 'step_done', step_id: 'repair', status: 'done', tokens: 0 })
    stream.send({ type: 'done', task_id: run.task_id, updated: true })
    await stream.finish()
  }

  it.each([
    {
      language: 'en', submit: 'Start regeneration', finished: 'Finished', regenerated: 'Regenerated',
      model: 'Model: writer · My Endpoint, fallback · Studio',
      repairStep: 'Render repair',
      summary: 'Finished: Render repair.',
      explanation: 'The provider reported no token usage, so model calls cannot be matched to these steps. This note run used writer · My Endpoint, fallback · Studio.',
    },
    {
      language: 'zh', submit: '开始重新生成', finished: '已完成', regenerated: '已重新生成',
      model: '模型：writer · My Endpoint, fallback · Studio',
      repairStep: '渲染修复',
      summary: '已完成：渲染修复。',
      explanation: '上游没有回报用量，无法确定这些步骤是否调用了模型。本次笔记任务使用了 writer · My Endpoint, fallback · Studio。',
    },
  ] as const)('attributes estimated calls to the chapter and summarizes repair in $language', async (labels) => {
    setTestLanguage(labels.language)
    getTaskCalls.mockResolvedValue({ calls: [estimatedCall, { ...estimatedCall, model: 'fallback', endpoint: 'studio' }] })
    await finishChapterAndRepair(labels.submit)

    const chapter = within(stepRow('Chapter 1: Intro'))
    const repair = within(stepRow(labels.repairStep))
    expect(chapter.getByText(labels.regenerated)).toBeInTheDocument()
    expect(chapter.getByText(labels.model)).toBeInTheDocument()
    expect(repair.getByText(labels.finished)).toBeInTheDocument()
    expect(repair.queryByText(/writer|fallback/)).toBeNull()
    expect(screen.getByText(labels.summary).nextElementSibling).toHaveTextContent(labels.explanation)
  })

  async function finishResumedRun(submit: string, repairTokens: number) {
    const catalog = makeUnfinishedCatalog([
      { id: 'outline', action: 'regenerate' },
      { id: 'chapter:1', action: 'regenerate' },
      { id: 'repair', action: 'regenerate' },
    ])
    catalog.steps.push(repairStep())
    getRegenerateCatalog.mockResolvedValueOnce(catalog).mockResolvedValueOnce({ ...catalog, unfinished: null })
    const stream = controlledStream()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: submit }))
    stream.send({ type: 'step_done', step_id: 'outline', status: 'done', tokens: 0 })
    stream.send({
      type: 'step_done', step_id: 'chapter:1', status: 'done', tokens: 0,
      detail: 'Reused the finished chapter from the previous run',
    })
    stream.send({ type: 'step_done', step_id: 'repair', status: 'done', tokens: repairTokens })
    stream.send({ type: 'done', task_id: run.task_id, updated: true })
    await stream.finish()
  }

  it('lists estimated calls only in the summary when a resumed run reuses the chapter', async () => {
    getTaskCalls.mockResolvedValue({ calls: [estimatedCall] })
    await finishResumedRun('Continue regeneration', 0)

    expect(screen.getByText('Finished: Outline, Render repair.')).toBeInTheDocument()
    expect(screen.getByText('Reused from the previous run: Chapter 1: Intro.')).toBeInTheDocument()
    expect(screen.getByText(/This note run used writer · My Endpoint\./)).toBeInTheDocument()
    expect(screen.queryByText(/^Model:|Regenerated in this run/)).toBeNull()
  })

  it('reports repair as finished and the chapter as regenerated while calls are pending and after failure', async () => {
    const failure = new Error('Calls unavailable')
    let rejectCalls!: (error: Error) => void
    getTaskCalls.mockReturnValueOnce(new Promise((_, reject) => { rejectCalls = reject }))
    await finishChapterAndRepair('Start regeneration')

    function checkSummary() {
      expect(screen.getByText('Regenerated in this run: Chapter 1: Intro.')).toBeInTheDocument()
      expect(screen.getByText('Finished: Render repair.')).toBeInTheDocument()
      expect(within(stepRow('Render repair')).getByText('Finished')).toBeInTheDocument()
      expect(within(stepRow('Chapter 1: Intro')).getByText('Regenerated')).toBeInTheDocument()
      expect(screen.queryByText(/^Model:|The provider reported/)).toBeNull()
    }
    checkSummary()
    await act(async () => rejectCalls(failure))
    expect(captureError).toHaveBeenCalledWith(failure, 'regenerate-task-calls')
    checkSummary()
  })

  it.each([
    ['studio', 'studio', 'Studio'],
    ['prov-2', 'prov-2', 'My Endpoint'],
  ])('shows the routed endpoint for a chapter submitted to %s until leaving the page', async (provider, endpoint, name) => {
    getTaskCalls.mockResolvedValue({ calls: [{ task_id: 'run-1', model: 'gpt-alt', endpoint, estimated: false, tokens: 12 }] })
    setTestLanguage('en')
    const refreshed = makeCatalog({ note_model: 'new-default' })
    refreshed.steps = refreshed.steps.map((step) =>
      step.kind === 'chapter' ? { ...step, title: 'Chapter 1: Refreshed', model: 'writer' } : step,
    )
    getRegenerateCatalog
      .mockResolvedValueOnce(makeCatalog())
      .mockResolvedValueOnce(refreshed)
      .mockResolvedValueOnce(makeCatalog())
    const stream = controlledStream()
    const view = renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    for (const title of ['Lecture slides', 'Recording transcript', 'Outline']) {
      fireEvent.click(within(actionGroup(title)).getByRole('button', { name: 'Keep' }))
    }
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'gpt-6-luna')
    act(() => selectorProps.current?.onModelSelect('gpt-alt', provider))
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    expect(regenerateNoteStepsStream).toHaveBeenCalledWith(
      'task-1',
      expect.objectContaining({ model: 'gpt-alt', provider }),
      expect.any(Function),
      expect.any(AbortSignal),
    )
    stream.send({ type: 'step_done', step_id: 'chapter:1', status: 'done', tokens: 60 })
    stream.send({
      type: 'done',
      task_id: 'run-1',
      updated: true,
      final_content: '# Lecture 1',
      note_path: '/tmp/note.md',
    })
    await stream.finish()

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Chapter 1: Refreshed' })).toBeInTheDocument(),
    )
    expect(screen.getByText('Regenerated in this run: Chapter 1: Refreshed.')).toBeInTheDocument()
    expect(screen.queryByText(/Reused from the previous run|preselected|Uses the saved output/)).toBeNull()
    for (const title of ['Lecture slides', 'Recording transcript', 'Outline']) {
      expect(pressedAction(title)).toBe('Keep')
    }
    expect(pressedAction('Chapter 1: Refreshed')).toBe('Regenerate')
    expect(screen.getAllByText(/^Model:/)).toHaveLength(1)
    expect(stepRow('Chapter 1: Refreshed')).toHaveTextContent(`Model: gpt-alt · ${name}`)
    expect(screen.queryByTestId('model-selector')).toBeNull()
    expect(getAllTasks).not.toHaveBeenCalled()

    view.unmount()
    renderPage()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(pressedAction('Lecture slides')).toBe('Regenerate')
    expect(pressedAction('Recording transcript')).toBe('Regenerate')
    expect(screen.getByText(/All steps are preselected/)).toBeInTheDocument()
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'gpt-6-luna')
  })

  it('queries only the newest matching source tasks and shows all calls including transcription', async () => {
    const catalog = makeCatalog()
    catalog.steps.push({
      ...catalog.steps[0], id: 'screenshots', kind: 'screenshots', title: 'Screenshots',
      model_purpose: 'lecture_parsing', reads: ['media'],
    })
    getRegenerateCatalog.mockResolvedValue(catalog)
    getAllTasks.mockResolvedValue({ tasks: [
      { ...slides, task_id: 'older', created_at: '2026-01-01T10:01:00Z' },
      { ...slides, task_id: 'other-note', short_id: 'task-2', created_at: '2026-01-01T10:03:00Z' },
      slides,
      run,
      { ...slides, task_id: 'frames', created_at: run.created_at,
        result: { workflow: { stepwise_source: 'screenshots' } } },
      transcript,
      { ...slides, task_id: 'previous', created_at: '2025-12-31T22:00:00Z' },
    ] })
    getTaskCalls.mockResolvedValue({ calls: [
      slideCall,
      { ...slideCall, model: 'vision', endpoint: 'studio' },
      { task_id: 'frames', model: 'frames', endpoint: 'unknown-id', estimated: false, tokens: 12 },
      { task_id: 'transcription', model: 'whisper', endpoint: 'stt', estimated: false, tokens: 12 },
    ] })
    const stream = controlledStream()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Start regeneration' }))
    stream.send({ type: 'step_done', step_id: 'slides', status: 'done' })
    stream.send({ type: 'step_done', step_id: 'screenshots', status: 'done' })
    stream.send({ type: 'step_done', step_id: 'transcript', status: 'done' })
    stream.send({ type: 'step_done', step_id: 'outline', status: 'skipped' })
    expect(getAllTasks).not.toHaveBeenCalled()
    stream.send({ type: 'done', task_id: 'run-1', updated: false })
    await stream.finish()

    expect(getAllTasks).toHaveBeenCalledOnce()
    expect(getTaskCalls).toHaveBeenCalledOnce()
    expect(getTaskCalls).toHaveBeenCalledWith(['run-1', 'slide-task', 'frames', 'transcription'])
    expect(stepRow('Lecture slides')).toHaveTextContent('Model: slides-new · My Endpoint, vision · Studio')
    expect(stepRow('Screenshots')).toHaveTextContent('Model: frames · unknown-id')
    expect(stepRow('Recording transcript')).toHaveTextContent('Model: whisper · stt')
    expect(screen.getAllByText(/^Model:/)).toHaveLength(3)
    expect(pressedAction('Outline')).toBe('Keep')
  })

  it('distinguishes a source with no calls from a completed transcript', async () => {
    getAllTasks.mockResolvedValue({ tasks: [run, slides, transcript] })
    const stream = controlledStream()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Start regeneration' }))
    stream.send({ type: 'step_done', step_id: 'slides', status: 'done' })
    stream.send({ type: 'step_done', step_id: 'transcript', status: 'done' })
    stream.send({ type: 'done', task_id: 'run-1', updated: false })
    await stream.finish()
    expect(screen.getByText('Finished without a model call: Lecture slides.')).toBeInTheDocument()
    expect(within(stepRow('Lecture slides')).getByText('Finished')).toBeInTheDocument()
    expect(screen.getByText('Regenerated in this run: Recording transcript.')).toBeInTheDocument()
    expect(screen.queryByText(/^Model:/)).toBeNull()
  })

  it.each(['earlier source', 'missing run', 'tasks failure', 'calls failure'])('omits unknown models on %s', async (reason) => {
    const failure = new Error('Lookup unavailable')
    if (reason === 'tasks failure') getAllTasks.mockRejectedValueOnce(failure)
    else if (reason === 'calls failure') {
      getAllTasks.mockResolvedValueOnce({ tasks: [run, slides] })
      getTaskCalls.mockRejectedValueOnce(failure)
    } else getAllTasks.mockResolvedValueOnce({ tasks: [
      { ...run, task_id: reason === 'missing run' ? 'other-run' : 'run-1' },
      reason === 'missing run' ? slides : { ...slides, created_at: '2026-01-01T09:59:59Z' },
    ] })
    const stream = controlledStream()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Start regeneration' }))
    stream.send({ type: 'step_done', step_id: 'slides', status: 'done' })
    stream.send({ type: 'step_done', step_id: 'outline', status: 'done', tokens: reason.endsWith('failure') ? 0 : 10 })
    stream.send({ type: 'done', task_id: 'run-1', updated: true })
    await stream.finish()

    expect(getAllTasks).toHaveBeenCalledOnce()
    if (reason.endsWith('failure')) expect(captureError).toHaveBeenCalledWith(failure, expect.any(String))
    else expect(getTaskCalls).toHaveBeenCalledWith(['run-1'])
    expect(screen.getByText('Regeneration complete')).toBeInTheDocument()
    expect(screen.queryByText(/^Model:|Finished without a model call/)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps a single source lookup pending through a catalog retry', async () => {
    getRegenerateCatalog.mockResolvedValueOnce(makeCatalog()).mockRejectedValueOnce(new Error('Catalog unavailable'))
    let resolveLookup!: () => void
    const lookup = new Promise<void>((resolve) => { resolveLookup = resolve })
    getAllTasks.mockReturnValueOnce(lookup.then(() => ({ tasks: [run, slides] })))
    getTaskCalls.mockResolvedValueOnce({ calls: [slideCall] })
    const stream = controlledStream()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Start regeneration' }))
    stream.send({ type: 'step_done', step_id: 'slides', status: 'done' })
    stream.send({ type: 'done', task_id: 'run-1', updated: true })
    await stream.finish()
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await screen.findByText('Regeneration complete')
    expect(getAllTasks).toHaveBeenCalledOnce()
    expect(screen.queryByText(/^Model:/)).toBeNull()
    await act(async () => resolveLookup())
    expect(getTaskCalls).toHaveBeenCalledOnce()
    expect(screen.getByText('Model: slides-new · My Endpoint')).toBeInTheDocument()
  })

  it('ignores a late source lookup after completing a run on another note', async () => {
    getRegenerateCatalog.mockImplementation((folder: string) =>
      Promise.resolve(makeCatalog({ task_folder: folder })),
    )
    let resolveFirst!: () => void
    const first = new Promise<void>((resolve) => { resolveFirst = resolve })
    getAllTasks.mockResolvedValueOnce({ tasks: [run, slides] }).mockResolvedValueOnce({ tasks: [
      { ...run, task_id: 'run-2' }, { ...slides, task_id: 'second', short_id: 'task-2' },
    ] })
    getTaskCalls.mockReturnValueOnce(first.then(() => ({ calls: [slideCall] })))
      .mockResolvedValueOnce({ calls: [{ ...slideCall, task_id: 'second', model: 'second-note' }] })
    const stream = controlledStream()
    renderPageWithNoteLink()
    for (const taskId of ['run-1', 'run-2']) {
      if (taskId === 'run-2') fireEvent.click(screen.getByRole('link', { name: 'next note' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Start regeneration' }))
      stream.send({ type: 'step_done', step_id: 'slides', status: 'done' })
      stream.send({ type: 'done', task_id: taskId, updated: false })
      await stream.finish()
    }
    expect(getAllTasks).toHaveBeenCalledTimes(2)
    await act(async () => resolveFirst())
    expect(screen.getByText('Model: second-note · My Endpoint')).toBeInTheDocument()
  })

  it('refreshes the catalog once after a failed stream and keeps the error visible', async () => {
    const refreshed = makeCatalog()
    refreshed.steps = refreshed.steps.map((step) =>
      step.kind === 'outline' ? { ...step, title: 'Outline refreshed' } : step,
    )
    getRegenerateCatalog.mockResolvedValueOnce(makeCatalog()).mockResolvedValueOnce(refreshed)
    const stream = controlledStream()
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    stream.send({
      type: 'error',
      message: "Regeneration failed at 'Chapter 1: Intro': model unavailable",
      step_id: 'chapter:1',
      step_title: 'Chapter 1: Intro',
    })
    await stream.fail("Regeneration failed at 'Chapter 1: Intro': model unavailable")

    await waitFor(() => expect(screen.getByText('Outline refreshed')).toBeInTheDocument())
    expect(screen.getByRole('alert')).toHaveTextContent("Regeneration failed at 'Chapter 1: Intro'")
    expect(getRegenerateCatalog).toHaveBeenCalledTimes(2)
  })

  it('reports an incomplete stream when the connection closes before done', async () => {
    const stream = controlledStream()
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    await stream.finish()

    expect(screen.getByRole('alert')).toHaveTextContent('The regeneration stream ended before it finished.')
    expect(screen.queryByText('Regeneration complete')).toBeNull()
    expect(screen.getByRole('button', { name: 'Start regeneration' })).not.toBeDisabled()
  })

  it('reports the failed step and keeps the previous note when the stream errors', async () => {
    const stream = controlledStream()
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    stream.send({ type: 'step_start', step_id: 'chapter:1', kind: 'chapter', title: 'Chapter 1: Intro' })
    stream.send({
      type: 'error',
      message: "Regeneration failed at 'Chapter 1: Intro': model unavailable",
      step_id: 'chapter:1',
      step_title: 'Chapter 1: Intro',
    })
    await stream.fail("Regeneration failed at 'Chapter 1: Intro': model unavailable")

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Regeneration failed')
    expect(alert).toHaveTextContent('Failed step: Chapter 1: Intro')
    expect(within(alert).getByText("Regeneration failed at 'Chapter 1: Intro': model unavailable. Try again in a moment.")).toBeVisible()
    expect(alert).toHaveTextContent('The selected steps did not finish. Your previous note is unchanged.')
    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.queryByText('Regeneration complete')).toBeNull()
    expect(screen.getByRole('button', { name: 'Start regeneration' })).not.toBeDisabled()
  })

  it('disables submission until a step is selected and a note model is chosen', async () => {
    getRegenerateCatalog.mockResolvedValue(makeCatalog({ note_model: '' }))
    modelDefaultsState.current = {
      ...modelDefaultsState.current!,
      defaults: {
        note_generation: { endpoint_id: '', model: '', source: 'fallback', invalidated: null },
      },
    }
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(screen.getByText('Choose a note generation model.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start regeneration' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'note_generation model' }))
    expect(screen.queryByText('Choose a note generation model.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Start regeneration' })).not.toBeDisabled()

    for (const title of ['Lecture slides', 'Recording transcript', 'Outline', 'Chapter 1: Intro']) {
      fireEvent.click(within(actionGroup(title)).getByRole('button', { name: 'Keep' }))
    }
    expect(screen.getByText('Choose at least one step to regenerate.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start regeneration' })).toBeDisabled()
  })

  it('explains a failed default model read instead of asking for a note model again', async () => {
    getRegenerateCatalog.mockResolvedValue(makeCatalog({ note_model: '' }))
    modelDefaultsState.current = {
      defaults: null,
      loading: false,
      error: 'defaults unavailable',
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load your default model.')
    expect(screen.queryByText('Choose a note generation model.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Start regeneration' })).toBeDisabled()
  })

  it('shows the catalog failure with the sign-in step once', async () => {
    getRegenerateCatalog.mockRejectedValueOnce(new Error('Not authenticated'))
    renderPage()
    expect(await screen.findByText('Not authenticated. Sign in again.')).toBeVisible()
  })

  it('shows a load error and retries the catalog request', async () => {
    getRegenerateCatalog.mockRejectedValueOnce(new Error('Could not load regeneration steps.'))
    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not load regeneration steps.')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(getRegenerateCatalog).toHaveBeenCalledTimes(2)
  })

  it('aborts the running stream and resets progress when the note changes', async () => {
    getRegenerateCatalog.mockImplementation((folder: string) =>
      Promise.resolve(makeCatalog({ task_folder: folder })),
    )
    const stream = controlledStream()
    renderPageWithNoteLink()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    const signal = stream.signal()
    expect(screen.getByRole('button', { name: 'Regenerating…' })).toBeDisabled()

    fireEvent.click(screen.getByRole('link', { name: 'next note' }))

    expect(signal?.aborted).toBe(true)
    await waitFor(() => expect(getRegenerateCatalog).toHaveBeenCalledWith('task-2'))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Start regeneration' })).not.toBeDisabled()
    expect(screen.queryByText(/Regenerating selected steps/)).toBeNull()
    stream.send({ type: 'done', task_id: 'old', updated: true, final_content: '# old', note_path: '/old.md' })
    expect(clearCacheByPattern).not.toHaveBeenCalled()
  })

  it('clears a finished result when the note changes', async () => {
    getRegenerateCatalog.mockImplementation((folder: string) =>
      Promise.resolve(makeCatalog({ task_folder: folder })),
    )
    const stream = controlledStream()
    renderPageWithNoteLink()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    stream.send({ type: 'done', task_id: 'run-1', updated: true, final_content: '# Note', note_path: '/n.md' })
    await stream.finish()
    expect(screen.getByText('Regeneration complete')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('link', { name: 'next note' }))

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(screen.queryByText('Regeneration complete')).toBeNull()
    expect(screen.getByRole('button', { name: 'Start regeneration' })).not.toBeDisabled()
    await waitFor(() => expect(getRegenerateCatalog).toHaveBeenCalledWith('task-2'))
  })

  it('keeps choices and model after a failed run and submits the same plan again', async () => {
    const replay = makeUnfinishedCatalog([
      { id: 'slides', action: 'keep' },
      { id: 'transcript', action: 'regenerate' },
      { id: 'outline', action: 'regenerate' },
      { id: 'chapter:1', action: 'regenerate' },
    ])
    getRegenerateCatalog.mockResolvedValueOnce(makeCatalog()).mockResolvedValueOnce(replay)
    const stream = controlledStream()
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(within(actionGroup('Lecture slides')).getByRole('button', { name: 'Keep' }))
    fireEvent.click(screen.getByRole('button', { name: 'note_generation model' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    expect(regenerateNoteStepsStream).toHaveBeenCalledTimes(1)
    expect(regenerateNoteStepsStream).toHaveBeenCalledWith(
      'task-1',
      {
        steps: [
          { id: 'slides', action: 'keep' },
          { id: 'transcript', action: 'regenerate' },
          { id: 'outline', action: 'regenerate' },
          { id: 'chapter:1', action: 'regenerate' },
        ],
        model: 'gpt-alt',
        provider: 'prov-2',
        language: 'English',
      },
      expect.any(Function),
      expect.any(AbortSignal),
    )

    stream.send({
      type: 'error',
      message: 'Could not finish chapter',
      step_id: 'chapter:1',
      step_title: 'Chapter 1: Intro',
    })
    await stream.fail('Could not finish chapter')

    await waitFor(() =>
      expect(
        screen.getByText(
          'The last regeneration did not finish. Finished chapters kept: 1. Continue with the same choices to reuse them without another model call; a chapter runs again only when its inputs changed.',
        ),
      ).toBeInTheDocument(),
    )
    expect(pressedAction('Lecture slides')).toBe('Keep')
    expect(pressedAction('Recording transcript')).toBe('Regenerate')
    expect(pressedAction('Outline')).toBe('Regenerate')
    expect(pressedAction('Chapter 1: Intro')).toBe('Regenerate')
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'gpt-alt')
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-provider', 'prov-2')
    const submit = screen.getByRole('button', { name: 'Continue regeneration' })
    expect(submit).not.toBeDisabled()

    fireEvent.click(submit)
    expect(regenerateNoteStepsStream).toHaveBeenCalledTimes(2)
    expect(regenerateNoteStepsStream).toHaveBeenLastCalledWith(
      'task-1',
      {
        steps: [
          { id: 'slides', action: 'keep' },
          { id: 'transcript', action: 'regenerate' },
          { id: 'outline', action: 'regenerate' },
          { id: 'chapter:1', action: 'regenerate' },
        ],
        model: 'gpt-alt',
        provider: 'prov-2',
        language: 'English',
      },
      expect.any(Function),
      expect.any(AbortSignal),
    )
  })

  it('restores unfinished choices and model on a fresh load', async () => {
    getRegenerateCatalog.mockResolvedValue(
      makeUnfinishedCatalog([
        { id: 'slides', action: 'keep' },
        { id: 'transcript', action: 'keep' },
        { id: 'outline', action: 'regenerate' },
        { id: 'chapter:1', action: 'keep' },
      ]),
    )
    controlledStream()
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(
      screen.getByText(
        'The last regeneration did not finish. Finished chapters kept: 1. Continue with the same choices to reuse them without another model call; a chapter runs again only when its inputs changed.',
      ),
    ).toBeInTheDocument()
    expect(pressedAction('Lecture slides')).toBe('Keep')
    expect(pressedAction('Recording transcript')).toBe('Keep')
    expect(pressedAction('Outline')).toBe('Regenerate')
    expect(pressedAction('Chapter 1: Intro')).toBe('Keep')
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'gpt-alt')
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-provider', 'prov-2')
    expect(screen.getByRole('button', { name: 'Continue regeneration' })).not.toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Continue regeneration' }))
    expect(regenerateNoteStepsStream).toHaveBeenCalledWith(
      'task-1',
      {
        steps: [
          { id: 'slides', action: 'keep' },
          { id: 'transcript', action: 'keep' },
          { id: 'outline', action: 'regenerate' },
          { id: 'chapter:1', action: 'keep' },
        ],
        model: 'gpt-alt',
        provider: 'prov-2',
        language: 'English',
      },
      expect.any(Function),
      expect.any(AbortSignal),
    )
  })

  it('prefers unfinished choices over the ?changed= preselection', async () => {
    getRegenerateCatalog.mockResolvedValue(
      makeUnfinishedCatalog(
        [
          { id: 'slides', action: 'keep' },
          { id: 'transcript', action: 'keep' },
          { id: 'outline', action: 'keep' },
          { id: 'chapter:1', action: 'regenerate' },
        ],
        { finished_chapters: [] },
      ),
    )
    renderPage('/notes/task-1/regenerate?changed=slides')

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(
      screen.getByText(
        'The last regeneration did not finish. Your previous choices are selected again.',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/Changed sources:/)).toBeNull()
    expect(pressedAction('Lecture slides')).toBe('Keep')
    expect(pressedAction('Recording transcript')).toBe('Keep')
    expect(pressedAction('Outline')).toBe('Keep')
    expect(pressedAction('Chapter 1: Intro')).toBe('Regenerate')
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'gpt-alt')
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-provider', 'prov-2')
  })

  it('keeps the unfinished run model over the remembered writer', async () => {
    getRegenerateCatalog.mockResolvedValue({
      ...makeUnfinishedCatalog(
        [
          { id: 'slides', action: 'keep' },
          { id: 'transcript', action: 'keep' },
          { id: 'outline', action: 'regenerate' },
          { id: 'chapter:1', action: 'keep' },
        ],
        { model: 'gpt-alt', provider: 'prov-2' },
      ),
      writer: { model: 'gpt-6-luna', provider: 'studio' },
    })
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'gpt-alt')
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-provider', 'prov-2')
  })

  it('starts from the remembered writer model and source', async () => {
    getRegenerateCatalog.mockResolvedValue(
      makeCatalog({ writer: { model: 'gpt-alt', provider: 'studio' } }),
    )
    const stream = controlledStream()
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'gpt-alt')
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-provider', 'studio')
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    expect(regenerateNoteStepsStream).toHaveBeenCalledWith(
      'task-1',
      expect.objectContaining({ model: 'gpt-alt', provider: 'studio' }),
      expect.any(Function),
      expect.any(AbortSignal),
    )
    stream.send({ type: 'done', task_id: 'run-1', updated: false })
    await stream.finish()
  })

  it('blocks a disabled remembered writer and submits the reselected model', async () => {
    const previousSources = catalogState.sources
    catalogState.sources = [
      ...previousSources,
      {
        source: 'off-prov',
        provider_id: 'pi',
        endpoint_id: 'off-prov',
        label: 'Off Endpoint',
        kind: 'endpoint',
        driver: 'openai_chat',
        is_default: false,
        usable: false,
        code: 'endpoint_disabled',
        reason: "Endpoint 'Off Endpoint' is disabled. Enable it or choose another endpoint.",
        models: [{ id: 'disabled-model', label: 'disabled-model', thinking_options: [], blocked: {} }],
      },
    ]
    getRegenerateCatalog.mockResolvedValue(
      makeCatalog({ writer: { model: 'disabled-model', provider: 'off-prov' } }),
    )
    const stream = controlledStream()
    try {
      renderPage()
      await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
      expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'disabled-model')
      expect(modelSelectorFor('note_generation')).toHaveAttribute('data-provider', 'off-prov')
      expect(screen.getByText('Source disabled · Choose another model.')).toBeInTheDocument()
      const submit = screen.getByRole('button', { name: 'Start regeneration' })
      expect(submit).toBeDisabled()
      fireEvent.click(submit)
      expect(regenerateNoteStepsStream).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole('button', { name: 'note_generation model' }))
      expect(screen.queryByText('Source disabled · Choose another model.')).toBeNull()
      expect(submit).toBeEnabled()
      fireEvent.click(submit)
      expect(regenerateNoteStepsStream).toHaveBeenCalledWith(
        'task-1',
        expect.objectContaining({ model: 'gpt-alt', provider: 'prov-2' }),
        expect.any(Function),
        expect.any(AbortSignal),
      )
      stream.send({ type: 'done', task_id: 'run-1', updated: false })
      await stream.finish()
    } finally {
      catalogState.sources = previousSources
    }
  })

  it('keeps the user reselection after a failed submission reloads the catalog', async () => {
    const catalog = makeCatalog({ writer: { model: 'gpt-alt', provider: 'studio' } })
    getRegenerateCatalog.mockResolvedValueOnce(catalog).mockResolvedValueOnce(catalog)
    const stream = controlledStream()
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-provider', 'studio')
    fireEvent.click(screen.getByRole('button', { name: 'note_generation model' }))
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-provider', 'prov-2')
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    await stream.fail('Network down')

    await waitFor(() => expect(getRegenerateCatalog).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Network down'))
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'gpt-alt')
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-provider', 'prov-2')
    expect(screen.getByRole('button', { name: 'Start regeneration' })).toBeEnabled()
  })

  it('waits for a manual replacement when the unfinished plan names a removed endpoint', async () => {
    getRegenerateCatalog.mockResolvedValue(
      makeUnfinishedCatalog([{ id: 'chapter:1', action: 'regenerate' }], { model: 'writer', provider: 'removed' }),
    )
    renderPage()
    const submit = await screen.findByRole('button', { name: 'Continue regeneration' })
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-provider', 'removed')
    expect(submit).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'note_generation model' }))
    expect(submit).toBeEnabled()
  })

  it('submits the saved model and keeps the plan after a dispatch rejection', async () => {
    getRegenerateCatalog.mockResolvedValue(
      makeUnfinishedCatalog(
        [
          { id: 'slides', action: 'keep' },
          { id: 'transcript', action: 'keep' },
          { id: 'outline', action: 'keep' },
          { id: 'chapter:1', action: 'regenerate' },
        ],
        { model: 'gone-model', provider: 'gone-prov' },
      ),
    )
    controlledStream()
    regenerateNoteStepsStream.mockRejectedValueOnce(new ApiError('Rejected', 422, 'Unprocessable', {
      code: 'endpoint_missing', endpoint_id: 'gone-prov', model: 'gone-model',
    }))
    renderPage()

    const submit = await screen.findByRole('button', { name: 'Continue regeneration' })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(within(actionGroup('Outline')).getByText('Regenerate'))
    fireEvent.click(submit)
    expect(regenerateNoteStepsStream.mock.calls[0][1]).toMatchObject({ model: 'gone-model', provider: 'gone-prov' })
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Endpoint gone-prov was deleted. Please choose another model.',
    )
    expect(getRegenerateCatalog).toHaveBeenCalledOnce()
    expect(pressedAction('Outline')).toBe('Regenerate')
    expect(screen.queryByText('Queued')).toBeNull()
    expect(submit).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'note_generation model' }))
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'gpt-alt')
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-provider', 'prov-2')
    expect(screen.getByRole('button', { name: 'Continue regeneration' })).not.toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Continue regeneration' }))
    expect(regenerateNoteStepsStream).toHaveBeenCalledWith(
      'task-1',
      expect.objectContaining({ model: 'gpt-alt', provider: 'prov-2' }),
      expect.any(Function),
      expect.any(AbortSignal),
    )
  })

  it.each(['slide_parsing', 'lecture_parsing'])('reselects only the rejected %s source in the plan', async (purpose) => {
    const catalog = makeCatalog()
    catalog.steps[0].model_purpose = purpose
    catalog.steps[0].provider = 'parse'
    getAllTasks.mockResolvedValue({ tasks: [run, slides] })
    getTaskCalls.mockResolvedValue({ calls: [{ ...slideCall, endpoint: 'studio' }] })
    getRegenerateCatalog.mockResolvedValue(catalog)
    const stream = controlledStream()
    regenerateNoteStepsStream.mockRejectedValueOnce(new ApiError('Rejected', 422, 'Unprocessable', {
      code: 'model_unavailable', endpoint_id: 'parse', model: 'gpt-4o-mini',
    }))
    renderPage()
    const submit = await screen.findByRole('button', { name: 'Start regeneration' })
    const row = stepRow('Lecture slides')
    expect(within(row).getByTestId('model-selector')).toHaveAttribute('data-provider', 'parse')
    expect(within(row).getByTestId('model-selector')).toHaveAttribute('data-model', 'gpt-4o-mini')
    fireEvent.click(submit)
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'gpt-4o-mini was removed from the selected models of Endpoint parse. Please choose another model.',
    )
    expect(within(row).getByTestId('model-selector')).toHaveAttribute('data-provider', 'parse')
    fireEvent.click(within(row).getByRole('button', { name: purpose + ' model' }))
    fireEvent.click(submit)
    const firstPlan = regenerateNoteStepsStream.mock.calls[0][1]
    expect(regenerateNoteStepsStream.mock.calls[1][1]).toEqual({
      ...firstPlan,
      steps: [{ ...firstPlan.steps[0], model: 'gpt-alt', provider: 'prov-2' }, ...firstPlan.steps.slice(1)],
    })
    expect(getRegenerateCatalog).toHaveBeenCalledOnce()
    stream.send({ type: 'step_done', step_id: 'slides', status: 'done' })
    stream.send({ type: 'done', task_id: 'run-1', updated: false })
    await stream.finish()
    expect(row).toHaveTextContent('Model: slides-new · Studio')
    expect(screen.queryByTestId('model-selector')).toBeNull()
    expect(getAllTasks).toHaveBeenCalledOnce()
  })

  it('submits the unfinished run language when it differs from the catalog language', async () => {
    getRegenerateCatalog.mockResolvedValue(
      makeUnfinishedCatalog(
        [
          { id: 'slides', action: 'keep' },
          { id: 'transcript', action: 'keep' },
          { id: 'outline', action: 'regenerate' },
          { id: 'chapter:1', action: 'keep' },
        ],
        { language: 'Chinese', finished_chapters: [1] },
      ),
    )
    controlledStream()
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Continue regeneration' }))
    expect(regenerateNoteStepsStream).toHaveBeenCalledWith(
      'task-1',
      {
        steps: [
          { id: 'slides', action: 'keep' },
          { id: 'transcript', action: 'keep' },
          { id: 'outline', action: 'regenerate' },
          { id: 'chapter:1', action: 'keep' },
        ],
        model: 'gpt-alt',
        provider: 'prov-2',
        language: 'Chinese',
      },
      expect.any(Function),
      expect.any(AbortSignal),
    )
  })

  it("keeps the note's default model when the unfinished run only refreshed sources", async () => {
    getRegenerateCatalog.mockResolvedValue(
      makeUnfinishedCatalog([{ id: 'slides', action: 'regenerate' }], { model: '', provider: '', finished_chapters: [] }),
    )
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(within(actionGroup('Outline')).getByRole('button', { name: 'Regenerate' }))
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'gpt-6-luna')
    act(() => selectorProps.current?.onModelSelect('gpt-alt', 'prov-2'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'gpt-alt')
  })

  it('shows the reused-chapter detail next to the step status', async () => {
    getRegenerateCatalog.mockResolvedValue(
      makeUnfinishedCatalog([
        { id: 'slides', action: 'keep' },
        { id: 'transcript', action: 'keep' },
        { id: 'outline', action: 'keep' },
        { id: 'chapter:1', action: 'regenerate' },
      ]),
    )
    const stream = controlledStream()
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Continue regeneration' }))
    stream.send({
      type: 'step_done',
      step_id: 'chapter:1',
      status: 'done',
      tokens: 0,
      detail: 'Reused the finished chapter from the previous run',
    })

    const step = stepRow('Chapter 1: Intro')
    expect(within(step).getByText('Regenerated')).toBeInTheDocument()
    expect(within(step).getByText('· Reused the finished chapter from the previous run')).toBeInTheDocument()
    stream.send({ type: 'done', task_id: 'run-1', updated: true })
    await stream.finish()
    expect(screen.getByText('Reused from the previous run: Chapter 1: Intro.')).toBeInTheDocument()
    expect(within(step).getByText('Finished')).toBeInTheDocument()
    expect(within(step).getByText('· Reused the finished chapter from the previous run')).toBeInTheDocument()
    expect(screen.queryByText(/Regenerated in this run|did not finish|^Model:/)).toBeNull()
    expect(pressedAction('Chapter 1: Intro')).toBe('Regenerate')
  })

  it.each([
    {
      language: 'en', submit: 'Continue regeneration', finished: 'Finished',
      outlineStep: 'Outline', repairStep: 'Render repair',
      regenerated: 'Regenerated in this run: Render repair.',
      reused: 'Reused from the previous run: Chapter 1: Intro.',
      withoutCall: 'Finished without a model call: Outline.',
      model: 'Model: writer · My Endpoint',
    },
    {
      language: 'zh', submit: '继续重新生成', finished: '已完成',
      outlineStep: '大纲', repairStep: '渲染修复',
      regenerated: '本次重新生成：渲染修复。',
      reused: '沿用上次已完成的内容：Chapter 1: Intro。',
      withoutCall: '未调用模型即完成：大纲。',
      model: '模型：writer · My Endpoint',
    },
  ] as const)('summarizes a resumed run in $language', async (labels) => {
    setTestLanguage(labels.language)
    getTaskCalls.mockResolvedValue({ calls: [{ ...estimatedCall, estimated: false }] })
    await finishResumedRun(labels.submit, 10)
    expect(screen.getByText(labels.regenerated)).toBeInTheDocument()
    expect(screen.getByText(labels.reused)).toBeInTheDocument()
    expect(screen.getByText(labels.withoutCall)).toBeInTheDocument()
    expect(screen.getByText(labels.model)).toBeInTheDocument()
    expect(stepRow(labels.repairStep)).toHaveTextContent(labels.model)
    expect(stepRow(labels.outlineStep)).toHaveTextContent(labels.finished)
    expect(stepRow('Chapter 1: Intro')).toHaveTextContent(labels.finished)
    expect(screen.queryByText(/预选|preselected/)).toBeNull()
  })

  it('keeps the load error and Try again visible when the post-failure reload also fails', async () => {
    getRegenerateCatalog
      .mockResolvedValueOnce(makeCatalog())
      .mockRejectedValueOnce(new Error('Database unavailable'))
      .mockResolvedValueOnce(
        makeUnfinishedCatalog([
          { id: 'slides', action: 'keep' },
          { id: 'transcript', action: 'keep' },
          { id: 'outline', action: 'regenerate' },
          { id: 'chapter:1', action: 'keep' },
        ]),
      )
    const stream = controlledStream()
    renderPage()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    stream.send({
      type: 'error',
      message: 'Could not finish chapter',
      step_id: 'chapter:1',
      step_title: 'Chapter 1: Intro',
    })
    await stream.fail('Could not finish chapter')

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Database unavailable'))
    const tryAgain = screen.getByRole('button', { name: 'Try again' })
    expect(tryAgain).toBeVisible()

    fireEvent.click(tryAgain)
    await waitFor(() =>
      expect(
        screen.getByText(
          'The last regeneration did not finish. Finished chapters kept: 1. Continue with the same choices to reuse them without another model call; a chapter runs again only when its inputs changed.',
        ),
      ).toBeInTheDocument(),
    )
    expect(getRegenerateCatalog).toHaveBeenCalledTimes(3)
    expect(pressedAction('Lecture slides')).toBe('Keep')
    expect(pressedAction('Recording transcript')).toBe('Keep')
    expect(pressedAction('Outline')).toBe('Regenerate')
    expect(pressedAction('Chapter 1: Intro')).toBe('Keep')
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-model', 'gpt-alt')
    expect(modelSelectorFor('note_generation')).toHaveAttribute('data-provider', 'prov-2')
  })

  it('uses the current language for progress and the full error when the language changes mid-run', async () => {
    const catalog = makeCatalog()
    catalog.steps[0].description = 'Convert the slide PDFs to images and describe each page.'
    catalog.steps[3].description = 'Note'
    getRegenerateCatalog.mockResolvedValue(catalog)
    const stream = controlledStream()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Start regeneration' }))
    setTestLanguage('zh')
    stream.send({ type: 'step_progress', step_id: 'slides', progress: 55 })
    expect(screen.getByRole('progressbar', { name: '课程幻灯片 的进度' })).toHaveAttribute('aria-valuenow', '55')
    expect(stepRow('课程幻灯片')).toHaveTextContent('把幻灯片 PDF 转成图片，并描述每一页。')
    expect(stepRow('Chapter 1: Intro')).toHaveTextContent('Note')
    expect(getRegenerateCatalog).toHaveBeenCalledOnce()

    const message = "Regeneration failed at 'Lecture slides': Model unavailable"
    stream.send({ type: 'error', message, step_id: 'slides', step_title: 'Lecture slides' })
    await stream.fail(message)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('失败步骤：课程幻灯片')
    expect(alert).toHaveTextContent('重新生成在“课程幻灯片”步骤失败：模型不可用')
    expect(alert).not.toHaveTextContent('Lecture slides')
  })

  it('translates the aggregate chapter failure outside the catalog', async () => {
    setTestLanguage('zh')
    const stream = controlledStream()
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: '开始重新生成' }))
    const message = "Regeneration failed at 'Chapters': Chapter generation exceeded the run deadline"
    stream.send({ type: 'error', message, step_id: 'chapters', step_title: 'Chapters' })
    await stream.fail(message)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('失败步骤：章节')
    expect(alert).not.toHaveTextContent('Chapters')
  })

  it('names the fixed steps in Chinese and keeps chapter titles as written', async () => {
    setTestLanguage('zh')
    renderPage()
    expect(await screen.findByRole('heading', { name: '课程幻灯片' })).toBeVisible()
    expect(screen.getByRole('heading', { name: '录音转写' })).toBeVisible()
    expect(screen.getByRole('heading', { name: '大纲' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Chapter 1: Intro' })).toBeVisible()
  })

  it('aborts the stream and ignores late events when the page unmounts', async () => {
    const stream = controlledStream()
    const view = renderPage()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Lecture slides' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Start regeneration' }))
    const signal = stream.signal()
    expect(signal?.aborted).toBe(false)

    view.unmount()

    expect(signal?.aborted).toBe(true)
    expect(() => stream.send({ type: 'done', updated: true })).not.toThrow()
    expect(clearCacheByPattern).not.toHaveBeenCalled()
  })

  it('shows the transcription setup notice for a regenerated transcript without blocking subtitle-backed notes', async () => {
    auth.local = true
    getTranscriptionSettings.mockResolvedValue({
      settings: null,
      issue: {
        code: 'not_configured',
        message: 'Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.',
      },
    })
    renderPage()
    const link = await screen.findByRole('link', { name: 'Set up transcription' })
    const row = stepRow('Recording transcript')
    expect(row).toContainElement(link)
    expect(row).toHaveTextContent('Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.')
    expect(link).toHaveAttribute('href', '/setting?section=models#transcription')
    expect(link).toHaveAttribute('target', '_blank')
    expect(screen.getByRole('button', { name: 'Start regeneration' })).toBeEnabled()
    expect(getTranscriptionSettings).toHaveBeenCalledTimes(1)
  })

  it('checks transcription setup only while the transcript step is set to regenerate', async () => {
    auth.local = true
    getTranscriptionSettings.mockResolvedValue({
      settings: null,
      issue: {
        code: 'not_configured',
        message: 'Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.',
      },
    })
    renderPage('/notes/task-1/regenerate?steps=outline')
    await screen.findByRole('heading', { name: 'Recording transcript' })
    expect(pressedAction('Recording transcript')).toBe('Keep')
    expect(getTranscriptionSettings).not.toHaveBeenCalled()
    expect(screen.queryByRole('link', { name: 'Set up transcription' })).not.toBeInTheDocument()

    fireEvent.click(within(actionGroup('Recording transcript')).getByRole('button', { name: 'Regenerate' }))
    expect(await screen.findByRole('link', { name: 'Set up transcription' })).toBeInTheDocument()
    expect(getTranscriptionSettings).toHaveBeenCalledTimes(1)

    fireEvent.click(within(actionGroup('Recording transcript')).getByRole('button', { name: 'Keep' }))
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: 'Set up transcription' })).not.toBeInTheDocument(),
    )
  })

})
