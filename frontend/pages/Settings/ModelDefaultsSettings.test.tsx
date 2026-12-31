import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { ModelCatalogProvider } from '../../contexts/ModelCatalogContext'
import { ModelDefaultsProvider } from '../../contexts/ModelDefaultsContext'
import type { ModelCatalogSource } from '../../services/api'
import { SettingsPage } from './SettingsPage'
import { renderSlotTree, settleLazyContent } from '../../test/slotHarness'

async function renderSettingsPage() {
  renderSlotTree(
    (slotProps) => (
      <ModelCatalogProvider>
        <ModelDefaultsProvider>
          <MemoryRouter initialEntries={['/setting?section=models']}>
            <SettingsPage renderSlot={slotProps.renderSlot} />
          </MemoryRouter>
        </ModelDefaultsProvider>
      </ModelCatalogProvider>
    ),
    { optional: false },
  )
  await settleLazyContent()
}

const api = vi.hoisted(() => ({
  username: 'alice',
  getModelDefaults: vi.fn(),
  saveModelDefault: vi.fn(),
  getModelCatalog: vi.fn(),
  getAgentProviders: vi.fn(),
  getProfiles: vi.fn(),
  getPaperReaderTranslationOptions: vi.fn(),
  savePaperReaderTranslationOptions: vi.fn(),
  getMinerUSettings: vi.fn(),
  saveMinerUSettings: vi.fn(),
  getTranscriptionSettings: vi.fn(),
}))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))

vi.mock('./EndpointSettings', () => ({ EndpointSettings: () => <div data-testid="provider-settings" /> }))

vi.mock('../../contexts/AuthContext', () => ({
  IS_LOCAL_AUTH_MODE: true,
  useAuth: () => ({ user: { username: api.username, displayName: 'Alice' }, updateDisplayName: vi.fn() }),
}))

vi.mock('../../contexts/EndpointConfigContext', () => ({
  useEndpointConfig: () => ({
    endpointId: 'p1',
    endpoints: [],
    activeEndpoint: null,
    isLoading: false,
    modelsError: null,
    configStatus: 'ready',
    refreshEndpoints: vi.fn(),
  }),
  useOptionalEndpointConfig: () => undefined,
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? '')),
  }),
}))

const catalogSources: ModelCatalogSource[] = [
  {
    source: 'p1',
    provider_id: 'pi',
    endpoint_id: 'p1',
    label: 'Endpoint One',
    kind: 'endpoint',
    driver: 'openai_chat',
    is_default: true,
    usable: true,
    code: '',
    reason: '',
    models: [
      {
        id: 'm1',
        label: 'm1',
        thinking_options: [
          { id: 'low', label: 'low' },
          { id: 'high', label: 'high' },
        ],
        blocked: {},
      },
      {
        id: 'm2',
        label: 'm2',
        thinking_options: [],
        blocked: {},
      },
    ],
  },
  {
    source: 'p2',
    provider_id: 'pi',
    endpoint_id: 'p2',
    label: 'Endpoint Two',
    kind: 'endpoint',
    driver: 'openai_chat',
    is_default: false,
    usable: true,
    code: '',
    reason: '',
    models: [{ id: 'm3', label: 'm3', thinking_options: [], blocked: {} }],
  },
  {
    source: 'agent:claude',
    provider_id: 'claude',
    endpoint_id: '',
    label: 'Claude Code',
    kind: 'agent',
    driver: '',
    is_default: false,
    usable: true,
    code: '',
    reason: '',
    models: [{ id: 'sonnet', label: 'sonnet', thinking_options: [], blocked: {} }],
  },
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
    models: [
      {
        id: 'gpt-5-codex',
        label: 'gpt-5-codex',
        thinking_options: [{ id: 'high', label: 'high' }],
        blocked: {},
      },
    ],
  },
]

const profiles = [
  {
    profile_id: 'fast',
    name: 'Fast',
    provider_id: 'pi',
    endpoint_id: 'p1',
    model: 'm1',
    mode: '',
    thinking: '',
    system_prompt: '',
  },
  {
    profile_id: 'other',
    name: 'Other',
    provider_id: 'pi',
    endpoint_id: 'p2',
    model: 'm3',
    mode: '',
    thinking: '',
    system_prompt: '',
  },
  {
    profile_id: 'external',
    name: 'External',
    provider_id: 'claude',
    endpoint_id: '',
    model: 'sonnet',
    mode: '',
    thinking: '',
    system_prompt: '',
  },
]

function defaultsResponse(overrides: Record<string, unknown> = {}) {
  return {
    defaults: {
      chat: {
        profile_id: 'fast',
        profile_name: 'Fast',
        endpoint_id: 'p1',
        model: 'm1',
        thinking: '',
        source: 'saved',
        invalidated: null,
      },
      note_generation: {
        profile_id: 'fast',
        profile_name: 'Fast',
        endpoint_id: 'p1',
        model: 'm1',
        thinking: '',
        source: 'saved',
        invalidated: null,
      },
      translation: {
        profile_id: null,
        profile_name: null,
        endpoint_id: 'p1',
        model: 'm1',
        thinking: '',
        source: 'fallback',
        invalidated: {
          profile_id: 'old',
          profile_name: 'Old Profile',
          endpoint_id: 'p2',
          model: 'gone-model',
          reason: 'endpoint_disabled',
        },
      },
      vibe_study: {
        profile_id: 'fast',
        profile_name: 'Fast',
        endpoint_id: 'p1',
        model: 'm1',
        thinking: '',
        source: 'saved',
        invalidated: null,
      },
      cheatsheet: {
        profile_id: 'fast',
        profile_name: 'Fast',
        endpoint_id: 'p1',
        model: 'm1',
        thinking: '',
        source: 'saved',
        invalidated: null,
      },
      knowledge_suggestion: {
        profile_id: 'fast',
        profile_name: 'Fast',
        endpoint_id: 'p1',
        model: 'm1',
        thinking: '',
        source: 'saved',
        invalidated: null,
      },
      ...overrides,
    },
  }
}

function purposeRow(card: HTMLElement, name: string): HTMLElement {
  return within(card).getByRole('group', { name })
}

function modelTrigger(row: HTMLElement, name: string): HTMLElement {
  return within(row).getByRole('button', { name })
}

beforeEach(() => {
  vi.clearAllMocks()
  api.username = 'alice'
  api.getModelDefaults.mockResolvedValue(defaultsResponse())
  api.getModelCatalog.mockResolvedValue({ sources: catalogSources })
  api.saveModelDefault.mockResolvedValue(
    defaultsResponse({
      chat: {
        profile_id: 'other',
        profile_name: 'Other',
        endpoint_id: 'p2',
        model: 'm3',
        thinking: '',
        source: 'saved',
        invalidated: null,
      },
    }),
  )
  api.getAgentProviders.mockResolvedValue({
    providers: [
      {
        provider_id: 'pi',
        label: 'pi',
        description: 'Built-in pi agent',
        extends: 'pi',
        enabled: true,
        available: true,
        unavailable_code: '',
        unavailable_reason: '',
        models: [],
        modes: [],
        thinking_options: [],
      },
      {
        provider_id: 'claude',
        label: 'Claude Code',
        description: 'Claude Code agent',
        extends: 'claude',
        enabled: true,
        available: true,
        unavailable_code: '',
        unavailable_reason: '',
        models: [],
        modes: [],
        thinking_options: [],
      },
      {
        provider_id: 'codex',
        label: 'Codex',
        description: 'Codex agent',
        extends: 'codex',
        enabled: true,
        available: true,
        unavailable_code: '',
        unavailable_reason: '',
        models: [],
        modes: [],
        thinking_options: [],
      },
    ],
  })
  api.getProfiles.mockResolvedValue({ profiles })
  api.getPaperReaderTranslationOptions.mockResolvedValue({
    translate_tables: true,
    translate_mineru_non_translatable_text: true,
    table_skip_word_threshold: 3,
    force_translate_table_header_edges: true,
  })
  api.getMinerUSettings.mockResolvedValue({ api_token_configured: false, editable: true })
  api.saveMinerUSettings.mockResolvedValue({ api_token_configured: true, editable: true })
  api.getTranscriptionSettings.mockResolvedValue({ settings: null, issue: null })
})

describe('Model defaults settings', () => {
  it('saves a model chosen from the catalog as a purpose default', async () => {
    const user = userEvent.setup()
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const row = purposeRow(card, 'Chat')
    const trigger = await waitFor(() => modelTrigger(row, 'm1 · Endpoint One'))
    await user.click(trigger)
    await screen.findByRole('option', { name: 'm3' })
    await user.click(screen.getByRole('option', { name: 'm3' }))

    await waitFor(() =>
      expect(api.saveModelDefault).toHaveBeenCalledWith('chat', {
        endpoint_id: 'p2',
        model: 'm3',
        thinking: '',
      }),
    )
  })

  it('saves an external Agent model as the note generation default', async () => {
    const user = userEvent.setup()
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const row = purposeRow(card, 'Note generation')
    const trigger = await waitFor(() => modelTrigger(row, 'm1 · Endpoint One'))
    await user.click(trigger)
    await screen.findByRole('option', { name: 'gpt-5-codex' })
    await user.click(screen.getByRole('option', { name: 'gpt-5-codex' }))

    await waitFor(() =>
      expect(api.saveModelDefault).toHaveBeenCalledWith('note_generation', {
        endpoint_id: 'agent:codex',
        model: 'gpt-5-codex',
        thinking: '',
      }),
    )
  })

  it('clears a saved default back to automatic selection', async () => {
    api.saveModelDefault.mockResolvedValueOnce(
      defaultsResponse({
        chat: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'p1',
          model: 'm1',
          thinking: '',
          source: 'fallback',
          invalidated: null,
        },
      }),
    )
    const user = userEvent.setup()
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const row = purposeRow(card, 'Chat')
    const clear = await waitFor(() => within(row).getByRole('button', { name: 'Use automatic choice' }))
    await user.click(clear)

    await waitFor(() => expect(api.saveModelDefault).toHaveBeenCalledWith('chat', { profile_id: null }))
    expect(await within(row).findByText('Automatic')).toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: 'Use automatic choice' })).not.toBeInTheDocument()
  })

  it('saves the thinking effort for Chat and Vibe Study only', async () => {
    const user = userEvent.setup()
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const chatRow = purposeRow(card, 'Chat')
    const thinking = await waitFor(() => within(chatRow).getByRole('button', { name: 'Thinking: Default' }))
    await user.click(thinking)
    await user.click(await screen.findByRole('menuitemradio', { name: 'High' }))

    await waitFor(() =>
      expect(api.saveModelDefault).toHaveBeenCalledWith('chat', {
        endpoint_id: 'p1',
        model: 'm1',
        thinking: 'high',
      }),
    )
    expect(
      within(purposeRow(card, 'Note generation')).queryByRole('button', { name: /^Thinking:/ }),
    ).not.toBeInTheDocument()
  })

  it('clears the thinking effort when the newly chosen model does not support it', async () => {
    api.getModelDefaults.mockResolvedValue(
      defaultsResponse({
        chat: {
          profile_id: 'fast',
          profile_name: 'Fast',
          endpoint_id: 'p1',
          model: 'm1',
          thinking: 'high',
          source: 'saved',
          invalidated: null,
        },
      }),
    )
    const user = userEvent.setup()
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const row = purposeRow(card, 'Chat')
    const trigger = await waitFor(() => modelTrigger(row, 'm1 · Endpoint One'))
    await user.click(trigger)
    await user.click(await screen.findByRole('option', { name: 'm2' }))

    await waitFor(() =>
      expect(api.saveModelDefault).toHaveBeenCalledWith('chat', {
        endpoint_id: 'p1',
        model: 'm2',
        thinking: '',
      }),
    )
  })

  it('shows the knowledge suggestions purpose with its description', async () => {
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    expect(purposeRow(card, 'Knowledge suggestions')).toBeInTheDocument()
    expect(
      within(card).getByText('Finds knowledge points in your notes. Automatic uses the model that wrote the note; a cheap small model is enough.'),
    ).toBeInTheDocument()
    expect(within(card).getByRole('group', { name: 'Translation' })).toBeInTheDocument()
  })

  it('keeps the previous value and shows the error when saving fails', async () => {
    const user = userEvent.setup()
    api.saveModelDefault.mockRejectedValueOnce(new Error('Model is not allowed for this purpose'))
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const row = purposeRow(card, 'Chat')
    const trigger = await waitFor(() => modelTrigger(row, 'm1 · Endpoint One'))
    await user.click(trigger)
    await user.click(await screen.findByRole('option', { name: 'm3' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Model is not allowed for this purpose')
    expect(modelTrigger(row, 'm1 · Endpoint One')).toBeInTheDocument()
  })

  it('keeps the purpose selectors disabled and shows the failed read until a retry succeeds', async () => {
    const user = userEvent.setup()
    api.getModelDefaults.mockRejectedValueOnce(new Error('upstream: pool closed'))
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const alert = await within(card).findByRole('alert')
    const row = purposeRow(card, 'Chat')
    expect(within(row).getByRole('button', { name: 'Select Model' })).toBeDisabled()

    await user.click(within(alert).getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(within(row).getByRole('button', { name: 'm1 · Endpoint One' })).not.toBeDisabled())
    expect(within(row).getByRole('button', { name: 'm1 · Endpoint One' })).toBeInTheDocument()
  })

  it('offers a retry when the defaults cannot be loaded', async () => {
    const user = userEvent.setup()
    api.getModelDefaults.mockRejectedValueOnce(new Error('upstream: pool closed'))
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const alert = await within(card).findByRole('alert')
    expect(alert).toHaveTextContent('upstream: pool closed')

    await user.click(within(alert).getByRole('button', { name: 'Retry' }))

    await waitFor(() =>
      expect(within(purposeRow(card, 'Chat')).getByRole('button', { name: 'm1 · Endpoint One' })).toBeInTheDocument(),
    )
    expect(within(card).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps purpose selects disabled until the current defaults load', async () => {
    let resolveDefaults: (value: ReturnType<typeof defaultsResponse>) => void = () => {}
    api.getModelDefaults.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDefaults = resolve
        }),
    )
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const row = purposeRow(card, 'Chat')
    await waitFor(() => expect(api.getModelDefaults).toHaveBeenCalled())
    expect(within(row).getByRole('button', { name: 'Select Model' })).toBeDisabled()

    await act(async () => {
      resolveDefaults(defaultsResponse())
    })
    await waitFor(() => expect(within(row).getByRole('button', { name: 'm1 · Endpoint One' })).not.toBeDisabled())
  })

  it('disables every purpose selector while a default save is in flight', async () => {
    let resolveSave: (value: ReturnType<typeof defaultsResponse>) => void = () => {}
    api.saveModelDefault.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve
        }),
    )
    const user = userEvent.setup()
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const chatRow = purposeRow(card, 'Chat')
    const noteRow = purposeRow(card, 'Note generation')
    const chatTrigger = await waitFor(() => modelTrigger(chatRow, 'm1 · Endpoint One'))
    await waitFor(() => expect(modelTrigger(noteRow, 'm1 · Endpoint One')).not.toBeDisabled())

    await user.click(chatTrigger)
    await user.click(await screen.findByRole('option', { name: 'm3' }))
    await waitFor(() =>
      expect(api.saveModelDefault).toHaveBeenCalledWith('chat', {
        endpoint_id: 'p2',
        model: 'm3',
        thinking: '',
      }),
    )
    expect(modelTrigger(chatRow, 'm1 · Endpoint One')).toBeDisabled()
    expect(modelTrigger(noteRow, 'm1 · Endpoint One')).toBeDisabled()

    await act(async () => {
      resolveSave(defaultsResponse())
    })
    await waitFor(() => expect(modelTrigger(noteRow, 'm1 · Endpoint One')).not.toBeDisabled())
  })

  it.each([
    [
      'provider_unsupported',
      'Saved default Old Profile / claude-opus-5-6 is unavailable (This Provider does not support this purpose). Using the automatic default.',
      'm1 · Endpoint One',
    ],
    [
      'provider_unavailable',
      'Saved default Old Profile / claude-opus-5-6 is unavailable (Provider unavailable). Choose another model.',
      'Model unavailable · Claude Code',
    ],
  ])('shows why an invalidated profile default is unavailable after %s and keeps its shown value', async (reason, noticeText, triggerName) => {
    const endpointId = reason === 'provider_unsupported' ? '' : 'agent:claude'
    api.getModelDefaults.mockResolvedValue(
      defaultsResponse({
        translation: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'p1',
          model: 'm1',
          thinking: '',
          source: 'fallback',
          invalidated: {
            profile_id: 'old',
            profile_name: 'Old Profile',
            endpoint_id: endpointId,
            model: 'claude-opus-5-6',
            reason,
          },
        },
      }),
    )
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const row = purposeRow(card, 'Translation')
    expect(await waitFor(() => modelTrigger(row, triggerName))).toBeInTheDocument()
    expect(screen.getByTestId('default-invalidated-translation')).toHaveTextContent(noticeText)
  })

  it('shows an effective external Agent default', async () => {
    api.getModelDefaults.mockResolvedValue(
      defaultsResponse({
        chat: {
          profile_id: 'external',
          profile_name: 'External',
          endpoint_id: 'agent:claude',
          model: 'sonnet',
          thinking: '',
          source: 'saved',
          invalidated: null,
        },
      }),
    )
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const row = purposeRow(card, 'Chat')
    expect(await waitFor(() => modelTrigger(row, 'sonnet · Claude Code'))).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: 'Use automatic choice' })).toBeInTheDocument()
  })

  it('keeps an offline external Agent default shown and lets the user switch it back to automatic', async () => {
    const user = userEvent.setup()
    api.getModelDefaults.mockResolvedValue(
      defaultsResponse({
        chat: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'p1',
          model: 'm1',
          thinking: '',
          source: 'fallback',
          invalidated: {
            profile_id: 'external',
            profile_name: 'External',
            endpoint_id: 'agent:claude',
            model: 'sonnet',
            reason: 'provider_unavailable',
          },
        },
      }),
    )
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const row = purposeRow(card, 'Chat')
    expect(await waitFor(() => modelTrigger(row, 'sonnet · Claude Code'))).toBeInTheDocument()
    expect(screen.getByTestId('default-invalidated-chat')).toHaveTextContent(
      'Saved default External / sonnet is unavailable (Provider unavailable). Choose another model.',
    )

    await user.click(within(row).getByRole('button', { name: 'Use automatic choice' }))
    await waitFor(() => expect(api.saveModelDefault).toHaveBeenCalledWith('chat', { profile_id: null }))
  })

  it.each([
    ['endpoint_missing', 'Endpoint removed'],
    ['endpoint_disabled', 'Endpoint disabled'],
  ])('keeps a saved default shown after %s and clears it with the automatic choice', async (reason, message) => {
    const user = userEvent.setup()
    const response = defaultsResponse()
    response.defaults.translation.invalidated.reason = reason
    api.getModelDefaults.mockResolvedValue(response)
    await renderSettingsPage()

    const notice = await screen.findByTestId('default-invalidated-translation')
    expect(notice).toHaveTextContent(
      `Saved default Old Profile / gone-model is unavailable (${message}). Choose another model.`,
    )
    const row = purposeRow(screen.getByRole('region', { name: 'Default models' }), 'Translation')
    expect(await waitFor(() => modelTrigger(row, 'Model unavailable · Endpoint Two'))).toBeInTheDocument()

    await user.click(within(row).getByRole('button', { name: 'Use automatic choice' }))
    await waitFor(() => expect(api.saveModelDefault).toHaveBeenCalledWith('translation', { profile_id: null }))
  })
})
