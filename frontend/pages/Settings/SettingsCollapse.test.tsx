import { Profiler } from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { publishProposalChanged } from '../../components/AgentProposals/proposalEvents'
import { PAPER_READER_FONT_SIZE_STORAGE_KEY } from '../../lib/paperReaderFontSize'
import { isSettingsItemCollapsed, saveSettingsItemCollapsed } from '../../lib/settingsCollapse'
import { SettingsCatalogProvider } from '../../platform/SettingsCatalogProvider'
import { CORE_SETTINGS_ITEMS, CORE_SETTINGS_SECTIONS, type SettingsCatalogSnapshot } from '../../platform/settingsCatalog'
import { registerSettingsItem } from '../../platform/settingsItems'
import type { Proposal } from '../../services/api'
import { renderSlotTree, settleLazyContent, type SlotHarnessOptions, type SlotPropsBundle } from '../../test/slotHarness'
import { SettingsPage } from './SettingsPage'
import { revealSection } from './revealSection'

let username = 'alice'
let local = true
let isAdmin = false
const setDeletionPurgeAfter = vi.fn()
const endpoint = {
  endpoint_id: 'local', display_name: 'Local', driver: 'openai_chat', base_url: 'https://example.test',
  model_ids: ['m'], default_model: 'm', is_active: true,
}
const loadEndpointModels = async () => [{ id: 'm', name: 'Model' }]
const saveMinerUSettings = vi.fn()
const listAccessTokens = vi.fn(async () => ({ creatable: true, tokens: [] }))
const proposal = {
  id: 'p1', operation: 'note.apply_edit', input: {}, writer_label: 'Assistant', created_at: '2026-12-20',
}
const listProposals = vi.fn(async (): Promise<Partial<Proposal>[]> => [])
vi.mock('../../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() { return local },
  useAuth: () => ({ user: { username }, isAdmin, setDeletionPurgeAfter }),
}))
vi.mock('../../contexts/EndpointConfigContext', () => ({
  useEndpointConfig: () => ({
    endpoints: [endpoint], endpointId: endpoint.endpoint_id, activeEndpoint: endpoint,
    configStatus: 'ready', loadEndpointModels,
  }),
}))
vi.mock('../../contexts/ModelCatalogContext', () => {
  const catalog = { sources: [], status: 'ready', error: null, refresh: async () => undefined }
  return { useModelCatalog: () => catalog, useOptionalModelCatalog: () => catalog }
})
vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn(), removeNotification: vi.fn() }),
}))

vi.mock('../../services/api', () => ({
  apiService: {
    getProfiles: async () => ({ profiles: [] }),
    getAgentProviders: async () => ({
      providers: [{ provider_id: 'codex', label: 'Codex', models: [], available: true, enabled: true }],
    }),
    getAccountDeletion: async () => ({ scheduled: false }),
    requestAccountDeletion: async () => { throw new Error('offline') },
    listShares: async () => [],
    listPlugins: async () => ({ plugins: [], uninstalled: [] }),
    listProposals: () => listProposals(),
    applyProposal: async () => { throw Object.assign(new Error('Invalid proposal'), { statusCode: 400 }) },
    rejectProposal: async () => { throw new Error('offline') },
    listAccessTokens: () => listAccessTokens(),
    createAccessToken: async () => ({ id: 'test', name: 'CLI', write_tier: 'propose', token: 'test-only' }),
    saveMinerUSettings: () => saveMinerUSettings(),
    getMinerUSettings: async () => ({ api_token_configured: false, editable: true }),
    getTranscriptionSettings: async () => ({ settings: null, issue: null }),
    getPaperReaderTranslationOptions: async () => ({}),
    getChatInstruction: async () => ({ instruction: '', default_instruction: '', is_custom: false, max_length: 200 }),
  },
}))
vi.mock('react-i18next', async () => (await import('../../test/localeI18n')).keyLabelMock)

const models = '/setting?section=models'
const target = models + '#profiles'

function Navigation() {
  const location = useLocation()
  return (
    <>
      <Link to={target}>Open profiles</Link>
      <output data-testid="address">{location.search}{location.hash}</output>
    </>
  )
}

function SettingsTree({ slots, entry }: { slots: SlotPropsBundle; entry: string }) {
  const useCatalog = slots.useSettingsSections as (
    selector: (value: SettingsCatalogSnapshot) => SettingsCatalogSnapshot,
  ) => SettingsCatalogSnapshot
  return (
    <SettingsCatalogProvider snapshot={useCatalog((value) => value)}>
      <MemoryRouter initialEntries={[entry]}>
        <Navigation />
        <SettingsPage renderSlot={slots.renderSlot} />
      </MemoryRouter>
    </SettingsCatalogProvider>
  )
}

async function renderSettings(entry = models, setup?: SlotHarnessOptions['setup'], onRender = () => {}) {
  const view = renderSlotTree((slots) => (
    <Profiler id="settings" onRender={onRender}>
      <SettingsTree slots={slots} entry={entry} />
    </Profiler>
  ), { optional: false, setup })
  await settleLazyContent()
  return view
}

function toggle(name: string) {
  return within(screen.getByRole('heading', { name })).getByRole('button')
}

function controlledBody(button: HTMLElement) {
  const body = document.getElementById(button.getAttribute('aria-controls') ?? '')
  if (!body) throw new Error('Missing section body')
  return body
}

afterEach(() => {
  username = 'alice'
  local = true
  isAdmin = false
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.clear()
})

describe('settings sections', () => {
  it('toggles every built-in model section independently and preserves a draft across tabs', async () => {
    await renderSettings()
    const titles = ['Endpoint', 'Default models', 'Profiles', 'Agent Providers', 'Transcription', 'PDF parsing (MinerU)']
    for (const title of titles) expect(toggle(title)).toHaveAttribute('aria-expanded', 'true')
    fireEvent.change(screen.getByLabelText('MinerU API token'), { target: { value: 'draft' } })
    fireEvent.click(toggle('PDF parsing (MinerU)'))
    for (const title of titles.slice(0, -1)) expect(toggle(title)).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(toggle('Profiles'))
    fireEvent.click(screen.getByRole('link', { name: 'AI behavior' }))
    await settleLazyContent()
    expect(toggle('Chat instruction')).toHaveAttribute('aria-expanded', 'true')
    expect(toggle('Suggested questions')).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(screen.getByRole('link', { name: 'Models' }))
    await settleLazyContent()
    expect(toggle('Profiles')).toHaveAttribute('aria-expanded', 'false')
    expect(toggle('PDF parsing (MinerU)')).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle('PDF parsing (MinerU)'))
    expect(screen.getByLabelText('MinerU API token')).toHaveValue('draft')
  })

  it('shows an unsaved endpoint name while collapsed and restores it on expansion', async () => {
    await renderSettings()
    const button = toggle('Endpoint')
    const name = screen.getByLabelText('Display name')
    fireEvent.change(name, { target: { value: 'Draft' } })
    fireEvent.click(button)
    expect(button).toHaveAccessibleDescription('Unsaved changes')
    fireEvent.click(button)
    expect(screen.getByLabelText('Display name')).toHaveValue('Draft')
    fireEvent.change(name, { target: { value: endpoint.display_name } })
    fireEvent.click(button)
    expect(button).toHaveAccessibleDescription('')
  })

  it('tracks a handwritten model id before and after adding it to the endpoint', async () => {
    await renderSettings()
    const button = toggle('Endpoint')
    const input = screen.getByLabelText('Add model id')
    fireEvent.change(input, { target: { value: 'custom' } })
    fireEvent.click(button)
    expect.soft(button).toHaveAccessibleDescription('Unsaved changes')
    fireEvent.click(button)
    expect(screen.getByLabelText('Add model id')).toHaveValue('custom')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(button)
    expect(button).toHaveAccessibleDescription('')
    fireEvent.click(button)
    fireEvent.change(input, { target: { value: 'custom' } })
    fireEvent.click(within(controlledBody(button)).getByRole('button', { name: 'Add model' }))
    expect(input).toHaveValue('')
    fireEvent.click(button)
    expect(button).toHaveAccessibleDescription('Unsaved changes')
  })

  it.each(['Endpoint', 'Agent Providers'])('flags model id validation errors in %s', async (title) => {
    await renderSettings()
    const button = toggle(title)
    fireEvent.click(within(controlledBody(button)).getByRole('button', { name: 'Add model' }))
    expect(within(controlledBody(button)).getByRole('alert')).toHaveTextContent('Enter a model id.')
    fireEvent.click(button)
    expect(button).toHaveAccessibleDescription('Needs attention')
  })

  it('previews the paper text size until the browser accepts the next write', async () => {
    await renderSettings('/setting?section=reading')
    const button = toggle('Paper text size')
    const body = within(controlledBody(button))
    const increase = body.getByRole('button', { name: 'Increase font size' })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })
    fireEvent.click(increase)
    expect(body.getByText('Paper text appears at this size.')).toHaveStyle({ fontSize: '16px' })
    expect.soft(body.queryByRole('alert')).toHaveTextContent(/browser.*refresh/i)
    fireEvent.click(button)
    expect.soft(button).toHaveAccessibleDescription('Needs attention')
    fireEvent.click(button)
    fireEvent.click(increase)
    expect(localStorage.getItem(PAPER_READER_FONT_SIZE_STORAGE_KEY)).toBe('17')
    expect(body.queryByRole('alert')).toBeNull()
    fireEvent.click(button)
    expect(button).toHaveAccessibleDescription('')
  })

  it('flags invalid display names alongside the unsaved draft', async () => {
    await renderSettings('/setting?section=account')
    const button = toggle('Profile')
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: ' ' } })
    fireEvent.click(button)
    expect(button).toHaveAccessibleDescription('Needs attention Unsaved changes')
  })

  it('tracks the deletion confirmation and clears both notices when cancelled', async () => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true }
    HTMLDialogElement.prototype.close = function () { this.open = false }
    onTestFinished(() => {
      Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
      Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
    })
    await renderSettings('/setting?section=account')
    const button = toggle('Delete account')
    fireEvent.click(screen.getByRole('button', { name: 'Delete account…' }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: username } })
    fireEvent.click(dialog.getByRole('button', { name: 'Permanently delete account' }))
    await dialog.findByRole('alert')
    fireEvent.click(button)
    expect.soft(button).toHaveAccessibleDescription('Needs attention Unsaved changes')
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    expect(button).toHaveAccessibleDescription('')
  })

  it('flags an overlong instruction when the AI group has multiple sections', async () => {
    await renderSettings('/setting?section=ai', (ctx) => {
      registerSettingsItem(ctx, {
        id: 'tone', groupId: 'ai', order: 10, labelKey: 'Tone', descriptionKey: 'Choose the reply style.',
        component: () => null,
      })
    })
    const button = toggle('Chat instruction')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'a'.repeat(201) } })
    fireEvent.click(button)
    expect(button).toHaveAccessibleDescription('Needs attention Unsaved changes')
  })

  it.each([
    ['Endpoint', 'Display name'],
    ['Agent Providers', 'Add model id · Codex'],
  ])('keeps the %s draft across tabs', async (section, field) => {
    await renderSettings()
    fireEvent.change(screen.getByLabelText(field), { target: { value: 'draft' } })
    fireEvent.click(screen.getByRole('link', { name: 'AI behavior' }))
    await settleLazyContent()
    fireEvent.click(screen.getByRole('link', { name: 'Models' }))
    await settleLazyContent()
    expect.soft(screen.getByLabelText(field)).toHaveValue('draft')
    fireEvent.click(toggle(section))
    expect(toggle(section)).toHaveAccessibleDescription('Unsaved changes')
  })

  it('shows a save failure that arrives while MinerU is collapsed', async () => {
    let fail!: (error: Error) => void
    saveMinerUSettings.mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
    await renderSettings()
    fireEvent.change(screen.getByLabelText('MinerU API token'), { target: { value: 'draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save MinerU token' }))
    const button = toggle('PDF parsing (MinerU)')
    fireEvent.click(button)
    expect(button).not.toHaveAccessibleDescription(/Needs attention/)
    await act(async () => fail(new Error('offline')))
    expect.soft(button).toHaveAccessibleDescription(/Needs attention/)
    expect(button).toHaveAccessibleDescription(/Unsaved changes/)
  })

  it.each([true, false])('explains access tokens after a failed load (local=%s)', async (isLocal) => {
    local = isLocal
    listAccessTokens.mockRejectedValueOnce(new Error('offline'))
    await renderSettings('/setting?section=agents')
    const button = toggle('Access tokens')
    fireEvent.click(button)
    expect.soft(button).toHaveAccessibleDescription('Needs attention')
    expect(screen.getByText(isLocal ? /Connect Claude Code/ : /On the hosted edition/)).toBeVisible()
  })

  it('clears the profile notice when the form returns to its opening values', async () => {
    await renderSettings()
    fireEvent.click(screen.getByRole('button', { name: 'New profile' }))
    const button = toggle('Profiles')
    const name = screen.getByLabelText('Name')
    for (const value of ['', 'Draft', '']) {
      fireEvent.change(name, { target: { value } })
      fireEvent.click(button)
      expect(button).toHaveAccessibleDescription(value ? 'Unsaved changes' : '')
      fireEvent.click(button)
    }
  })

  it('tracks changes to token validity even with an empty name', async () => {
    await renderSettings('/setting?section=agents')
    const button = toggle('Access tokens')
    fireEvent.change(screen.getByLabelText('Valid for'), { target: { value: '' } })
    fireEvent.click(button)
    expect(button).toHaveAccessibleDescription('Unsaved changes')
  })

  it('clears a token copy failure after a successful retry', async () => {
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Denied'))
    await renderSettings('/setting?section=agents')
    const button = toggle('Access tokens')
    fireEvent.change(screen.getByLabelText('Token name'), { target: { value: 'CLI' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create token' }))
    const copy = await screen.findByLabelText('Copy token')
    await user.click(copy)
    fireEvent.click(button)
    expect.soft(button).toHaveAccessibleDescription('Needs attention')
    fireEvent.click(button)
    await user.click(copy)
    fireEvent.click(button)
    expect(button).toHaveAccessibleDescription('')
  })

  it.each([
    ['pending', 'Confirm'],
    ['applying', 'Reject'],
  ] as const)('marks a failed %s decision until its proposal leaves the list', async (status, action) => {
    listProposals.mockResolvedValueOnce([{ ...proposal, status }])
    await renderSettings('/setting?section=agents')
    const button = toggle('Agent proposals')
    if (status === 'pending') fireEvent.click(screen.getByRole('button', { name: 'View' }))
    fireEvent.click(screen.getByRole('button', { name: action }))
    await screen.findByRole('alert')
    if (status === 'pending') fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.click(button)
    expect.soft(button).toHaveAccessibleDescription('Needs attention')
    await act(async () => publishProposalChanged())
    expect(button).toHaveAccessibleDescription('')
  })

  it('drops a failed decision once its proposal is rejected elsewhere', async () => {
    listProposals.mockResolvedValueOnce([{ ...proposal, status: 'applying' }])
    await renderSettings('/setting?section=agents')
    const button = toggle('Agent proposals')
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    await screen.findByRole('alert')
    fireEvent.click(button)
    expect.soft(button).toHaveAccessibleDescription('Needs attention')
    listProposals.mockResolvedValueOnce([{ ...proposal, status: 'rejected' }])
    await act(async () => publishProposalChanged())
    expect(button).toHaveAccessibleDescription('')
  })

  it.each([
    { status: 'failed', error: null },
    { status: 'applying', error: 'Interrupted' },
  ] as const)('flags a proposal with status $status and error $error', async (result) => {
    listProposals.mockResolvedValueOnce([{ ...proposal, ...result }])
    await renderSettings('/setting?section=agents')
    const button = toggle('Agent proposals')
    fireEvent.click(button)
    expect(button).toHaveAccessibleDescription('Needs attention')
  })

  it.each(CORE_SETTINGS_SECTIONS)('describes each registered item in $id', async ({ id }) => {
    const { container } = await renderSettings('/setting?section=' + id)
    const sections = container.querySelectorAll('[data-page-section]')
    expect(sections).toHaveLength(CORE_SETTINGS_ITEMS.filter((item) => item.groupId === id).length)
    for (const section of sections) {
      const header = section.firstElementChild
      expect.soft(header?.querySelector('p')?.textContent?.trim(), header?.querySelector('h2')?.textContent).toBeTruthy()
    }
  })

  it.each([
    [true, 'Endpoint', /The built-in endpoint serves every user/],
    [false, 'Available models', /Maintained by the administrator/],
  ] as const)('keeps hosted model guidance visible (admin=%s)', async (admin, title, note) => {
    local = false
    isAdmin = admin
    await renderSettings()
    fireEvent.click(toggle(title))
    expect(screen.getByText(note)).toBeVisible()
  })

  it('restores hidden content on the first commit for the same account and expands it on find', async () => {
    const first = await renderSettings()
    fireEvent.click(toggle('Profiles'))
    first.unmount()

    let initiallyHidden: boolean | undefined
    const second = await renderSettings(models, undefined, () => {
      if (initiallyHidden !== undefined) return
      const button = screen.queryByRole('button', { name: 'Profiles' })
      if (button) initiallyHidden = controlledBody(button).hasAttribute('hidden')
    })
    expect(initiallyHidden).toBe(true)
    second.unmount()
    username = 'bob'
    const other = await renderSettings()
    expect(toggle('Profiles')).toHaveAttribute('aria-expanded', 'true')
    other.unmount()
    username = 'alice'
    await renderSettings()
    const button = toggle('Profiles')
    const body = controlledBody(button)
    expect(body).toHaveAttribute('hidden', 'until-found')
    fireEvent(body, new Event('beforematch'))
    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(isSettingsItemCollapsed(username, 'profiles')).toBe(false)
  })

  it('keeps the current toggle when storage writes fail', async () => {
    await renderSettings()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Quota exceeded') })
    fireEvent.click(toggle('Profiles'))
    expect(toggle('Profiles')).toHaveAttribute('aria-expanded', 'false')
    expect(isSettingsItemCollapsed(username, 'profiles')).toBe(false)
  })

  it('provides plugin headings and makes both entries collapsible in a formerly single-item group', async () => {
    await renderSettings('/setting?section=ai', (ctx) => {
      registerSettingsItem(ctx, {
        id: 'tone', groupId: 'ai', order: 10,
        labelKey: 'Tone', descriptionKey: 'Choose the reply style.',
        component: () => <input aria-label="Reply style" />,
      })
    })
    expect(toggle('Chat instruction')).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(toggle('Tone'))
    expect(screen.getByText('Choose the reply style.')).toBeVisible()
    expect(screen.getByLabelText('Reply style')).not.toBeVisible()
    fireEvent.click(toggle('Tone'))
    expect(screen.getByLabelText('Reply style')).toBeVisible()
  })

  it('temporarily reveals and focuses a link target, then removes its fragment on manual collapse', async () => {
    const scroll = vi.fn()
    HTMLElement.prototype.scrollIntoView = scroll
    onTestFinished(() => { Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView') })
    saveSettingsItemCollapsed(username, 'profiles', true)
    const write = vi.spyOn(Storage.prototype, 'setItem')
    await renderSettings(target)
    const button = toggle('Profiles')
    expect(button).toHaveFocus()
    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(scroll).toHaveBeenCalledOnce()
    expect(scroll).toHaveBeenCalledWith({ behavior: 'instant', block: 'start' })
    expect(scroll.mock.instances[0]).toBe(button.closest('section'))
    expect(isSettingsItemCollapsed(username, 'profiles')).toBe(true)
    expect(write).not.toHaveBeenCalledWith('skiplec.settings.collapsed:alice', expect.anything())

    fireEvent.click(button)
    expect(screen.getByTestId('address')).toHaveTextContent(/^\?section=models$/)
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(write).toHaveBeenCalledWith('skiplec.settings.collapsed:alice', '["profiles"]')
    const link = screen.getByRole('link', { name: 'Open profiles' })
    fireEvent.click(link)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    link.focus()
    fireEvent.click(link)
    expect(button).toHaveFocus()
    expect(scroll).toHaveBeenCalledTimes(3)
  })
})

describe('link alignment', () => {
  it.each(['wheel', 'touchstart', 'pointerdown', 'keydown', 'timeout'])('tracks late content until %s', (end) => {
    vi.useFakeTimers()
    const observe = vi.fn()
    const disconnect = vi.fn()
    let resize!: () => void
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback }
      observe = observe
      disconnect = disconnect
    })
    const { container } = render(
      <div data-settings-content=""><section aria-label="Section"><button>Target</button></section></div>,
    )
    const button = screen.getByRole('button')
    const section = screen.getByRole('region')
    section.scrollIntoView = vi.fn()
    revealSection(section, button)
    expect(observe).toHaveBeenCalledWith(container.firstChild)
    resize()
    expect(section.scrollIntoView).toHaveBeenCalledTimes(2)
    if (end === 'timeout') vi.advanceTimersByTime(5000)
    else fireEvent(button, new Event(end))
    expect(disconnect).toHaveBeenCalledOnce()
    resize()
    expect(section.scrollIntoView).toHaveBeenCalledTimes(2)
  })
})
