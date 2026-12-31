import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SectionCollapseContext, type SectionCollapse } from '../../components/ui/sectionCollapse'
import { ApiError } from '../../services/api/client'
import type {
  EndpointConfig,
  TranscriptionIssue,
  TranscriptionSettings as TranscriptionConfig,
  TranscriptionSettingsResponse,
  TranscriptionTestResponse,
} from '../../services/api'
import { TranscriptionSettings } from './TranscriptionSettings'

let local = true
let endpointsState: EndpointConfig[] = []

const api = vi.hoisted(() => ({
  getTranscriptionSettings: vi.fn(),
  saveTranscriptionSettings: vi.fn(),
  testTranscription: vi.fn(),
}))

vi.mock('../../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return local
  },
}))
vi.mock('../../contexts/EndpointConfigContext', () => ({
  useEndpointConfig: () => ({ endpoints: endpointsState }),
}))
vi.mock('../../services/api', () => ({ apiService: api }))
vi.mock('react-i18next', async () => (await import('../../test/localeI18n')).keyLabelMock)

function endpoint(overrides: Partial<EndpointConfig> = {}): EndpointConfig {
  return {
    endpoint_id: 'openai',
    display_name: 'OpenAI',
    driver: 'openai_chat',
    base_url: 'https://api.openai.com/v1',
    models_url: '',
    default_model: 'whisper-1',
    model_ids: ['whisper-1', 'gpt-4o-mini'],
    is_active: true,
    is_system: false,
    enabled: true,
    api_key_configured: true,
    ...overrides,
  }
}

const openaiEndpoint = endpoint({ endpoint_id: 'openai', display_name: 'OpenAI' })
const localEndpoint = endpoint({
  endpoint_id: 'local',
  display_name: 'Local Whisper',
  base_url: 'http://host.docker.internal:8000/v1',
  model_ids: ['sensevoice-small', 'whisper-large-v3'],
})
const groqEndpoint = endpoint({
  endpoint_id: 'groq',
  display_name: 'Groq',
  base_url: 'https://api.groq.com/openai/v1',
  model_ids: [],
})

function settings(overrides: Partial<TranscriptionConfig> = {}): TranscriptionConfig {
  return {
    endpoint_id: 'openai',
    model: 'whisper-1',
    language: '',
    chunk_seconds: null,
    parallel: null,
    timestamps: null,
    updated_at: '2026-12-30T10:00:00Z',
    ...overrides,
  }
}

function settingsResponse(
  overrides: Partial<TranscriptionConfig> = {},
  issue: TranscriptionIssue | null = null,
): TranscriptionSettingsResponse {
  return { settings: settings(overrides), issue }
}

function testResponse(overrides: Partial<TranscriptionTestResponse> = {}): TranscriptionTestResponse {
  return {
    success: true,
    message: 'ok',
    latency_ms: 820,
    text: 'hello class',
    timestamps: 'segment',
    ...overrides,
  }
}

function renderPage() {
  return render(
    <MemoryRouter>
      <TranscriptionSettings />
    </MemoryRouter>,
  )
}

function pageTree(active: boolean, collapse?: SectionCollapse) {
  const content = (
    <MemoryRouter>
      <TranscriptionSettings active={active} />
    </MemoryRouter>
  )
  return collapse ? (
    <SectionCollapseContext.Provider value={collapse}>{content}</SectionCollapseContext.Provider>
  ) : (
    content
  )
}

async function renderLoaded() {
  renderPage()
  return (await screen.findByRole('combobox', { name: 'Connection' })) as HTMLSelectElement
}

beforeEach(() => {
  local = true
  endpointsState = [openaiEndpoint, localEndpoint, groqEndpoint]
  api.getTranscriptionSettings.mockReset()
  api.saveTranscriptionSettings.mockReset()
  api.testTranscription.mockReset()
  api.getTranscriptionSettings.mockResolvedValue(settingsResponse())
})

describe('Transcription settings', () => {
  it('saves the chosen settings before testing and shows the heard text with latency', async () => {
    const calls: string[] = []
    api.saveTranscriptionSettings.mockImplementation(async (request) => {
      calls.push('save')
      const saved = settingsResponse({
        endpoint_id: request.endpoint_id,
        model: request.model,
        language: request.language,
        chunk_seconds: request.chunk_seconds,
        parallel: request.parallel,
        timestamps: null,
      })
      api.getTranscriptionSettings.mockResolvedValue(saved)
      return saved
    })
    api.testTranscription.mockImplementation(async () => {
      calls.push('test')
      return testResponse({ text: 'lecture opening', latency_ms: 820, timestamps: 'segment' })
    })
    const user = userEvent.setup()
    const connection = await renderLoaded()
    expect(connection).toHaveValue('openai')
    const model = screen.getByLabelText('Model')
    expect(model).toHaveValue('whisper-1')

    await user.clear(model)
    await user.type(model, 'whisper-custom')
    await user.click(screen.getByText('Advanced'))
    await user.type(screen.getByLabelText('Language'), 'zh')
    await user.type(screen.getByLabelText('Chunk length (seconds)'), '120')
    await user.type(screen.getByLabelText('Parallel chunks'), '2')
    await user.click(screen.getByRole('button', { name: 'Save and test' }))

    expect(await screen.findByRole('status')).toHaveTextContent('Heard: “lecture opening” · 820 ms')
    expect(calls).toEqual(['save', 'test'])
    expect(api.saveTranscriptionSettings).toHaveBeenCalledWith({
      endpoint_id: 'openai',
      model: 'whisper-custom',
      language: 'zh',
      chunk_seconds: 120,
      parallel: 2,
      base_updated_at: '2026-12-30T10:00:00Z',
    })
    expect(api.testTranscription).toHaveBeenCalledWith({
      endpoint_id: 'openai',
      model: 'whisper-custom',
      language: 'zh',
    })
    expect(screen.getByText('Timestamps are included, so notes can jump to the matching sentence.')).toBeInTheDocument()
  })

  it('only tests without saving when nothing changed', async () => {
    api.testTranscription.mockResolvedValue(testResponse())
    const user = userEvent.setup()
    await renderLoaded()

    await user.click(screen.getByRole('button', { name: 'Test' }))

    expect(await screen.findByRole('status')).toHaveTextContent('Heard: “hello class” · 820 ms')
    expect(api.saveTranscriptionSettings).not.toHaveBeenCalled()
    expect(api.testTranscription).toHaveBeenCalledWith({
      endpoint_id: 'openai',
      model: 'whisper-1',
      language: '',
    })
  })

  it('sends the loaded updated_at with a save and null before the first save', async () => {
    const user = userEvent.setup()
    api.getTranscriptionSettings
      .mockResolvedValueOnce(settingsResponse())
      .mockResolvedValue(settingsResponse({ model: 'whisper-1-custom' }))
    api.saveTranscriptionSettings.mockImplementation(async (request) =>
      settingsResponse({
        endpoint_id: request.endpoint_id,
        model: request.model,
        language: request.language,
        chunk_seconds: request.chunk_seconds,
        parallel: request.parallel,
      }),
    )
    api.testTranscription.mockResolvedValue(testResponse())
    const view = renderPage()
    const model = await screen.findByLabelText('Model')
    await user.type(model, '-custom')
    await user.click(screen.getByRole('button', { name: 'Save and test' }))

    await waitFor(() =>
      expect(api.saveTranscriptionSettings).toHaveBeenCalledWith({
        endpoint_id: 'openai',
        model: 'whisper-1-custom',
        language: '',
        chunk_seconds: null,
        parallel: null,
        base_updated_at: '2026-12-30T10:00:00Z',
      }),
    )
    await screen.findByRole('status')
    view.unmount()

    api.saveTranscriptionSettings.mockClear()
    api.testTranscription.mockClear()
    api.getTranscriptionSettings.mockReset()
    api.getTranscriptionSettings.mockResolvedValue({ settings: null, issue: null })
    renderPage()
    const firstModel = await screen.findByLabelText('Model')
    await waitFor(() => expect(firstModel).toHaveValue('whisper-1'))
    await user.click(screen.getByRole('button', { name: 'Save and test' }))

    await waitFor(() =>
      expect(api.saveTranscriptionSettings).toHaveBeenCalledWith({
        endpoint_id: 'openai',
        model: 'whisper-1',
        language: '',
        chunk_seconds: null,
        parallel: null,
        base_updated_at: null,
      }),
    )
    await screen.findByRole('status')
  })

  it('reloads the latest settings on 409, reapplies my changes on request and saves against the new version', async () => {
    const latest = settingsResponse({
      language: 'en',
      updated_at: '2026-12-30T11:00:00Z',
    })
    const saved = settingsResponse({
      language: 'en',
      parallel: 3,
      updated_at: '2026-12-30T12:00:00Z',
    })
    api.getTranscriptionSettings
      .mockResolvedValueOnce(settingsResponse())
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce(saved)
    api.saveTranscriptionSettings
      .mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
      .mockResolvedValueOnce(saved)
    api.testTranscription.mockResolvedValue(testResponse())
    const user = userEvent.setup()
    await renderLoaded()
    await user.click(screen.getByText('Advanced'))
    await user.type(screen.getByLabelText('Parallel chunks'), '3')

    await user.click(screen.getByRole('button', { name: 'Save and test' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      'These settings were changed in another tab. The latest version is shown.',
    )
    expect(screen.getByLabelText('Language')).toHaveValue('en')
    expect(screen.getByLabelText('Parallel chunks')).toHaveValue(null)
    expect(api.testTranscription).not.toHaveBeenCalled()

    await user.click(within(alert).getByRole('button', { name: 'Reapply my changes' }))

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Language')).toHaveValue('en')
    expect(screen.getByLabelText('Parallel chunks')).toHaveValue(3)

    const save = screen.getByRole('button', { name: 'Save and test' })
    await waitFor(() => expect(save).toBeEnabled())
    await user.click(save)

    await waitFor(() =>
      expect(api.saveTranscriptionSettings).toHaveBeenLastCalledWith({
        endpoint_id: 'openai',
        model: 'whisper-1',
        language: 'en',
        chunk_seconds: null,
        parallel: 3,
        base_updated_at: '2026-12-30T11:00:00Z',
      }),
    )
    expect(api.saveTranscriptionSettings).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(api.testTranscription).toHaveBeenCalledTimes(1))
  })

  it('treats the auto-selected connection and model as the starting point before the first save', async () => {
    const latest = settingsResponse({
      model: 'gpt-4o-transcribe',
      updated_at: '2026-12-30T11:00:00Z',
    })
    const saved = settingsResponse({
      model: 'gpt-4o-transcribe',
      parallel: 3,
      updated_at: '2026-12-30T12:00:00Z',
    })
    api.getTranscriptionSettings
      .mockResolvedValueOnce({ settings: null, issue: null })
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce(saved)
    api.saveTranscriptionSettings
      .mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
      .mockResolvedValueOnce(saved)
    api.testTranscription.mockResolvedValue(testResponse())
    const user = userEvent.setup()
    const connection = await renderLoaded()
    expect(connection).toHaveValue('openai')
    const model = screen.getByLabelText('Model')
    await waitFor(() => expect(model).toHaveValue('whisper-1'))
    await user.click(screen.getByText('Advanced'))
    await user.type(screen.getByLabelText('Parallel chunks'), '3')

    await user.click(screen.getByRole('button', { name: 'Save and test' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      'These settings were changed in another tab. The latest version is shown.',
    )
    expect(screen.getByLabelText('Model')).toHaveValue('gpt-4o-transcribe')
    expect(screen.getByLabelText('Parallel chunks')).toHaveValue(null)
    expect(api.saveTranscriptionSettings).toHaveBeenLastCalledWith({
      endpoint_id: 'openai',
      model: 'whisper-1',
      language: '',
      chunk_seconds: null,
      parallel: 3,
      base_updated_at: null,
    })

    await user.click(within(alert).getByRole('button', { name: 'Reapply my changes' }))

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Model')).toHaveValue('gpt-4o-transcribe')
    expect(screen.getByLabelText('Parallel chunks')).toHaveValue(3)

    const save = screen.getByRole('button', { name: 'Save and test' })
    await waitFor(() => expect(save).toBeEnabled())
    await user.click(save)

    await waitFor(() =>
      expect(api.saveTranscriptionSettings).toHaveBeenLastCalledWith({
        endpoint_id: 'openai',
        model: 'gpt-4o-transcribe',
        language: '',
        chunk_seconds: null,
        parallel: 3,
        base_updated_at: '2026-12-30T11:00:00Z',
      }),
    )
    expect(api.saveTranscriptionSettings).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(api.testTranscription).toHaveBeenCalledTimes(1))
  })

  it('keeps Reapply my changes available after editing another field during a conflict', async () => {
    api.getTranscriptionSettings
      .mockResolvedValueOnce(settingsResponse())
      .mockResolvedValueOnce(settingsResponse({ language: 'en', updated_at: '2026-12-30T11:00:00Z' }))
    api.saveTranscriptionSettings.mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
    const user = userEvent.setup()
    const connection = await renderLoaded()
    await user.click(screen.getByText('Advanced'))
    await user.type(screen.getByLabelText('Parallel chunks'), '3')
    await user.click(screen.getByRole('button', { name: 'Save and test' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'These settings were changed in another tab. The latest version is shown.',
    )
    await user.clear(screen.getByLabelText('Language'))
    await user.type(screen.getByLabelText('Language'), 'zh')

    expect(connection).toHaveValue('openai')
    expect(screen.getByLabelText('Language')).toHaveValue('zh')
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('These settings were changed in another tab. The latest version is shown.')
    expect(within(alert).getByRole('button', { name: 'Reapply my changes' })).toBeInTheDocument()
  })

  it('keeps the draft and explains when a conflict reload fails, then saves again', async () => {
    const saved = settingsResponse({ parallel: 3, updated_at: '2026-12-30T12:00:00Z' })
    api.getTranscriptionSettings
      .mockResolvedValueOnce(settingsResponse())
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(saved)
    api.saveTranscriptionSettings
      .mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
      .mockResolvedValueOnce(saved)
    api.testTranscription.mockResolvedValue(testResponse())
    const user = userEvent.setup()
    await renderLoaded()
    await user.click(screen.getByText('Advanced'))
    await user.type(screen.getByLabelText('Parallel chunks'), '3')

    await user.click(screen.getByRole('button', { name: 'Save and test' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'These settings were changed in another tab. The latest version could not be loaded. Try again.',
    )
    expect(screen.getByLabelText('Language')).toHaveValue('')
    expect(screen.getByLabelText('Parallel chunks')).toHaveValue(3)
    expect(screen.queryByRole('button', { name: 'Reapply my changes' })).not.toBeInTheDocument()

    const save = screen.getByRole('button', { name: 'Save and test' })
    await waitFor(() => expect(save).toBeEnabled())
    await user.click(save)

    await waitFor(() => expect(api.saveTranscriptionSettings).toHaveBeenCalledTimes(2))
    expect(api.saveTranscriptionSettings).toHaveBeenLastCalledWith({
      endpoint_id: 'openai',
      model: 'whisper-1',
      language: '',
      chunk_seconds: null,
      parallel: 3,
      base_updated_at: '2026-12-30T10:00:00Z',
    })
    await waitFor(() => expect(api.testTranscription).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the saved settings and says so when the test fails', async () => {
    api.saveTranscriptionSettings.mockResolvedValue(settingsResponse({ model: 'whisper-custom' }))
    api.testTranscription.mockResolvedValue(
      testResponse({ success: false, message: 'The model rejected the request.', text: '', timestamps: null }),
    )
    const user = userEvent.setup()
    await renderLoaded()
    await user.clear(screen.getByLabelText('Model'))
    await user.type(screen.getByLabelText('Model'), 'whisper-custom')

    await user.click(screen.getByRole('button', { name: 'Save and test' }))

    expect(api.saveTranscriptionSettings).toHaveBeenCalledTimes(1)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Settings saved, but the test did not pass.')
    expect(alert).toHaveTextContent('The model rejected the request.')
    expect(screen.getByRole('button', { name: 'Test' })).toBeInTheDocument()

    api.testTranscription.mockResolvedValue(testResponse())
    await user.click(screen.getByRole('button', { name: 'Test' }))
    await waitFor(() => expect(api.testTranscription).toHaveBeenCalledTimes(2))
    expect(api.saveTranscriptionSettings).toHaveBeenCalledTimes(1)
  })

  it('shows the text-only caveat after a test and after a fresh load', async () => {
    api.testTranscription.mockResolvedValue(testResponse({ timestamps: 'text' }))
    const user = userEvent.setup()
    const view = renderPage()
    await screen.findByRole('combobox', { name: 'Connection' })

    await user.click(screen.getByRole('button', { name: 'Test' }))

    expect(
      await screen.findByText(
        'This service returns text only, so jumps land within about 60 seconds. For more precise jumps, choose a model that supports timestamps, such as whisper.',
      ),
    ).toBeInTheDocument()
    expect(
      screen.queryByText('Timestamps are included, so notes can jump to the matching sentence.'),
    ).not.toBeInTheDocument()

    view.unmount()
    api.getTranscriptionSettings.mockResolvedValue(
      settingsResponse({ timestamps: 'text', chunk_seconds: 90 }),
    )
    await renderLoaded()
    expect(
      screen.getByText(
        'This service returns text only, so jumps land within about 90 seconds. For more precise jumps, choose a model that supports timestamps, such as whisper.',
      ),
    ).toBeInTheDocument()
  })

  it('auto-fills suggestions on connection changes but keeps a handwritten model', async () => {
    const user = userEvent.setup()
    const connection = await renderLoaded()
    const model = screen.getByLabelText('Model')
    expect(model).toHaveValue('whisper-1')
    const suggestions = document.getElementById(model.getAttribute('list') ?? '')
    expect(Array.from(suggestions?.querySelectorAll('option') ?? []).map((option) => option.getAttribute('value'))).toEqual([
      'whisper-1',
      'gpt-4o-transcribe',
    ])

    await user.selectOptions(connection, 'local')
    expect(model).toHaveValue('sensevoice-small')

    await user.clear(model)
    await user.type(model, 'my-whisper-model')
    await user.selectOptions(connection, 'openai')
    expect(model).toHaveValue('my-whisper-model')

    await user.clear(model)
    await user.selectOptions(connection, 'groq')
    expect(model).toHaveValue('whisper-large-v3-turbo')
  })

  it.each([
    ['disabled', { enabled: false }, 'Old (Disabled)'],
    ['removed', null, 'old (Removed)'],
  ] as const)('keeps a saved connection that was %s in the list', async (kind, override, optionLabel) => {
    endpointsState = [
      endpoint({ endpoint_id: 'other', display_name: 'Other' }),
      ...(override ? [endpoint({ endpoint_id: 'old', display_name: 'Old', ...override })] : []),
    ]
    api.getTranscriptionSettings.mockResolvedValue(
      settingsResponse({ endpoint_id: 'old', model: 'whisper-1' }),
    )

    const connection = await renderLoaded()

    expect(connection).toHaveValue('old')
    expect(screen.getByRole('option', { name: optionLabel })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Other' })).toBeInTheDocument()
    expect(kind).toBeTruthy()
  })

  it('submits only once when the action is clicked repeatedly', async () => {
    const save = Promise.withResolvers<TranscriptionSettingsResponse>()
    const test = Promise.withResolvers<TranscriptionTestResponse>()
    api.saveTranscriptionSettings.mockReturnValue(save.promise)
    api.testTranscription.mockReturnValue(test.promise)
    const user = userEvent.setup()
    await renderLoaded()
    await user.type(screen.getByLabelText('Model'), '-custom')
    const button = screen.getByRole('button', { name: 'Save and test' })

    fireEvent.click(button)
    fireEvent.click(button)
    expect(api.saveTranscriptionSettings).toHaveBeenCalledTimes(1)

    await act(async () => {
      const saved = settingsResponse({ model: 'whisper-1-custom' })
      api.getTranscriptionSettings.mockResolvedValue(saved)
      save.resolve(saved)
    })
    await waitFor(() => expect(api.testTranscription).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Test' })).toBeDisabled()
    await act(async () => {
      test.resolve(testResponse())
    })
    expect(await screen.findByRole('status')).toHaveTextContent('Heard: “hello class” · 820 ms')
    expect(api.testTranscription).toHaveBeenCalledTimes(1)
  })

  it('hides an old test result when the selection changes while the test is running', async () => {
    const test = Promise.withResolvers<TranscriptionTestResponse>()
    api.testTranscription.mockReturnValue(test.promise)
    const user = userEvent.setup()
    await renderLoaded()
    await user.click(screen.getByRole('button', { name: 'Test' }))
    await waitFor(() => expect(api.testTranscription).toHaveBeenCalledTimes(1))

    await user.clear(screen.getByLabelText('Model'))
    await user.type(screen.getByLabelText('Model'), 'other-model')
    await act(async () => {
      test.resolve(testResponse({ text: 'old transcript' }))
    })

    expect(screen.queryByText(/old transcript/)).not.toBeInTheDocument()
  })

  it('mentions host.docker.internal when a localhost service fails the test', async () => {
    endpointsState = [
      endpoint({
        endpoint_id: 'local',
        display_name: 'Local',
        base_url: 'http://localhost:8000/v1',
        model_ids: ['whisper-1'],
      }),
    ]
    api.getTranscriptionSettings.mockResolvedValue(settingsResponse({ endpoint_id: 'local' }))
    api.testTranscription.mockResolvedValue(
      testResponse({ success: false, message: 'Connection refused.', text: '', timestamps: null }),
    )
    const user = userEvent.setup()
    await renderLoaded()

    await user.click(screen.getByRole('button', { name: 'Test' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Connection refused.')
    expect(alert).toHaveTextContent(
      'Skiplec runs in Docker. Use host.docker.internal instead of localhost to reach a service on this computer.',
    )
  })

  it('shows the backend issue once for the saved connection', async () => {
    endpointsState = [
      endpoint({
        endpoint_id: 'openrouter',
        display_name: 'OpenRouter',
        base_url: 'https://openrouter.ai/api/v1',
        model_ids: [],
        api_key_configured: false,
      }),
    ]
    api.getTranscriptionSettings.mockResolvedValue({
      settings: settings({ endpoint_id: 'openrouter', model: 'openai/whisper-1' }),
      issue: { code: 'key_missing', message: 'Custom issue explanation' },
    })

    await renderLoaded()

    expect(screen.getByRole('alert')).toHaveTextContent('Custom issue explanation')
    expect(screen.queryByText('This connection has no API key.')).not.toBeInTheDocument()
  })

  it('does not ask for a key on a private connection without one', async () => {
    endpointsState = [
      endpoint({
        endpoint_id: 'local',
        display_name: 'Local Whisper',
        base_url: 'http://host.docker.internal:8000/v1',
        model_ids: ['whisper-large-v3'],
        api_key_configured: false,
      }),
    ]
    api.getTranscriptionSettings.mockResolvedValue(settingsResponse({ endpoint_id: 'local' }))

    await renderLoaded()

    expect(screen.queryByText('This connection has no API key.')).not.toBeInTheDocument()
  })

  it('points at Endpoint settings when no connection can transcribe, in one message', async () => {
    endpointsState = [
      endpoint({
        endpoint_id: 'openrouter',
        display_name: 'OpenRouter',
        base_url: 'https://openrouter.ai/api/v1',
        model_ids: [],
        api_key_configured: false,
      }),
    ]
    api.getTranscriptionSettings.mockResolvedValue({
      settings: null,
      issue: { code: 'not_configured', message: 'No connection is configured for transcription.' },
    })

    await renderLoaded()

    expect(screen.getByText('Add an API key to a connection to start transcribing.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open connection settings' })).toHaveAttribute(
      'href',
      '/setting?section=models#endpoints',
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('This connection has no API key.')).not.toBeInTheDocument()
  })

  it('shows a loading state, retries a failed load, and recovers', async () => {
    const initial = Promise.withResolvers<TranscriptionSettingsResponse>()
    api.getTranscriptionSettings.mockReturnValueOnce(initial.promise)
    renderPage()
    expect(screen.getByText('Loading...')).toBeInTheDocument()
    await act(async () => {
      initial.reject(new Error('offline'))
    })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Failed to load transcription settings.')
    api.getTranscriptionSettings.mockResolvedValueOnce(settingsResponse())
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('combobox', { name: 'Connection' })).toHaveValue('openai')
  })

  it('shows the latest settings and offers to reapply when a tab switch reloads a field I edited', async () => {
    const latest = settingsResponse({ language: 'zh', updated_at: '2026-12-30T11:00:00Z' })
    const saved = settingsResponse({ language: 'en', updated_at: '2026-12-30T12:00:00Z' })
    api.getTranscriptionSettings
      .mockResolvedValueOnce(settingsResponse())
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce(saved)
    api.saveTranscriptionSettings.mockResolvedValueOnce(saved)
    api.testTranscription.mockResolvedValue(testResponse())
    const user = userEvent.setup()
    const view = render(pageTree(true))
    await screen.findByRole('combobox', { name: 'Connection' })
    await user.click(screen.getByText('Advanced'))
    await user.type(screen.getByLabelText('Language'), 'en')

    view.rerender(pageTree(false))
    view.rerender(pageTree(true))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      'These settings were changed in another tab. The latest version is shown.',
    )
    expect(screen.getByLabelText('Language')).toHaveValue('zh')
    expect(api.saveTranscriptionSettings).not.toHaveBeenCalled()

    await user.click(within(alert).getByRole('button', { name: 'Reapply my changes' }))

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Language')).toHaveValue('en')

    const save = screen.getByRole('button', { name: 'Save and test' })
    await waitFor(() => expect(save).toBeEnabled())
    await user.click(save)

    await waitFor(() =>
      expect(api.saveTranscriptionSettings).toHaveBeenCalledWith({
        endpoint_id: 'openai',
        model: 'whisper-1',
        language: 'en',
        chunk_seconds: null,
        parallel: null,
        base_updated_at: '2026-12-30T11:00:00Z',
      }),
    )
  })

  it('merges a reload with unsaved edits and keeps untouched fields from the new response', async () => {
    const collapse: SectionCollapse = {
      collapsible: true,
      collapsed: false,
      setCollapsed: () => {},
      revealKey: null,
      onReveal: () => {},
    }
    const user = userEvent.setup()
    const view = render(pageTree(true, collapse))
    const model = (await screen.findByLabelText('Model')) as HTMLInputElement
    await user.clear(model)
    await user.type(model, 'whisper-custom')

    api.getTranscriptionSettings.mockResolvedValue(
      settingsResponse({
        language: 'en',
        chunk_seconds: 120,
        parallel: 2,
      }),
    )
    view.rerender(pageTree(false, collapse))
    view.rerender(pageTree(true, collapse))

    await waitFor(() => expect(api.getTranscriptionSettings).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByLabelText('Language')).toHaveValue('en'))
    expect(screen.getByLabelText('Model')).toHaveValue('whisper-custom')
    expect(screen.getByLabelText('Chunk length (seconds)')).toHaveValue(120)
    expect(screen.getByLabelText('Parallel chunks')).toHaveValue(2)
    expect(
      screen.queryByText('These settings were changed in another tab. The latest version is shown.'),
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save and test' })).toBeInTheDocument()

    view.rerender(pageTree(true, { ...collapse, collapsed: true }))
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
  })

  it('keeps the form mounted while a reload is in flight after a tab switch', async () => {
    const collapse: SectionCollapse = {
      collapsible: true,
      collapsed: false,
      setCollapsed: () => {},
      revealKey: null,
      onReveal: () => {},
    }
    const reload = Promise.withResolvers<TranscriptionSettingsResponse>()
    const view = render(pageTree(true, collapse))
    await screen.findByRole('combobox', { name: 'Connection' })

    api.getTranscriptionSettings.mockReturnValueOnce(reload.promise)
    view.rerender(pageTree(false, collapse))
    view.rerender(pageTree(true, collapse))
    await waitFor(() => expect(api.getTranscriptionSettings).toHaveBeenCalledTimes(2))

    expect(screen.queryByText('Loading...')).not.toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Connection' })).toBeInTheDocument()

    await act(async () => {
      reload.resolve(settingsResponse({ model: 'server-model' }))
    })
    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue('server-model'))
  })

  it('refreshes after a successful test, clears the old issue and keeps the draft', async () => {
    api.getTranscriptionSettings
      .mockResolvedValueOnce({
        settings: settings(),
        issue: { code: 'not_configured', message: 'Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.' },
      })
      .mockResolvedValueOnce(settingsResponse({ parallel: 2 }))
    const test = Promise.withResolvers<TranscriptionTestResponse>()
    api.testTranscription.mockReturnValue(test.promise)
    const user = userEvent.setup()
    await renderLoaded()
    expect(
      screen.getByRole('alert'),
    ).toHaveTextContent('Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.')

    await user.click(screen.getByRole('button', { name: 'Test' }))
    await waitFor(() => expect(api.testTranscription).toHaveBeenCalledTimes(1))
    await user.click(screen.getByText('Advanced'))
    await user.type(screen.getByLabelText('Chunk length (seconds)'), '30')
    await act(async () => {
      test.resolve(testResponse())
    })

    expect(await screen.findByRole('status')).toHaveTextContent('Heard: “hello class” · 820 ms')
    await waitFor(() => expect(api.getTranscriptionSettings).toHaveBeenCalledTimes(2))
    expect(
      screen.queryByText('Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.'),
    ).not.toBeInTheDocument()
    expect(screen.getByLabelText('Chunk length (seconds)')).toHaveValue(30)
    expect(screen.getByLabelText('Parallel chunks')).toHaveValue(2)
    expect(
      screen.queryByText('These settings were changed in another tab. The latest version is shown.'),
    ).not.toBeInTheDocument()
    expect(api.saveTranscriptionSettings).not.toHaveBeenCalled()
  })

  it('is absent on the hosted edition', async () => {
    local = false
    renderPage()

    expect(screen.queryByRole('heading', { name: 'Transcription' })).not.toBeInTheDocument()
    expect(api.getTranscriptionSettings).not.toHaveBeenCalled()
  })
})
