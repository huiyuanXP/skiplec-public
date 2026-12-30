import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Course } from '../../services/api'
import type { CheatSheet, CheatSheetSummary } from '../../services/api/cheatSheetApi'
import { NotificationContainer, NotificationProvider } from '../../components/NotificationSystem'
import { PurposeCatalogProvider } from '../../platform/PurposeCatalogProvider'
import { CORE_PURPOSES } from '../../platform/purposes'
import { CheatSheetDialog } from './CheatSheetDialog'
import { __resetAvailableModelsCache } from '../../components/UserModelSelector'
import { testChineseErrors } from '@/test/localeI18n'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

vi.mock('../../components/MarkdownRenderer', () => ({
  default: ({ content }: { content: string }) => <pre data-testid="rendered">{content}</pre>,
}))

const sheetState = vi.hoisted(() => ({
  chatModels: [] as { id: string; name: string; endpoint_id: string }[],
  availableModels: {
    note_generation: [] as { id: string; name: string }[],
    slide_parsing: [] as { id: string; name: string }[],
    lecture_parsing: [] as { id: string; name: string }[],
    parsing: [] as { id: string; name: string }[],
  },
}))

const modelDefaultsState = vi.hoisted(() => ({
  current: null as {
    defaults: Record<
      string,
      {
        profile_id?: string | null
        profile_name?: string | null
        endpoint_id: string
        model: string
        source: string
        invalidated: null | {
          profile_id: string
          profile_name: string
          endpoint_id: string
          model: string
          reason: string
        }
      }
    > | null
    loading?: boolean
    error?: string | null
    savingPurpose?: null
    refreshDefaults?: () => Promise<void>
    saveDefault: ReturnType<typeof vi.fn>
  } | null,
}))

const { api, captureError, poll } = vi.hoisted(() => ({
  api: {
    listCheatSheets: vi.fn(),
    getCheatSheet: vi.fn(),
    startCheatSheetGeneration: vi.fn(),
    getTaskStatus: vi.fn(),
    deleteCheatSheet: vi.fn(),
    downloadCheatSheet: vi.fn(),
    restoreTrashItem: vi.fn(),
    getAvailableModels: vi.fn().mockImplementation(() => Promise.resolve(sheetState.availableModels)),
  },
  poll: vi.fn(),
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
}))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))

vi.mock('../../contexts/EndpointConfigContext', () => ({
  useEndpointConfig: () => ({
    activeEndpoint: { endpoint_id: 'lab', display_name: 'Lab', model_ids: [] },
    endpoints: [{ endpoint_id: 'lab', display_name: 'Lab' }, { endpoint_id: 'p1', display_name: 'One' }],
    chatModels: sheetState.chatModels,
    isLoading: false,
    modelsError: null,
  }),
}))

vi.mock('../../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => modelDefaultsState.current,
  useModelDefaults: () => modelDefaultsState.current,
}))

vi.mock('../../lib/errors', () => ({ captureError }))

vi.mock('../../contexts/AuthContext', () => ({ IS_LOCAL_AUTH_MODE: true }))

// Polling timing is covered by pollCheatSheetTask.test.ts; here the poller is a controllable promise.
vi.mock('./pollCheatSheetTask', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./pollCheatSheetTask')>()),
  pollCheatSheetTask: poll,
}))

import { ApiError } from '../../services/api'
import { TaskFailed } from '../../lib/pollTask'

const course: Course = {
  id: 'c1',
  name: 'Operating systems',
  sort_order: 0,
  prerequisite_ids: [],
  created_at: '2026-12-10T00:00:00',
  updated_at: '2026-12-10T00:00:00',
}

const summary = (id: string, createdAt: string): CheatSheetSummary => ({
  id,
  scope_type: 'course',
  scope_id: 'c1',
  title: 'Memory sheet',
  model: 'gpt-6-luna',
  created_at: createdAt,
  total_tokens: 1200,
  note_count: 2,
  point_count: 3,
  omitted_points: 0,
  personalized: true,
  sources_truncated: false,
})

const sheet = (id: string, markdown: string, overrides: Partial<CheatSheet> = {}): CheatSheet => ({
  ...summary(id, '2026-12-10T09:00:00+00:00'),
  markdown,
  ...overrides,
})

const purposes = [...CORE_PURPOSES, {
  id: 'cheatsheet',
  labelKey: 'Cheat sheet',
  descriptionKey: 'Used when generating course cheat sheets.',
  order: 4,
  defaultable: true,
  modelSource: 'note_generation' as const,
}]

function dialog(onClose = vi.fn()) {
  return (
    <NotificationProvider>
      <PurposeCatalogProvider snapshot={{ items: purposes }}>
        <CheatSheetDialog course={course} onClose={onClose} />
      </PurposeCatalogProvider>
      <NotificationContainer />
    </NotificationProvider>
  )
}

function renderDialog(onClose = vi.fn()) {
  return render(dialog(onClose))
}

beforeEach(() => {
  __resetAvailableModelsCache()
  api.listCheatSheets.mockResolvedValue([])
  sheetState.chatModels = []
  sheetState.availableModels = { note_generation: [], slide_parsing: [], lecture_parsing: [], parsing: [] }
  modelDefaultsState.current = null
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('CheatSheetDialog', () => {
  it('loads the stored sheets of the course and shows the newest one', async () => {
    api.listCheatSheets.mockResolvedValue([summary('new', '2026-12-10T09:00:00+00:00')])
    api.getCheatSheet.mockResolvedValue(sheet('new', '# Memory sheet\n\n# [1,Q] Quick reference'))

    renderDialog(vi.fn())

    expect(await screen.findByTestId('rendered')).toHaveTextContent('# Quick reference · Q')
    expect(api.listCheatSheets).toHaveBeenCalledWith({ type: 'course', id: 'c1' })
    expect(api.getCheatSheet).toHaveBeenCalledWith('new')
    expect(screen.getByRole('dialog', { name: 'Cheat sheet: Operating systems' })).toBeInTheDocument()
  })

  it('offers an empty state, queues the task and shows the sheet it produced', async () => {
    api.startCheatSheetGeneration.mockResolvedValue({ task_id: 't1', status: 'pending', existing: false })
    poll.mockResolvedValue('s1')
    api.getCheatSheet.mockResolvedValue(sheet('s1', '# First sheet'))
    const user = userEvent.setup()
    renderDialog(vi.fn())

    expect(await screen.findByText(/No cheat sheet yet/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Generate cheat sheet' }))

    expect(await screen.findByTestId('rendered')).toHaveTextContent('# First sheet')
    expect(api.startCheatSheetGeneration).toHaveBeenCalledWith({ type: 'course', id: 'c1' })
    expect(poll).toHaveBeenCalledWith('t1', expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(api.getCheatSheet).toHaveBeenCalledWith('s1')
    expect(screen.queryByText(/No cheat sheet yet/)).not.toBeInTheDocument()
  })

  it('opens with the cheat sheet default model and sends it with generation', async () => {
    sheetState.chatModels = [
      { id: 'cheat-default', name: 'Cheat Default', endpoint_id: 'p1' },
      { id: 'cheat-other', name: 'Cheat Other', endpoint_id: 'p1' },
    ]
    sheetState.availableModels = {
      note_generation: [
        { id: 'cheat-default', name: 'Cheat Default' },
        { id: 'cheat-other', name: 'Cheat Other' },
      ],
      slide_parsing: [],
      lecture_parsing: [],
      parsing: [],
    }
    const saveDefault = vi.fn()
    modelDefaultsState.current = {
      defaults: {
        cheatsheet: { endpoint_id: 'p1', model: 'cheat-default', source: 'saved', invalidated: null },
      },
      saveDefault,
    }
    api.startCheatSheetGeneration.mockResolvedValue({ task_id: 't1', status: 'pending', existing: false })
    poll.mockResolvedValue('s1')
    api.getCheatSheet.mockResolvedValue(sheet('s1', '# First sheet'))
    const user = userEvent.setup()
    renderDialog(vi.fn())
    await screen.findByText(/No cheat sheet yet/)
    const selector = screen.getByRole('button', { name: 'cheatsheet model' })
    await waitFor(() => expect(selector).toHaveTextContent('Cheat Default'))

    await user.click(screen.getByRole('button', { name: 'Generate cheat sheet' }))

    await waitFor(() =>
      expect(api.startCheatSheetGeneration).toHaveBeenCalledWith(
        { type: 'course', id: 'c1' },
        { model: 'cheat-default', provider: 'p1' },
      ),
    )
    expect(saveDefault).not.toHaveBeenCalled()
  })

  it('sends an external Agent default model and provider with generation', async () => {
    sheetState.chatModels = [{ id: 'endpoint-model', name: 'Endpoint Model', endpoint_id: 'p1' }]
    sheetState.availableModels = {
      note_generation: [{ id: 'endpoint-model', name: 'Endpoint Model' }],
      slide_parsing: [],
      lecture_parsing: [],
      parsing: [],
    }
    modelDefaultsState.current = {
      defaults: {
        cheatsheet: {
          profile_id: 'p-codex',
          profile_name: 'Codex Fast',
          endpoint_id: 'agent:codex',
          model: 'gpt-5-codex',
          source: 'saved',
          invalidated: null,
        },
      },
      saveDefault: vi.fn(),
    }
    api.startCheatSheetGeneration.mockResolvedValue({ task_id: 't1', status: 'pending', existing: false })
    poll.mockResolvedValue('s1')
    api.getCheatSheet.mockResolvedValue(sheet('s1', '# First sheet'))
    const user = userEvent.setup()
    renderDialog(vi.fn())
    await screen.findByText(/No cheat sheet yet/)
    const selector = screen.getByRole('button', { name: 'cheatsheet model' })
    await waitFor(() => expect(selector).toHaveTextContent('gpt-5-codex'))
    const submit = screen.getByRole('button', { name: 'Generate cheat sheet' })
    expect(submit).toBeEnabled()

    await user.click(submit)

    await waitFor(() =>
      expect(api.startCheatSheetGeneration).toHaveBeenCalledWith(
        { type: 'course', id: 'c1' },
        { model: 'gpt-5-codex', provider: 'agent:codex' },
      ),
    )
  })

  it('keeps sending an offline external Agent default in the self-hosted edition', async () => {
    sheetState.chatModels = [{ id: 'endpoint-model', name: 'Endpoint Model', endpoint_id: 'p1' }]
    sheetState.availableModels = {
      note_generation: [{ id: 'endpoint-model', name: 'Endpoint Model' }],
      slide_parsing: [],
      lecture_parsing: [],
      parsing: [],
    }
    modelDefaultsState.current = {
      defaults: {
        cheatsheet: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'p1',
          model: 'endpoint-model',
          source: 'fallback',
          invalidated: {
            profile_id: 'p-codex',
            profile_name: 'Codex Fast',
            endpoint_id: 'agent:codex',
            model: 'gpt-5-codex',
            reason: 'provider_unavailable',
          },
        },
      },
      saveDefault: vi.fn(),
    }
    api.startCheatSheetGeneration.mockResolvedValue({ task_id: 't1', status: 'pending', existing: false })
    poll.mockResolvedValue('s1')
    api.getCheatSheet.mockResolvedValue(sheet('s1', '# First sheet'))
    const user = userEvent.setup()
    renderDialog(vi.fn())
    await screen.findByText(/No cheat sheet yet/)
    const selector = screen.getByRole('button', { name: 'cheatsheet model' })
    await waitFor(() => expect(selector).toHaveTextContent('gpt-5-codex'))
    const submit = screen.getByRole('button', { name: 'Generate cheat sheet' })
    expect(submit).toBeEnabled()

    await user.click(submit)

    await waitFor(() =>
      expect(api.startCheatSheetGeneration).toHaveBeenCalledWith(
        { type: 'course', id: 'c1' },
        { model: 'gpt-5-codex', provider: 'agent:codex' },
      ),
    )
  })

  it('waits for the saved choice, then blocks a removed endpoint until a manual replacement', async () => {
    const user = userEvent.setup()
    sheetState.chatModels = [{ id: 'm', name: 'M', endpoint_id: 'lab' }]
    sheetState.availableModels.note_generation = [{ id: 'm', name: 'M' }]
    modelDefaultsState.current = { defaults: null, loading: true, saveDefault: vi.fn() }
    const { rerender } = renderDialog()
    const submit = screen.getByRole('button', { name: 'Generate cheat sheet' })
    expect(submit).toBeDisabled()
    modelDefaultsState.current = {
      defaults: { cheatsheet: { endpoint_id: 'gone', model: 'm', source: 'saved', invalidated: null } },
      saveDefault: vi.fn(),
    }
    rerender(dialog())
    expect(screen.getByText('Endpoint removed')).toBeVisible()
    expect(submit).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'cheatsheet model' }))
    await user.click(await screen.findByRole('button', { name: 'M' }))
    expect(submit).toBeEnabled()
    expect(api.startCheatSheetGeneration).not.toHaveBeenCalled()
  })

  it('explains a failed default model read and keeps generating without a model', async () => {
    modelDefaultsState.current = {
      defaults: null,
      loading: false,
      error: 'defaults unavailable',
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    api.startCheatSheetGeneration.mockResolvedValue({ task_id: 't1', status: 'pending', existing: false })
    poll.mockResolvedValue('s1')
    api.getCheatSheet.mockResolvedValue(sheet('s1', '# First sheet'))
    const user = userEvent.setup()
    renderDialog(vi.fn())

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your default model.')
    await user.click(screen.getByRole('button', { name: 'Generate cheat sheet' }))
    await waitFor(() => expect(api.startCheatSheetGeneration).toHaveBeenCalledWith({ type: 'course', id: 'c1' }))
  })

  it('shows the worker step while generating and keeps the dialog closable', async () => {
    api.startCheatSheetGeneration.mockResolvedValue({ task_id: 't1', status: 'pending', existing: false })
    let report: (progress: { step: string; percent: number }) => void = () => undefined
    let finish: (sheetId: string) => void = () => undefined
    poll.mockImplementation(
      (_id: string, options: { onProgress: typeof report }) =>
        new Promise<string>((resolve) => {
          report = options.onProgress
          finish = resolve
        }),
    )
    api.getCheatSheet.mockResolvedValue(sheet('s1', '# Done'))
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderDialog(onClose)
    await screen.findByText(/No cheat sheet yet/)

    await user.click(screen.getByRole('button', { name: 'Generate cheat sheet' }))

    expect(screen.getByRole('button', { name: 'Generating cheat sheet...' })).toBeDisabled()
    await waitFor(() => expect(poll).toHaveBeenCalled())
    act(() => report({ step: 'writing', percent: 40 }))
    expect(screen.getByRole('status')).toHaveTextContent('Writing the cheat sheet 40%')
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled()
    await act(async () => finish('s1'))
    expect(await screen.findByTestId('rendered')).toHaveTextContent('# Done')
    expect(screen.getByRole('button', { name: 'Generate cheat sheet' })).toBeEnabled()
  })

  it('stops polling when the dialog goes away, leaving the task to finish on the worker', async () => {
    api.startCheatSheetGeneration.mockResolvedValue({ task_id: 't1', status: 'pending', existing: false })
    let signal: AbortSignal | undefined
    poll.mockImplementation((_id: string, options: { signal: AbortSignal }) => {
      signal = options.signal
      return new Promise<string>(() => undefined)
    })
    const user = userEvent.setup()
    const { unmount } = renderDialog(vi.fn())
    await screen.findByText(/No cheat sheet yet/)
    await user.click(screen.getByRole('button', { name: 'Generate cheat sheet' }))
    await waitFor(() => expect(signal).toBeDefined())

    unmount()

    expect(signal?.aborted).toBe(true)
  })

  testChineseErrors('generating a cheat sheet', async (message, expected) => {
    api.startCheatSheetGeneration.mockResolvedValueOnce({ task_id: 't1', status: 'pending', existing: false })
    poll.mockRejectedValueOnce(new TaskFailed(message))
    renderDialog()
    await screen.findByText(/还没有速查表/)
    await userEvent.click(screen.getByRole('button', { name: '生成速查表' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('shows the worker failure message and allows another attempt', async () => {
    api.startCheatSheetGeneration.mockResolvedValue({ task_id: 't1', status: 'pending', existing: false })
    poll.mockRejectedValue(new TaskFailed('The model call failed: upstream down'))
    const user = userEvent.setup()
    renderDialog(vi.fn())
    await screen.findByText(/No cheat sheet yet/)

    await user.click(screen.getByRole('button', { name: 'Generate cheat sheet' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('The model call failed: upstream down')
    expect(captureError).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Generate cheat sheet' })).toBeEnabled()
  })

  it('shows the server message when generation is refused', async () => {
    api.startCheatSheetGeneration.mockRejectedValue(
      new ApiError('Insufficient balance: -5 tokens. Please top up.', 402, 'Payment Required'),
    )
    const user = userEvent.setup()
    renderDialog(vi.fn())
    await screen.findByText(/No cheat sheet yet/)

    await user.click(screen.getByRole('button', { name: 'Generate cheat sheet' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Insufficient balance: -5 tokens. Please top up.')
    expect(captureError).not.toHaveBeenCalled()
    expect(poll).not.toHaveBeenCalled()
  })

  it('reports server errors through captureError', async () => {
    api.startCheatSheetGeneration.mockRejectedValue(new ApiError('boom', 500, 'Internal Server Error'))
    captureError.mockReturnValueOnce('Something went wrong')
    const user = userEvent.setup()
    renderDialog(vi.fn())
    await screen.findByText(/No cheat sheet yet/)

    await user.click(screen.getByRole('button', { name: 'Generate cheat sheet' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong')
    expect(captureError).toHaveBeenCalledWith(expect.any(ApiError), 'cheatsheet-generate')
  })

  it('reloads only the generated sheet when its content fails to load', async () => {
    api.startCheatSheetGeneration.mockResolvedValue({ task_id: 't1', status: 'pending', existing: false })
    poll.mockResolvedValue('s1')
    api.getCheatSheet
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce(sheet('s1', '# First sheet'))
    const user = userEvent.setup()
    renderDialog(vi.fn())
    await screen.findByText(/No cheat sheet yet/)

    await user.click(screen.getByRole('button', { name: 'Generate cheat sheet' }))

    expect(await screen.findByRole('button', { name: 'Reload content' })).toBeEnabled()
    expect(screen.getByRole('alert')).toHaveTextContent('Cheat sheet generated, but its content did not load.')
    expect(screen.queryByText(/No cheat sheet yet/)).not.toBeInTheDocument()
    expect(api.startCheatSheetGeneration).toHaveBeenCalledTimes(1)
    expect(api.getCheatSheet).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'Reload content' }))
    await waitFor(() => expect(api.getCheatSheet).toHaveBeenCalledTimes(2))
    expect(api.getCheatSheet).toHaveBeenLastCalledWith('s1')
    expect(screen.queryByText(/No cheat sheet yet/)).not.toBeInTheDocument()

    await waitFor(() => expect(screen.getByRole('button', { name: 'Reload content' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Reload content' }))
    await waitFor(() => expect(api.getCheatSheet).toHaveBeenCalledTimes(3))
    expect(api.getCheatSheet).toHaveBeenLastCalledWith('s1')
    expect(api.startCheatSheetGeneration).toHaveBeenCalledTimes(1)

    await waitFor(() => expect(screen.getByRole('button', { name: 'Reload content' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Reload content' }))

    expect(await screen.findByTestId('rendered')).toHaveTextContent('# First sheet')
    expect(api.getCheatSheet).toHaveBeenCalledTimes(4)
    expect(api.getCheatSheet).toHaveBeenLastCalledWith('s1')
    expect(api.startCheatSheetGeneration).toHaveBeenCalledTimes(1)
    expect(api.listCheatSheets).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Reload content' })).not.toBeInTheDocument()
    expect(screen.queryByText(/No cheat sheet yet/)).not.toBeInTheDocument()
  })

  it('shows a load failure', async () => {
    api.listCheatSheets.mockRejectedValue(new ApiError('Not allowed', 403, 'Forbidden'))

    renderDialog(vi.fn())

    expect(await screen.findByRole('alert')).toHaveTextContent('Not allowed')
  })

  it('switches between stored sheets', async () => {
    api.listCheatSheets.mockResolvedValue([
      summary('new', '2026-12-10T09:00:00+00:00'),
      summary('old', '2026-12-09T09:00:00+00:00'),
    ])
    api.getCheatSheet.mockImplementation(async (id: string) => sheet(id, `# Sheet ${id}`))
    const user = userEvent.setup()
    renderDialog(vi.fn())
    expect(await screen.findByTestId('rendered')).toHaveTextContent('# Sheet new')

    await user.selectOptions(screen.getByRole('combobox', { name: 'Saved cheat sheets' }), 'old')

    await waitFor(() => expect(screen.getByTestId('rendered')).toHaveTextContent('# Sheet old'))
  })

  it('notes when a sheet is not personalized or its notes were cut', async () => {
    api.listCheatSheets.mockResolvedValue([summary('s', '2026-12-10T09:00:00+00:00')])
    api.getCheatSheet.mockResolvedValue(sheet('s', '# Sheet', { personalized: false, sources_truncated: true }))

    renderDialog(vi.fn())

    expect(await screen.findByText(/not personalized/)).toBeInTheDocument()
    expect(screen.getByText(/were cut for this sheet/)).toBeInTheDocument()
  })

  it('prints the sheet and closes on request', async () => {
    api.listCheatSheets.mockResolvedValue([summary('s', '2026-12-10T09:00:00+00:00')])
    api.getCheatSheet.mockResolvedValue(sheet('s', '# Sheet'))
    const print = vi.spyOn(window, 'print').mockImplementation(() => undefined)
    const onClose = vi.fn()
    const user = userEvent.setup()
    renderDialog(onClose)
    await screen.findByTestId('rendered')

    await user.click(screen.getByRole('button', { name: 'Print or save as PDF' }))
    await user.click(screen.getByRole('button', { name: 'Close' }))

    expect(print).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    print.mockRestore()
  })

  it('cannot print before a sheet exists', async () => {
    renderDialog(vi.fn())
    await screen.findByText(/No cheat sheet yet/)

    expect(screen.getByRole('button', { name: 'Print or save as PDF' })).toBeDisabled()
  })

  it('downloads the current sheet under the file name from the server', async () => {
    api.listCheatSheets.mockResolvedValue([summary('s1', '2026-12-10T09:00:00+00:00')])
    api.getCheatSheet.mockResolvedValue(sheet('s1', '# Sheet'))
    api.downloadCheatSheet.mockResolvedValue({
      blob: new Blob(['# Sheet'], { type: 'text/markdown' }),
      fileName: 'Memory sheet.md',
    })
    const createObjectURL = vi.fn(() => 'blob:sheet')
    const revokeObjectURL = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    const user = userEvent.setup()
    renderDialog(vi.fn())
    await screen.findByTestId('rendered')

    await user.click(screen.getByRole('button', { name: 'Download' }))

    await waitFor(() => expect(click).toHaveBeenCalledTimes(1))
    const link = click.mock.instances[0] as unknown as HTMLAnchorElement
    expect(api.downloadCheatSheet).toHaveBeenCalledWith('s1')
    expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob))
    expect(link.download).toBe('Memory sheet.md')
    expect(link.href).toBe('blob:sheet')
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:sheet')
    click.mockRestore()
  })

  it('reports a download failure without leaving the dialog', async () => {
    api.listCheatSheets.mockResolvedValue([summary('s1', '2026-12-10T09:00:00+00:00')])
    api.getCheatSheet.mockResolvedValue(sheet('s1', '# Sheet'))
    api.downloadCheatSheet.mockRejectedValue(new ApiError('Cheat sheet not found', 404, 'Not Found'))
    const user = userEvent.setup()
    renderDialog(vi.fn())
    await screen.findByTestId('rendered')

    await user.click(screen.getByRole('button', { name: 'Download' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Cheat sheet not found')
    expect(captureError).not.toHaveBeenCalled()
  })

  it('moves the current sheet to Trash after confirmation and restores it from Undo', async () => {
    api.listCheatSheets
      .mockResolvedValueOnce([summary('s1', '2026-12-10T09:00:00+00:00')])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([summary('s1', '2026-12-10T09:00:00+00:00')])
    api.getCheatSheet.mockResolvedValue(sheet('s1', '# Sheet'))
    api.deleteCheatSheet.mockResolvedValue({ success: true })
    api.restoreTrashItem.mockResolvedValue({ success: true })
    const user = userEvent.setup()
    renderDialog(vi.fn())
    await screen.findByTestId('rendered')

    await user.click(screen.getByRole('button', { name: 'Delete cheat sheet' }))
    expect(screen.getByRole('heading', { name: 'Delete cheat sheet' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Delete' }))

    expect(api.deleteCheatSheet).toHaveBeenCalledWith('s1')
    expect(await screen.findByText(/No cheat sheet yet/)).toBeInTheDocument()
    expect(await screen.findByText('Moved to Trash')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Undo' }))

    await waitFor(() => expect(api.restoreTrashItem).toHaveBeenCalledWith('cheatsheet', 's1'))
    expect(await screen.findByTestId('rendered')).toHaveTextContent('# Sheet')
  })
})
