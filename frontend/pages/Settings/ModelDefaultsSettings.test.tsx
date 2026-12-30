import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { ModelDefaultsProvider } from '../../contexts/ModelDefaultsContext'
import { SettingsPage } from './SettingsPage'
import { renderSlotTree, settleLazyContent } from '../../test/slotHarness'

async function renderSettingsPage() {
  renderSlotTree(
    (slotProps) => (
      <ModelDefaultsProvider>
        <MemoryRouter initialEntries={['/setting?section=models']}>
          <SettingsPage renderSlot={slotProps.renderSlot} />
        </MemoryRouter>
      </ModelDefaultsProvider>
    ),
    { optional: false },
  )
  await settleLazyContent()
}

const api = vi.hoisted(() => ({
  username: 'alice',
  getModelDefaults: vi.fn(),
  saveModelDefault: vi.fn(),
  getAgentProviders: vi.fn(),
  getProfiles: vi.fn(),
  getAvailableModels: vi.fn(),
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
    endpoints: [
      {
        endpoint_id: 'p1',
        display_name: 'Endpoint One',
        driver: 'openai_chat',
        base_url: 'https://one.test/v1',
        models_url: '',
        default_model: 'm1',
        model_ids: ['m1', 'm2'],
        is_active: true,
        is_system: true,
        api_key_configured: true,
      },
      {
        endpoint_id: 'p2',
        display_name: 'Endpoint Two',
        driver: 'openai_chat',
        base_url: 'https://two.test/v1',
        models_url: '',
        default_model: 'm3',
        model_ids: ['m3'],
        is_active: false,
        is_system: false,
        api_key_configured: true,
      },
    ],
    activeEndpoint: { endpoint_id: 'p1', display_name: 'Endpoint One', model_ids: ['m1', 'm2'] },
    chatModels: [
      { id: 'm1', name: 'Model One', endpoint_id: 'p1' },
      { id: 'm2', name: 'Model Two', endpoint_id: 'p1' },
      { id: 'm3', name: 'Model Three', endpoint_id: 'p2' },
    ],
    availableModels: [],
    isLoading: false,
    modelsError: null,
    refreshEndpoints: vi.fn(),
  }),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? '')),
  }),
}))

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
        source: 'saved',
        invalidated: null,
      },
      note_generation: {
        profile_id: 'fast',
        profile_name: 'Fast',
        endpoint_id: 'p1',
        model: 'm1',
        source: 'saved',
        invalidated: null,
      },
      translation: {
        profile_id: null,
        profile_name: null,
        endpoint_id: 'p1',
        model: 'm1',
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
        source: 'saved',
        invalidated: null,
      },
      cheatsheet: {
        profile_id: 'fast',
        profile_name: 'Fast',
        endpoint_id: 'p1',
        model: 'm1',
        source: 'saved',
        invalidated: null,
      },
      knowledge_suggestion: {
        profile_id: 'fast',
        profile_name: 'Fast',
        endpoint_id: 'p1',
        model: 'm1',
        source: 'saved',
        invalidated: null,
      },
      ...overrides,
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  api.username = 'alice'
  api.getModelDefaults.mockResolvedValue(defaultsResponse())
  api.saveModelDefault.mockResolvedValue(
    defaultsResponse({
      chat: {
        profile_id: 'other',
        profile_name: 'Other',
        endpoint_id: 'p2',
        model: 'm3',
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
    ],
  })
  api.getProfiles.mockResolvedValue({ profiles })
  api.getAvailableModels.mockResolvedValue({
    note_generation: [],
    slide_parsing: [],
    lecture_parsing: [],
    parsing: [],
  })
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
  it('shows pi profiles and saves the selected profile as a purpose default', async () => {
    const user = userEvent.setup()
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const chatSelect = await within(card).findByLabelText('Chat')
    await waitFor(() => expect(chatSelect).toHaveValue('fast'))
    expect(within(chatSelect).getByRole('option', { name: 'Automatic' })).toBeInTheDocument()
    expect(within(chatSelect).getByRole('option', { name: 'Fast · Endpoint One / m1' })).toBeInTheDocument()
    expect(within(chatSelect).getByRole('option', { name: 'Other · Endpoint Two / m3' })).toBeInTheDocument()
    expect(within(chatSelect).queryByRole('option', { name: /External/ })).not.toBeInTheDocument()

    await user.selectOptions(chatSelect, 'other')

    await waitFor(() => expect(api.saveModelDefault).toHaveBeenCalledWith('chat', { profile_id: 'other' }))
    await waitFor(() => expect(chatSelect).toHaveValue('other'))
    // The select shows the choice itself; no status word repeats it.
    expect(within(card).queryByText(/^(Saved|Automatic) default$/)).not.toBeInTheDocument()

    api.saveModelDefault.mockResolvedValueOnce(
      defaultsResponse({
        chat: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'p1',
          model: 'm1',
          source: 'fallback',
          invalidated: null,
        },
      }),
    )
    await user.selectOptions(chatSelect, '')
    await waitFor(() => expect(api.saveModelDefault).toHaveBeenCalledWith('chat', { profile_id: null }))
    await waitFor(() => expect(chatSelect).toHaveValue(''))
  })

  it('shows the knowledge suggestions purpose with its description', async () => {
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const select = await within(card).findByLabelText('Knowledge suggestions')
    await waitFor(() => expect(select).toHaveValue('fast'))
    expect(
      within(card).getByText('Finds knowledge points in your notes; a cheap small model is enough.'),
    ).toBeInTheDocument()
    expect(within(select).getByRole('option', { name: 'Automatic' })).toBeInTheDocument()
  })

  it('keeps the previous value and shows the error when saving fails', async () => {
    const user = userEvent.setup()
    api.saveModelDefault.mockRejectedValueOnce(new Error('Model is not allowed for this purpose'))
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const chatSelect = await within(card).findByLabelText('Chat')
    await waitFor(() => expect(chatSelect).toHaveValue('fast'))

    await user.selectOptions(chatSelect, 'other')

    expect(await screen.findByRole('alert')).toHaveTextContent('Model is not allowed for this purpose')
    expect(chatSelect).toHaveValue('fast')
  })

  it('keeps the purpose select disabled and shows the failed read until a retry succeeds', async () => {
    const user = userEvent.setup()
    api.getModelDefaults.mockRejectedValueOnce(new Error('upstream: pool closed'))
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const alert = await within(card).findByRole('alert')
    const chatSelect = within(card).getByLabelText('Chat')
    expect(chatSelect).toBeDisabled()
    expect(within(chatSelect).getByRole('option', { name: 'Could not load' })).toBeInTheDocument()
    expect(within(chatSelect).queryByRole('option', { name: /Automatic/ })).not.toBeInTheDocument()

    await user.click(within(alert).getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(chatSelect).not.toBeDisabled())
    expect(chatSelect).toHaveValue('fast')
    expect(within(chatSelect).getByRole('option', { name: 'Fast · Endpoint One / m1' })).toBeInTheDocument()
  })

  it('offers a retry when the defaults cannot be loaded', async () => {
    const user = userEvent.setup()
    api.getModelDefaults.mockRejectedValueOnce(new Error('upstream: pool closed'))
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const alert = await within(card).findByRole('alert')
    expect(alert).toHaveTextContent('upstream: pool closed')

    await user.click(within(alert).getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(within(card).getByLabelText('Chat')).toHaveValue('fast'))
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
    const chatSelect = await within(card).findByLabelText('Chat')
    await waitFor(() => expect(api.getProfiles).toHaveBeenCalled())
    expect(chatSelect).toBeDisabled()

    await act(async () => {
      resolveDefaults(defaultsResponse())
    })
    await waitFor(() => expect(chatSelect).toHaveValue('fast'))
    expect(chatSelect).not.toBeDisabled()
  })

  it('disables every purpose select while a default save is in flight', async () => {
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
    const chatSelect = await within(card).findByLabelText('Chat')
    const translationSelect = await within(card).findByLabelText('Translation')
    await waitFor(() => expect(chatSelect).toHaveValue('fast'))
    await waitFor(() => expect(translationSelect).not.toBeDisabled())

    await user.selectOptions(chatSelect, 'other')
    await waitFor(() => expect(api.saveModelDefault).toHaveBeenCalledWith('chat', { profile_id: 'other' }))
    expect(chatSelect).toBeDisabled()
    expect(translationSelect).toBeDisabled()

    await act(async () => {
      resolveSave(defaultsResponse())
    })
    await waitFor(() => expect(translationSelect).not.toBeDisabled())
  })

  it.each([
    ['provider_unsupported', 'This Provider does not support this purpose', 'Old Profile · claude-opus-5-6'],
    ['provider_unavailable', 'Provider unavailable', 'Old Profile · claude / claude-opus-5-6'],
  ])('keeps an unavailable profile selectable after %s and uses the automatic default', async (reason, message, optionName) => {
    const externalOld = {
      ...profiles[2],
      profile_id: 'old',
      name: 'Old Profile',
      provider_id: 'claude',
      endpoint_id: reason === 'provider_unsupported' ? '' : 'claude',
      model: 'claude-opus-5-6',
    }
    api.getProfiles.mockResolvedValue({ profiles: [...profiles, externalOld] })
    api.getModelDefaults.mockResolvedValue(
      defaultsResponse({
        translation: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'p1',
          model: 'm1',
          source: 'fallback',
          invalidated: {
            profile_id: 'old',
            profile_name: 'Old Profile',
            endpoint_id: externalOld.endpoint_id,
            model: 'claude-opus-5-6',
            reason,
          },
        },
      }),
    )
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const translationSelect = await within(card).findByLabelText('Translation')
    await waitFor(() => expect(translationSelect).toHaveValue('old'))
    expect(
      within(translationSelect).getByRole('option', { name: optionName }),
    ).toBeInTheDocument()
    expect(screen.getByTestId('default-invalidated-translation')).toHaveTextContent(
      `Saved default Old Profile / claude-opus-5-6 is unavailable (${message}). Using the automatic default.`,
    )
  })

  it('shows and selects an effective external Agent Profile default', async () => {
    api.getModelDefaults.mockResolvedValue(
      defaultsResponse({
        chat: {
          profile_id: 'external',
          profile_name: 'External',
          endpoint_id: 'agent:claude',
          model: 'sonnet',
          source: 'saved',
          invalidated: null,
        },
      }),
    )
    await renderSettingsPage()

    const card = await screen.findByRole('region', { name: 'Default models' })
    const chatSelect = await within(card).findByLabelText('Chat')
    await waitFor(() => expect(chatSelect).toHaveValue('external'))
    expect(within(chatSelect).getByRole('option', { name: 'External · Claude Code / sonnet' })).toBeInTheDocument()
    expect(within(chatSelect).queryByRole('option', { name: /Automatic/ })).toBeInTheDocument()
  })

  it('keeps an offline external Agent Profile selected and lets the user switch it back to automatic', async () => {
    const user = userEvent.setup()
    api.getModelDefaults.mockResolvedValue(
      defaultsResponse({
        chat: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'p1',
          model: 'm1',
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
    const chatSelect = await within(card).findByLabelText('Chat')
    await waitFor(() => expect(chatSelect).toHaveValue('external'))
    expect(within(chatSelect).getByRole('option', { name: 'External · Claude Code / sonnet' })).toBeInTheDocument()
    expect(screen.getByTestId('default-invalidated-chat')).toHaveTextContent(
      'Saved default External / sonnet is unavailable (Provider unavailable). Choose another model.',
    )

    await user.selectOptions(chatSelect, '')
    await waitFor(() => expect(api.saveModelDefault).toHaveBeenCalledWith('chat', { profile_id: null }))
  })

  it.each([
    ['endpoint_missing', 'Endpoint removed'],
    ['endpoint_disabled', 'Endpoint disabled'],
  ])('keeps a saved profile selected after %s and offers another model', async (reason, message) => {
    const user = userEvent.setup()
    const response = defaultsResponse()
    response.defaults.translation.invalidated.reason = reason
    api.getModelDefaults.mockResolvedValue(response)
    const oldProfile = { ...profiles[0], profile_id: 'old', name: 'Old Profile', endpoint_id: 'p2', model: 'gone-model' }
    api.getProfiles.mockResolvedValue({ profiles: [...profiles, oldProfile] })
    await renderSettingsPage()

    const notice = await screen.findByTestId('default-invalidated-translation')
    expect(notice).toHaveTextContent(
      `Saved default Old Profile / gone-model is unavailable (${message}). Choose another model.`,
    )
    const select = screen.getByLabelText('Translation')
    await waitFor(() => expect(select).toHaveValue('old'))
    expect(
      within(select).getByRole('option', { name: 'Automatic (currently Endpoint One / m1)' }),
    ).toBeInTheDocument()

    await user.selectOptions(select, '')

    await waitFor(() => expect(api.saveModelDefault).toHaveBeenCalledWith('translation', { profile_id: null }))
  })
})
