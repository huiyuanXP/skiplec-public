import { createLocaleI18n, modelErrorCases } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiService, type ModelDefaultEntry } from '../services/api'
import { UserModelSelector, __resetAvailableModelsCache } from './UserModelSelector'
import { ModalFrame } from './ui/ModalFrame'

let selectedModels = ['model-a']
const modelNames: Record<string, string> = {
  'model-a': 'Model A',
  'model-b': 'Model B',
  'slide-model': 'light Gemini',
  'lecture-model': 'Legacy',
}
let extraChatModels: { id: string; name: string; endpoint_id: string }[] = []
let configStatus = 'ready'
const modelDefaultsState = vi.hoisted(() => ({
  current: null as {
    defaults: Record<string, ModelDefaultEntry> | null
    loading: boolean
    error: string | null
    savingPurpose: null
    refreshDefaults: () => Promise<void>
    saveDefault: (purpose: string, providerId: string, model: string) => Promise<boolean>
  } | null,
}))

const savedDefault: ModelDefaultEntry = {
  profile_id: 'p-other',
  profile_name: 'Other',
  endpoint_id: 'lab',
  model: 'other-model',
  source: 'saved',
  invalidated: null,
}

function setDefaults(defaults: Record<string, ModelDefaultEntry> | null, error: string | null = null) {
  modelDefaultsState.current = {
    defaults,
    loading: defaults === null && !error,
    error,
    savingPurpose: null,
    refreshDefaults: vi.fn(),
    saveDefault: vi.fn(),
  }
}

let modelsErrorState: string | null = null
let refreshEndpointsMock = vi.fn()
const profilesHost = vi.hoisted(() => ({ providers: [] as { provider_id: string; label: string }[] }))
let configuredEndpointHasKey = false
let configuredEndpointModels: string[] = []
let localAuthMode = true
const mockNavigate = vi.hoisted(() => vi.fn())

vi.mock('../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() { return localAuthMode },
}))

vi.mock('../contexts/ProfilesContext', () => ({
  useOptionalProfiles: () => ({ providers: profilesHost.providers, profiles: [] }),
}))

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mockNavigate,
}))

let availableByPurpose = {
  note_generation: [{ id: 'model-b', name: 'Model B' }],
  parsing: [{ id: 'model-a', name: 'Model A' }],
}

const i18n = createLocaleI18n('en', initReactI18next)
beforeEach(async () => { await i18n.changeLanguage('en') })

vi.mock('../contexts/EndpointConfigContext', () => ({
  useEndpointConfig: () => ({
    configStatus,
    activeEndpoint: {
      endpoint_id: 'configured-provider',
      display_name: 'Configured Endpoint',
    },
    availableModels: [
      { id: 'model-a', name: 'Model A' },
      { id: 'model-b', name: 'Model B' },
      { id: 'slide-model', name: 'light Gemini' },
      { id: 'lecture-model', name: 'Legacy' },
    ],
    config: { selectedModels },
    endpoints: [
      {
        endpoint_id: 'configured-provider',
        display_name: 'Configured Endpoint',
        api_key_configured: configuredEndpointHasKey,
        model_ids: configuredEndpointModels,
      },
      { endpoint_id: 'lab', display_name: 'Example Lab', api_key_configured: false, model_ids: [] },
      {
        endpoint_id: 'off',
        display_name: 'Off',
        enabled: false,
        api_key_configured: true,
        model_ids: ['model-a'],
      },
    ],
    chatModels: [
      ...selectedModels.map((id) => ({ id, name: modelNames[id] ?? id, endpoint_id: 'configured-provider' })),
      ...extraChatModels,
    ],
    isLoading: false,
    modelsError: modelsErrorState,
    refreshEndpoints: refreshEndpointsMock,
  }),
}))

vi.mock('../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => modelDefaultsState.current,
  useModelDefaults: () => modelDefaultsState.current,
}))

vi.mock('../services/api', () => ({
  apiService: {
    getAvailableModels: vi.fn(() => Promise.resolve(availableByPurpose)),
  },
}))

describe('UserModelSelector', () => {
  beforeEach(() => {
    __resetAvailableModelsCache()
    configStatus = 'ready'
    modelsErrorState = null
    refreshEndpointsMock = vi.fn()
    configuredEndpointHasKey = false
    configuredEndpointModels = []
    localAuthMode = true
    mockNavigate.mockReset()
    modelDefaultsState.current = null
    profilesHost.providers = []
    selectedModels = ['model-a']
    extraChatModels = []
    availableByPurpose = {
      note_generation: [{ id: 'model-b', name: 'Model B' }],
      parsing: [{ id: 'model-a', name: 'Model A' }],
    }
  })

  it.each(['trigger', 'option'])('dismisses only the list on Escape from the %s', async (target) => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onSelect = vi.fn()
    render(
      <ModalFrame title="New note" onClose={onClose}>
        <UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={onSelect} />
      </ModalFrame>,
    )
    const trigger = screen.getByRole('button', { name: 'chat model' })
    await user.click(trigger)
    const option = screen.getByRole('button', { name: 'Model A' })
    if (target === 'option') option.focus()
    await user.keyboard('{Escape}')
    expect(option).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    expect(onClose).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('keeps the surrounding dialog tab order by default', async () => {
    const user = userEvent.setup()
    render(
      <div role="dialog" aria-label="Settings">
        <UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={vi.fn()} />
        <button>Next field</button>
      </div>,
    )
    await user.click(screen.getByRole('button', { name: 'chat model' }))
    await user.tab()
    expect(screen.getByRole('button', { name: 'Next field' })).toHaveFocus()
  })

  it('renders the composer variant as a compact trigger and selects a model', async () => {
    selectedModels = ['model-a', 'model-b']
    const onModelSelect = vi.fn()
    const user = userEvent.setup()
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="model-a"
        onModelSelect={onModelSelect}
        variant="composer"
      />,
    )

    const trigger = screen.getByRole('button', { name: /Model A/ })
    expect(trigger).toHaveClass('h-7')
    expect(trigger).toHaveClass('text-xs')
    expect(trigger).toHaveClass('[@media(pointer:coarse)]:h-10')
    await act(() => user.click(trigger))
    const option = screen.getByRole('button', { name: 'Model B' })
    expect(option.closest('div.fixed')?.parentElement).toBe(document.body)
    await act(() => user.click(option))

    expect(onModelSelect).toHaveBeenCalledWith('model-b', 'configured-provider')
  })

  it('keeps the configuration error and retry visible in the composer', async () => {
    configStatus = 'failed'
    modelsErrorState = 'network down'
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="model-a"
        onModelSelect={vi.fn()}
        variant="composer"
      />,
    )
    expect(screen.getByRole('alert')).toHaveTextContent('network down')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refreshEndpointsMock).toHaveBeenCalledOnce()
  })

  it('shows only globally selected active-endpoint models', async () => {
    const onModelSelect = vi.fn()
    const user = userEvent.setup()
    render(<UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={onModelSelect} />)

    expect(screen.getByText('Configured Endpoint')).toBeInTheDocument()
    await act(() => user.click(screen.getByRole('button')))
    expect(screen.getByRole('button', { name: 'Model A' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Model B' })).not.toBeInTheDocument()
    await act(() => user.click(screen.getByRole('button', { name: 'Model A' })))

    expect(onModelSelect).toHaveBeenCalledWith('model-a', 'configured-provider')
  })

  it('exposes its trigger id and disables the picker when locked', () => {
    render(
      <UserModelSelector
        id="locked-model"
        disabled
        purpose="chat"
        selectedModel="model-a"
        onModelSelect={vi.fn()}
      />,
    )

    const trigger = screen.getByRole('button', { name: 'chat model' })
    expect(trigger).toHaveAttribute('id', 'locked-model')
    expect(trigger).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Model A' })).toBeNull()
  })

  it('switches Chat to another model selected in Settings', async () => {
    selectedModels = ['model-a', 'model-b']
    const onModelSelect = vi.fn()
    const user = userEvent.setup()
    render(<UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={onModelSelect} />)

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))
    await act(() => user.click(screen.getByRole('button', { name: 'Model B' })))

    expect(onModelSelect).toHaveBeenCalledWith('model-b', 'configured-provider')
  })

  it.each([
    ['chat', 'gone', 'Endpoint removed'],
    ['vibe_study', 'off', 'Endpoint disabled'],
    ['translation', 'gone', 'Endpoint removed'],
    ['cheatsheet', 'off', 'Endpoint disabled'],
  ] as const)('keeps the unavailable %s endpoint until a manual choice', async (purpose, provider, reason) => {
    selectedModels = ['model-b']
    const onModelSelect = vi.fn()
    const onModelSelectAuto = vi.fn()
    render(
      <UserModelSelector purpose={purpose} selectedModel="old" selectedProvider={provider}
        onModelSelect={onModelSelect} onModelSelectAuto={onModelSelectAuto} />
    )
    expect(screen.getByRole('button')).toHaveTextContent(reason)
    await userEvent.click(screen.getByRole('button'))
    await userEvent.click(await screen.findByRole('button', { name: 'Model B' }))
    expect(onModelSelectAuto).not.toHaveBeenCalled()
    expect(onModelSelect).toHaveBeenCalledWith('model-b', 'configured-provider')
  })

  it('shows configuration errors and retries even when a saved model is present', async () => {
    configStatus = 'failed'
    modelsErrorState = 'network down'
    render(<UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={vi.fn()} />)
    expect(screen.getByRole('alert')).toHaveTextContent('network down')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refreshEndpointsMock).toHaveBeenCalledOnce()
  })

  it('falls back when the current Chat model is no longer selected in Settings', async () => {
    selectedModels = ['model-a', 'model-b']
    const onModelSelect = vi.fn()
    const { rerender } = render(
      <UserModelSelector purpose="chat" selectedModel="model-b" onModelSelect={onModelSelect} />,
    )

    selectedModels = ['model-a']
    rerender(<UserModelSelector purpose="chat" selectedModel="model-b" onModelSelect={onModelSelect} />)

    await waitFor(() => expect(onModelSelect).toHaveBeenCalledWith('model-a', 'configured-provider'))
  })

  it.each(['loading', 'failed'])('waits for real endpoint data while configuration is %s', (status) => {
    configStatus = status
    const onModelSelect = vi.fn()
    const picker = <UserModelSelector purpose="chat" selectedModel="" onModelSelect={onModelSelect} />
    const { rerender } = render(picker)
    expect(onModelSelect).not.toHaveBeenCalled()
    configStatus = 'ready'
    rerender(<UserModelSelector purpose="chat" selectedModel="" onModelSelect={onModelSelect} />)
    expect(onModelSelect).toHaveBeenCalledWith('model-a', 'configured-provider')
  })

  it('waits through pending and failed defaults and corrects to the server pair on recovery', () => {
    const onModelSelect = vi.fn()
    const onModelSelectAuto = vi.fn()
    const props = { selectedModel: '', onModelSelect, onModelSelectAuto }
    setDefaults(null)
    const { rerender } = render(<UserModelSelector purpose="chat" {...props} />)
    expect(screen.getByRole('button')).toHaveTextContent('Loading...')
    setDefaults(null, 'defaults unavailable')
    rerender(<UserModelSelector purpose="chat" {...props} />)
    expect(screen.getByRole('button')).toHaveTextContent('Select Model')
    expect(onModelSelectAuto).not.toHaveBeenCalled()
    setDefaults({ chat: savedDefault })
    rerender(<UserModelSelector purpose="chat" {...props} />)
    expect(onModelSelectAuto).toHaveBeenCalledOnce()
    expect(onModelSelectAuto).toHaveBeenCalledWith('other-model', 'lab')
    expect(onModelSelect).not.toHaveBeenCalled()
  })

  it('keeps and labels a default missing from both lists', async () => {
    selectedModels = ['model-b']
    setDefaults({ note_generation: savedDefault })
    const onModelSelect = vi.fn()
    const user = userEvent.setup()
    render(
      <UserModelSelector
        purpose="note_generation"
        selectedModel="other-model"
        selectedProvider="lab"
        onModelSelect={onModelSelect}
      />,
    )
    const trigger = screen.getByRole('button')
    await user.click(trigger)
    expect(await screen.findByRole('button', { name: 'Model B' })).toBeVisible()
    expect(trigger).toHaveTextContent('other-model')
    expect(trigger).toHaveTextContent('Example Lab')
    expect(onModelSelect).not.toHaveBeenCalled()
  })

  it('offers a default present only in chat models alongside purpose models', async () => {
    selectedModels = ['model-b']
    extraChatModels = [{ id: 'other-model', name: 'Other Model', endpoint_id: 'lab' }]
    setDefaults({ note_generation: savedDefault })
    const onModelSelect = vi.fn()
    const user = userEvent.setup()
    render(<UserModelSelector purpose="note_generation" selectedModel="model-b" onModelSelect={onModelSelect} />)
    await user.click(screen.getByRole('button'))
    expect(await screen.findByRole('button', { name: 'Model B' })).toBeVisible()
    expect(onModelSelect).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: /Other Model/ }))
    expect(onModelSelect).toHaveBeenCalledWith('other-model', 'lab')
  })

  it('uses the first model when the server has no default for this purpose', () => {
    setDefaults({ chat: { ...savedDefault, model: '' } })
    const onModelSelect = vi.fn()
    render(<UserModelSelector purpose="chat" selectedModel="gone" onModelSelect={onModelSelect} />)
    expect(onModelSelect).toHaveBeenCalledWith('model-a', 'configured-provider')
  })

  it('corrects a parsing model while defaults for other purposes are pending', async () => {
    setDefaults(null)
    selectedModels = ['slide-model']
    availableByPurpose = {
      ...availableByPurpose,
      slide_parsing: [{ id: 'slide-model', name: 'light Gemini' }],
    } as typeof availableByPurpose
    const onModelSelect = vi.fn()
    render(<UserModelSelector purpose="slide_parsing" selectedModel="" onModelSelect={onModelSelect} />)
    await waitFor(() => expect(onModelSelect).toHaveBeenCalledWith('slide-model', 'configured-provider'))
  })

  it.each(['keepSelection', 'measureOnly'])('skips default correction with %s', (flag) => {
    setDefaults({ chat: savedDefault })
    const onModelSelect = vi.fn()
    render(<UserModelSelector purpose="chat" selectedModel="gone" onModelSelect={onModelSelect} {...{ [flag]: true }} />)
    expect(onModelSelect).not.toHaveBeenCalled()
  })

  it('explains that no model is set up and links to settings when no endpoint has a model', async () => {
    selectedModels = []
    const user = userEvent.setup()
    render(<UserModelSelector purpose="chat" selectedModel="" onModelSelect={vi.fn()} />)

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))

    expect(
      screen.getByText('No model is set up yet. Add an API key and choose models in Settings → Models.'),
    ).toBeInTheDocument()
    expect(screen.queryByText('No models available')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Model A' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Model B' })).not.toBeInTheDocument()
    await act(() => user.click(screen.getByRole('button', { name: 'Open model settings' })))
    expect(mockNavigate).toHaveBeenCalledWith('/setting?section=models')
  })

  it('keeps No models available when a purpose default uses an external Agent', async () => {
    selectedModels = []
    setDefaults({
      chat: {
        profile_id: 'p-codex',
        profile_name: 'Codex Fast',
        endpoint_id: 'agent:codex',
        model: 'gpt-5-codex',
        source: 'saved',
        invalidated: null,
      },
    })
    const user = userEvent.setup()
    render(<UserModelSelector purpose="chat" selectedModel="" onModelSelect={vi.fn()} />)

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))

    expect(screen.getByText('No models available')).toBeInTheDocument()
    expect(
      screen.queryByText('No model is set up yet. Add an API key and choose models in Settings → Models.'),
    ).not.toBeInTheDocument()
  })

  it('keeps No models available with a settings link when an endpoint has models but this list is empty', async () => {
    selectedModels = []
    configuredEndpointHasKey = true
    configuredEndpointModels = ['model-a']
    const user = userEvent.setup()
    render(<UserModelSelector purpose="chat" selectedModel="" onModelSelect={vi.fn()} />)

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))

    expect(screen.getByText('No models available')).toBeInTheDocument()
    expect(
      screen.queryByText('No model is set up yet. Add an API key and choose models in Settings → Models.'),
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open model settings' })).toBeInTheDocument()
  })

  it('keeps No models available without a settings link in the hosted edition', async () => {
    localAuthMode = false
    selectedModels = []
    const user = userEvent.setup()
    render(<UserModelSelector purpose="chat" selectedModel="" onModelSelect={vi.fn()} />)

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))

    expect(screen.getByText('No models available')).toBeInTheDocument()
    expect(
      screen.queryByText('No model is set up yet. Add an API key and choose models in Settings → Models.'),
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open model settings' })).not.toBeInTheDocument()
  })

  it('shows the aliases returned for slide and lecture parsing selectors', async () => {
    selectedModels = ['slide-model', 'lecture-model']
    availableByPurpose = {
      note_generation: [],
      parsing: [],
      slide_parsing: [{ id: 'slide-model', name: 'light Gemini' }],
      lecture_parsing: [{ id: 'lecture-model', name: 'Legacy' }],
    } as typeof availableByPurpose
    const user = userEvent.setup()

    const { unmount } = render(
      <UserModelSelector purpose="slide_parsing" selectedModel="slide-model" onModelSelect={vi.fn()} />,
    )
    await act(() => user.click(screen.getByRole('button', { name: 'Slide parsing model' })))
    expect(screen.getByRole('button', { name: 'light Gemini' })).toBeInTheDocument()
    unmount()

    render(<UserModelSelector purpose="lecture_parsing" selectedModel="lecture-model" onModelSelect={vi.fn()} />)
    await act(() => user.click(screen.getByRole('button', { name: 'Recording parsing model' })))
    expect(screen.getByRole('button', { name: 'Legacy' })).toBeInTheDocument()
  })

  it('lists the parsing model of an endpoint enabled after an empty catalog', async () => {
    selectedModels = []
    availableByPurpose = { note_generation: [], parsing: [], slide_parsing: [] } as typeof availableByPurpose
    const onSelect = vi.fn()
    const picker = () => <UserModelSelector purpose="slide_parsing" selectedModel="" onModelSelect={onSelect} />
    const { rerender } = render(picker())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Slide parsing model' })).toBeEnabled())

    extraChatModels = [{ id: 'slide-model', name: 'light Gemini', endpoint_id: 'lab' }]
    availableByPurpose = {
      ...availableByPurpose,
      slide_parsing: [{ id: 'slide-model', name: 'light Gemini' }],
    } as typeof availableByPurpose
    rerender(picker())
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith('slide-model', 'lab'))
  })

  it('filters and corrects the selected model for the requested purpose', async () => {
    selectedModels = ['model-a', 'model-b']
    const onModelSelect = vi.fn()
    const user = userEvent.setup()

    render(
      <UserModelSelector
        purpose="note_generation"
        selectedModel="model-a"
        onModelSelect={onModelSelect}
      />,
    )

    await waitFor(() => {
      expect(onModelSelect).toHaveBeenLastCalledWith('model-b', 'configured-provider')
    })
    await act(() => user.click(screen.getByRole('button', { name: 'Note generation model' })))
    expect(screen.getByRole('button', { name: 'Model B' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Model A' })).not.toBeInTheDocument()
  })

  it('shows the unavailable conversation model instead of selecting a catalog model', async () => {
    const onModelSelect = vi.fn()
    render(<UserModelSelector purpose="chat" selectedModel="retired" onModelSelect={onModelSelect} keepSelection />)
    const trigger = screen.getByRole('button', { name: 'chat model' })
    expect(trigger).toHaveTextContent('Model unavailable')
    expect(trigger).toHaveTextContent('retired')
    expect(onModelSelect).not.toHaveBeenCalled()
    await userEvent.click(trigger)
    await userEvent.click(screen.getByRole('button', { name: 'Model A' }))
    expect(onModelSelect).toHaveBeenCalledWith('model-a', 'configured-provider')
  })

  it('keeps a restored model and endpoint when keepSelection is set and shows the stored model id', async () => {
    selectedModels = ['model-a', 'model-b']
    availableByPurpose = {
      note_generation: [{ id: 'model-a', name: 'Model A' }],
      parsing: [],
    } as typeof availableByPurpose
    const onModelSelect = vi.fn()
    render(
      <UserModelSelector
        purpose="note_generation"
        selectedModel="missing-model"
        selectedProvider="lab"
        onModelSelect={onModelSelect}
        keepSelection
      />,
    )

    const trigger = screen.getByRole('button', { name: 'Note generation model' })
    await waitFor(() => expect(trigger).toHaveTextContent('missing-model'))
    expect(trigger).toHaveTextContent('Example Lab')
    expect(onModelSelect).not.toHaveBeenCalled()
  })

  it('shows a long model name in full without truncating it', async () => {
    const longName = 'mimo-v2.5-pro-long-context-preview'
    extraChatModels = [{ id: longName, name: longName, endpoint_id: 'lab' }]
    modelDefaultsState.current = {
      defaults: {
        chat: {
          profile_id: 'p-long',
          profile_name: 'Long Name',
          endpoint_id: 'lab',
          model: longName,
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
    const user = userEvent.setup()
    render(<UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={vi.fn()} />)

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))

    const name = screen.getByText(longName)
    const option = name.closest('button')
    expect(name).not.toHaveClass('truncate')
    expect(name).toHaveClass('break-words')
    expect(screen.getByText('Default')).toBeInTheDocument()
    const panel = option?.closest('div.fixed')
    expect(panel).not.toBeNull()
    expect(panel).not.toHaveClass('w-full')
    expect(panel).toHaveClass('max-h-[min(32rem,calc(100vh_-_1rem))]')
    expect(panel).toHaveClass('max-w-[min(28rem,calc(100vw_-_1rem))]')
  })

  it('selects an option from the portaled panel and closes the dropdown', async () => {
    selectedModels = ['model-a', 'model-b']
    const onModelSelect = vi.fn()
    const user = userEvent.setup()
    render(<UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={onModelSelect} />)

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))
    const option = screen.getByRole('button', { name: 'Model B' })
    expect(option.closest('div.fixed')?.parentElement).toBe(document.body)
    await act(() => user.click(option))

    expect(onModelSelect).toHaveBeenCalledWith('model-b', 'configured-provider')
    expect(screen.queryByRole('button', { name: 'Model B' })).not.toBeInTheDocument()
  })

  it('keeps the panel open when clicking a non-option area inside it', async () => {
    selectedModels = ['model-a', 'model-b']
    const user = userEvent.setup()
    render(<UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={vi.fn()} />)

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))
    const option = screen.getByRole('button', { name: 'Model B' })
    const list = option.closest('ul')
    expect(list).not.toBeNull()
    await act(() => user.click(list as HTMLElement))

    expect(screen.getByRole('button', { name: 'Model B' })).toBeInTheDocument()
  })

  it('closes the panel when clicking the backdrop', async () => {
    selectedModels = ['model-a', 'model-b']
    const user = userEvent.setup()
    const { container } = render(
      <UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={vi.fn()} />,
    )

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))
    expect(screen.getByRole('button', { name: 'Model B' })).toBeInTheDocument()
    const backdrop = container.querySelector('[role="presentation"]')
    expect(backdrop).not.toBeNull()
    await act(() => user.click(backdrop as HTMLElement))

    expect(screen.queryByRole('button', { name: 'Model B' })).not.toBeInTheDocument()
  })

  it('lists models from every enabled endpoint in chat and reports the chosen model endpoint', async () => {
    extraChatModels = [{ id: 'qwen3.8:27b', name: 'qwen3.8:27b', endpoint_id: 'lab' }]
    const onModelSelect = vi.fn()
    const user = userEvent.setup()
    render(<UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={onModelSelect} />)

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))
    await act(() => user.click(screen.getByRole('button', { name: /qwen3\.8:27b/ })))

    expect(onModelSelect).toHaveBeenCalledWith('qwen3.8:27b', 'lab')
  })

  it('shows the removed default and asks for a replacement', async () => {
    const user = userEvent.setup()
    modelDefaultsState.current = {
      defaults: {
        chat: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'model-a',
          model: 'model-a',
          source: 'fallback',
          invalidated: {
            profile_id: 'old-profile',
            profile_name: 'Old Profile',
            endpoint_id: 'old-provider',
            model: 'gone-model',
            reason: 'endpoint_missing',
          },
        },
      },
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    render(<UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={vi.fn()} />)

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))

    expect(screen.getByTestId('model-default-invalidated')).toHaveTextContent(
      'Saved default Old Profile / gone-model is unavailable (Endpoint removed). Choose another model.',
    )
  })

  it.each([
    ['provider_unsupported', 'This Provider does not support this purpose'],
    ['provider_unavailable', 'Provider unavailable'],
  ])('explains when a saved default uses a %s provider', async (reason, message) => {
    const user = userEvent.setup()
    modelDefaultsState.current = {
      defaults: {
        chat: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'model-a',
          model: 'model-a',
          source: 'fallback',
          invalidated: {
            profile_id: 'old-profile',
            profile_name: 'Old Profile',
            endpoint_id: reason === 'provider_unsupported' ? '' : 'claude',
            model: 'claude-opus-5-6',
            reason,
          },
        },
      },
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    render(<UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={vi.fn()} />)

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))

    expect(screen.getByTestId('model-default-invalidated')).toHaveTextContent(
      `Saved default Old Profile / claude-opus-5-6 is unavailable (${message}). Using the automatic default.`,
    )
  })

  it('keeps a picker switch local until Set as default is chosen', async () => {
    selectedModels = ['model-a', 'model-b']
    const onModelSelect = vi.fn()
    const saveDefault = vi.fn().mockResolvedValue(true)
    modelDefaultsState.current = {
      defaults: {
        chat: {
          profile_id: 'p-a',
          profile_name: 'Profile A',
          endpoint_id: 'configured-provider',
          model: 'model-a',
          source: 'saved',
          invalidated: null,
        },
      },
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault,
    }
    const user = userEvent.setup()
    render(
      <UserModelSelector purpose="chat" selectedModel="model-b" selectedProvider="configured-provider" onModelSelect={onModelSelect} />,
    )

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))
    expect(screen.getByRole('button', { name: /Set as default/ })).toHaveAttribute('data-tooltip-hint', 'Save as the default model for Chat')
    await act(() => user.click(screen.getByRole('button', { name: /Set as default/ })))

    expect(saveDefault).toHaveBeenCalledWith('chat', 'configured-provider', 'model-b')
    expect(onModelSelect).not.toHaveBeenCalled()
  })

  it('offers Set as default after a temporary picker switch', async () => {
    selectedModels = ['model-a', 'model-b']
    const onModelSelect = vi.fn()
    const saveDefault = vi.fn().mockResolvedValue(true)
    modelDefaultsState.current = {
      defaults: {
        chat: {
          profile_id: 'p-a',
          profile_name: 'Profile A',
          endpoint_id: 'configured-provider',
          model: 'model-a',
          source: 'saved',
          invalidated: null,
        },
      },
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault,
    }
    const user = userEvent.setup()
    render(<UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={onModelSelect} />)

    await act(() => user.click(screen.getByRole('button', { name: 'chat model' })))
    expect(screen.queryByRole('button', { name: /Set as default/ })).not.toBeInTheDocument()
    await act(() => user.click(screen.getByRole('button', { name: 'Model B' })))

    expect(onModelSelect).toHaveBeenCalledWith('model-b', 'configured-provider')
    expect(saveDefault).not.toHaveBeenCalled()
  })

  it('shows only the model in the header and names the endpoint in the tooltip and accessible label', async () => {
    const onModelSelect = vi.fn()
    const user = userEvent.setup()
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="model-a"
        onModelSelect={onModelSelect}
        variant="header"
      />,
    )

    const trigger = screen.getByRole('button', { name: 'Model A · Configured Endpoint' })
    expect(trigger).toHaveTextContent(/^Model A$/)
    expect(trigger).toHaveAttribute('data-tooltip-hint', 'Configured Endpoint')
    await act(() => user.click(trigger))
    await act(() => user.click(screen.getByRole('button', { name: 'Model A' })))
    expect(onModelSelect).toHaveBeenCalledWith('model-a', 'configured-provider')
  })

  it('renders the icon variant with the full model name and provider in its tooltip', async () => {
    const user = userEvent.setup()
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="model-a"
        onModelSelect={vi.fn()}
        variant="icon"
      />,
    )

    const trigger = screen.getByRole('button', { name: 'Model A · Configured Endpoint' })
    expect(trigger).toHaveAttribute('data-tooltip')
    await act(() => user.click(trigger))
    expect(screen.getByRole('button', { name: 'Model A' })).toBeInTheDocument()
  })

  it('renders only a non-interactive shell for width measurement', () => {
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="model-a"
        onModelSelect={vi.fn()}
        variant="header"
        measureOnly
      />,
    )

    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.getByText('Model A')).toBeInTheDocument()
    expect(screen.queryByText('Configured Endpoint')).not.toBeInTheDocument()
  })

  it.each(modelErrorCases)('explains model errors in both the trigger and the menu: %s', async (message, expected) => {
    await i18n.changeLanguage('zh')
    modelsErrorState = message
    selectedModels = []
    const user = userEvent.setup()
    render(<UserModelSelector purpose="chat" selectedModel="" onModelSelect={vi.fn()} />)
    await user.click(screen.getByText(expected))
    expect(screen.getAllByText(expected)).toHaveLength(2)
  })

  it('explains a failed purpose-specific model request', async () => {
    await i18n.changeLanguage('zh')
    vi.mocked(apiService.getAvailableModels).mockRejectedValueOnce(new Error('Failed to fetch'))
    render(<UserModelSelector purpose="note_generation" selectedModel="" onModelSelect={vi.fn()} />)
    expect(await screen.findByText(/网络请求失败。请检查网络连接后重试。/)).toBeVisible()
  })

  it('offers a retry that reloads the model state after a load failure', async () => {
    modelsErrorState = 'Failed to load endpoint configuration.'
    refreshEndpointsMock.mockResolvedValue(undefined)
    selectedModels = []
    const user = userEvent.setup()
    render(<UserModelSelector purpose="chat" selectedModel="model-a" onModelSelect={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'chat model' }))
    expect(screen.getAllByText('Failed to load endpoint configuration. Try again in a moment.').length).toBeGreaterThan(0)

    const retry = screen.getByRole('button', { name: 'Retry' })
    expect(retry).toBeInTheDocument()
    await user.click(retry)
    expect(refreshEndpointsMock).toHaveBeenCalledTimes(1)
  })

  it('shows an available external Agent default with its saved model and Provider name', async () => {
    profilesHost.providers = [{ provider_id: 'codex', label: 'Codex CLI' }]
    const onModelSelectAuto = vi.fn()
    modelDefaultsState.current = {
      defaults: {
        chat: {
          profile_id: 'p-codex',
          profile_name: 'Codex Fast',
          endpoint_id: 'agent:codex',
          model: 'gpt-5-codex',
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
    const user = userEvent.setup()
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="gpt-5-codex"
        selectedProvider="agent:codex"
        onModelSelect={vi.fn()}
        onModelSelectAuto={onModelSelectAuto}
      />,
    )

    const trigger = screen.getByRole('button', { name: 'chat model' })
    expect(trigger).toHaveTextContent('gpt-5-codex')
    expect(trigger).toHaveTextContent('Codex CLI')
    expect(trigger).not.toHaveTextContent('Endpoint removed')
    await act(() => user.click(trigger))
    expect(screen.queryByTestId('model-default-invalidated')).not.toBeInTheDocument()
    expect(onModelSelectAuto).not.toHaveBeenCalled()
  })

  it('keeps an offline external Agent default selected and asks for another model', async () => {
    profilesHost.providers = [{ provider_id: 'codex', label: 'Codex CLI' }]
    const onModelSelectAuto = vi.fn()
    modelDefaultsState.current = {
      defaults: {
        chat: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'configured-provider',
          model: 'model-a',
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
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    const user = userEvent.setup()
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="gpt-5-codex"
        selectedProvider="agent:codex"
        onModelSelect={vi.fn()}
        onModelSelectAuto={onModelSelectAuto}
      />,
    )

    const trigger = screen.getByRole('button', { name: 'chat model' })
    expect(trigger).toHaveTextContent('gpt-5-codex')
    expect(trigger).toHaveTextContent('Codex CLI')
    expect(onModelSelectAuto).not.toHaveBeenCalled()
    await act(() => user.click(trigger))
    expect(screen.getByTestId('model-default-invalidated')).toHaveTextContent(
      'Saved default Codex Fast / gpt-5-codex is unavailable (Provider unavailable). Choose another model.',
    )
    expect(onModelSelectAuto).not.toHaveBeenCalled()
  })

  it('falls back to the Profile name and then the provider id for an agent source label', () => {
    modelDefaultsState.current = {
      defaults: {
        chat: {
          profile_id: 'p-codex',
          profile_name: 'Codex Fast',
          endpoint_id: 'agent:codex',
          model: 'gpt-5-codex',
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
    const { rerender } = render(
      <UserModelSelector
        purpose="chat"
        selectedModel="gpt-5-codex"
        selectedProvider="agent:codex"
        onModelSelect={vi.fn()}
      />,
    )
    expect(screen.getByRole('button', { name: 'chat model' })).toHaveTextContent('Codex Fast')

    modelDefaultsState.current = null
    rerender(
      <UserModelSelector
        purpose="chat"
        selectedModel="gpt-5-codex"
        selectedProvider="agent:claude"
        onModelSelect={vi.fn()}
      />,
    )
    expect(screen.getByRole('button', { name: 'chat model' })).toHaveTextContent('claude')
  })
})

it('translates all default model purpose labels in Chinese and English', async () => {
  const { default: zh } = await import('../public/locales/zh/translation.json')
  const { default: en } = await import('../public/locales/en/translation.json')
  for (const label of ['Chat', 'Note generation', 'Translation', 'Vibe Study', 'Cheat sheet']) {
    expect(en).toHaveProperty(label, label)
    expect(zh).toHaveProperty(label, expect.stringMatching(/[\u4e00-\u9fff]/))
  }
})
