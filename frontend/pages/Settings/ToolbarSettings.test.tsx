import { setTestLanguage } from '@/test/localeI18n'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { dragClickGuardLifted } from '../../test/dragClickGuard'
import userEvent from '@testing-library/user-event'
import { Profiler } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getToolbarPreferences: vi.fn(),
  saveToolbarPreferences: vi.fn(),
}))

vi.mock('../../services/api', () => ({ apiService: api }))

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

import { ToolbarSettings } from './ToolbarSettings'
import { resetToolbarPreferencesStore } from '../../hooks/useToolbarPreferences'
import { DEFAULT_TOOLBAR_PREFERENCES } from '../../lib/toolbarPreferences'
import { DEFAULT_TOP_ACTIONS, READING_ACTIONS } from '../../lib/actions/registry'

const topList = () => screen.getByRole('list', { name: 'Top toolbar' })
const floatingList = () => screen.getByRole('list', { name: 'Floating toolbar' })
const visibleTopDefaults = [
  ...DEFAULT_TOP_ACTIONS.filter((id) => id !== 'select' && !READING_ACTIONS[id].positionFixed),
  ...DEFAULT_TOP_ACTIONS.filter((id) => READING_ACTIONS[id].positionFixed),
]

function layoutList(list: HTMLElement) {
  const rows = within(list).getAllByRole('listitem')
  vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, rows.length * 44))
  rows.forEach((item, index) => {
    vi.spyOn(item, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, index * 44, 500, 44))
  })
}

function checkbox(list: HTMLElement, name: string): HTMLInputElement {
  return within(list).getByRole('checkbox', { name }) as HTMLInputElement
}

/** The rows are interactive once the stored preferences have arrived. */
const loaded = () => waitFor(() => expect(screen.getByRole('button', { name: 'Restore defaults' })).toBeEnabled())

const preview = (surface: 'top' | 'floating') => screen.getByTestId(`toolbar-preview-${surface}`)

/** Actions drawn in one preview, leaving out the hidden trial rows used for measuring. */
const previewed = (surface: 'top' | 'floating') =>
  Array.from(preview(surface).querySelectorAll<HTMLElement>('[data-preview-action]'))
    .filter((node) => !node.closest('.invisible'))
    .map((node) => node.dataset.previewAction)

async function dragRow(list: HTMLElement, target: HTMLElement, fromY: number, toY: number, releaseOutside = false) {
  const user = userEvent.setup()
  layoutList(list)
  await user.pointer([{ keys: '[MouseLeft>]', target, coords: { x: 20, y: fromY } }, { coords: { x: 20, y: toY } }])
  if (releaseOutside) {
    await user.pointer([{ target: document.body, coords: { x: 620, y: toY } }, '[/MouseLeft]'])
  } else {
    await user.pointer('[/MouseLeft]')
  }
  await dragClickGuardLifted()
  return user
}

function rowOrder(list: HTMLElement): string[] {
  return within(list)
    .getAllByRole('listitem')
    .map((row) => (row.textContent ?? '').replace('Position fixed', '').trim())
}

describe('ToolbarSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    resetToolbarPreferencesStore('alice')
    api.getToolbarPreferences.mockResolvedValue({ preferences: null })
    api.saveToolbarPreferences.mockImplementation(async (document) => ({ preferences: document }))
  })
  afterEach(async () => {
    window.localStorage.clear()
    await dragClickGuardLifted()
  })

  it('renders the top and floating columns without the internal Select action', async () => {
    render(<ToolbarSettings />)

    await loaded()
    expect(screen.getByRole('region', { name: 'Toolbars' })).toBeInTheDocument()
    expect(screen.queryByText('Saved')).not.toBeInTheDocument()
    expect(within(topList()).getAllByRole('listitem')).toHaveLength(7)
    expect(within(floatingList()).getAllByRole('listitem')).toHaveLength(8)
    expect(within(topList()).queryByText('Select')).not.toBeInTheDocument()
    expect(within(topList()).queryByRole('checkbox', { name: /Select/ })).not.toBeInTheDocument()
    expect(within(topList()).getByText('Highlight')).toBeInTheDocument()
    expect(checkbox(floatingList(), 'Show Copy in the floating toolbar').checked).toBe(true)
    expect(screen.getByRole('button', { name: 'Restore defaults' })).toBeEnabled()
  })

  it('reads saved preferences that contain Select and keeps it out of the list and preview', async () => {
    api.getToolbarPreferences.mockResolvedValue({
      preferences: { version: 1, top: ['highlight', 'select'], floating: [], hidden: [] },
    })
    render(<ToolbarSettings />)
    await loaded()
    expect(within(topList()).queryByText('Select')).not.toBeInTheDocument()
    expect(within(topList()).getByText('Highlight').closest('li')).not.toBeNull()
    expect(previewed('top')).toEqual(['highlight'])
  })

  it('keeps Full-text translation togglable while marking its title-row position fixed', async () => {
    const user = userEvent.setup()
    render(<ToolbarSettings />)
    await loaded()

    const fullTextRow = within(topList()).getByText('Full-text translation').closest('li')
    expect(fullTextRow).not.toBeNull()
    expect(within(fullTextRow as HTMLElement).getByText('Position fixed')).toBeInTheDocument()
    expect(within(topList()).queryByRole('button', { name: /Reorder/ })).not.toBeInTheDocument()
    const checkbox = within(topList()).getByRole('checkbox', {
      name: 'Show Full-text translation on the top toolbar',
    })
    expect(checkbox).toBeEnabled()

    await user.click(checkbox)
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))
    expect(api.saveToolbarPreferences.mock.calls[0][0].top).not.toContain('full-text-translation')
  })

  it('saves an unchecked action for one surface while keeping the other surface unchanged', async () => {
    const user = userEvent.setup()
    render(<ToolbarSettings />)
    await loaded()

    await user.click(checkbox(floatingList(), 'Show Copy in the floating toolbar'))
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))
    expect(api.saveToolbarPreferences).toHaveBeenLastCalledWith({
      version: 1,
      top: [...DEFAULT_TOOLBAR_PREFERENCES.top],
      floating: DEFAULT_TOOLBAR_PREFERENCES.floating.filter((id) => id !== 'copy'),
      hidden: [],
    })
    expect(checkbox(floatingList(), 'Show Copy in the floating toolbar').checked).toBe(false)
    expect(checkbox(topList(), 'Show Highlight on the top toolbar').checked).toBe(true)
    expect(checkbox(floatingList(), 'Show Highlight in the floating toolbar').checked).toBe(true)
    expect(await screen.findByText('Saved')).toBeInTheDocument()
  })

  it('reorders a whole row with the mouse and saves the new floating order', async () => {
    render(<ToolbarSettings />)
    await loaded()
    const copyLabel = within(floatingList()).getByText('Copy', { exact: true })
    await dragRow(floatingList(), copyLabel, 330, 22)

    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))
    const saved = api.saveToolbarPreferences.mock.calls[0][0]
    expect(saved.floating[0]).toBe('copy')
    await waitFor(() => expect(screen.getByText('Saved')).toBeInTheDocument())
  })

  it('reorders actions with Alt+Arrow Up/Down and announces the new position', async () => {
    const user = userEvent.setup()
    render(<ToolbarSettings />)
    await loaded()
    const copy = checkbox(floatingList(), 'Show Copy in the floating toolbar')
    copy.focus()
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}')

    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))
    const saved = api.saveToolbarPreferences.mock.calls[0][0]
    expect(saved.floating.slice(-2)).toEqual(['copy', 'format'])
    expect(screen.getByText('Moved Copy to position 7 of 8')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('Saved')).toBeInTheDocument())
  })

  it('moves a row after a 400ms touch hold and ignores a short touch', async () => {
    render(<ToolbarSettings />)
    await loaded()
    layoutList(floatingList())
    const label = within(floatingList()).getByText('Copy', { exact: true })
    const touch = (y: number) => ({ touches: [{ clientX: 20, clientY: y, identifier: 1, target: label }] })
    vi.useFakeTimers()
    fireEvent.touchStart(label, touch(330))
    act(() => vi.advanceTimersByTime(300))
    fireEvent.touchMove(label, touch(22))
    fireEvent.touchEnd(label, { changedTouches: [{ clientX: 20, clientY: 22, identifier: 1 }] })
    act(() => vi.advanceTimersByTime(100))
    expect(api.saveToolbarPreferences).not.toHaveBeenCalled()

    fireEvent.touchStart(label, touch(330))
    act(() => vi.advanceTimersByTime(400))
    fireEvent.touchMove(label, touch(22))
    fireEvent(floatingList(), new MouseEvent('pointerup', { bubbles: true, clientX: 20, clientY: 22 }))
    fireEvent.touchEnd(label, { changedTouches: [{ clientX: 20, clientY: 22, identifier: 1 }] })
    act(() => vi.advanceTimersByTime(100))
    vi.useRealTimers()

    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))
    expect(api.saveToolbarPreferences.mock.calls[0][0].floating[0]).toBe('copy')
  })

  it('keeps the switch, fixed rows and unchecked rows out of dragging', async () => {
    const user = userEvent.setup()
    render(<ToolbarSettings />)
    await loaded()
    layoutList(topList())

    const copySwitch = checkbox(floatingList(), 'Show Copy in the floating toolbar')
    fireEvent.mouseDown(copySwitch, { button: 0, clientX: 20, clientY: 330 })
    fireEvent.mouseMove(document, { clientX: 20, clientY: 22 })
    fireEvent.mouseUp(document, { clientX: 20, clientY: 22 })
    expect(api.saveToolbarPreferences).not.toHaveBeenCalled()

    const fixedLabel = within(topList()).getByText('Full-text translation', { exact: true })
    const fixedCheckbox = checkbox(topList(), 'Show Full-text translation on the top toolbar')
    fixedCheckbox.focus()
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}')
    await dragRow(topList(), fixedLabel, 286, 22)
    expect(api.saveToolbarPreferences).not.toHaveBeenCalled()
    expect(rowOrder(topList()).at(-1)).toContain('Full-text translation')

    await user.click(checkbox(topList(), 'Show Translate on the top toolbar'))
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))
    await screen.findByText('Saved')
    const translateLabel = within(topList()).getByText('Translate', { exact: true })
    await dragRow(topList(), translateLabel, 286, 22)
    expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1)
  })

  it('restores the default top and floating actions', async () => {
    api.getToolbarPreferences.mockResolvedValue({
      preferences: {
        version: 1,
        top: ['select', 'highlight'],
        floating: ['copy'],
        hidden: [],
      },
    })
    const user = userEvent.setup()
    render(<ToolbarSettings />)
    await waitFor(() => expect(checkbox(floatingList(), 'Show Highlight in the floating toolbar').disabled).toBe(false))
    expect(checkbox(floatingList(), 'Show Highlight in the floating toolbar').checked).toBe(false)
    expect(checkbox(topList(), 'Show Vibe Study on the top toolbar').checked).toBe(false)

    await user.click(screen.getByRole('button', { name: 'Restore defaults' }))
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))
    expect(api.saveToolbarPreferences).toHaveBeenLastCalledWith({
      version: 1,
      top: [...DEFAULT_TOOLBAR_PREFERENCES.top],
      floating: [...DEFAULT_TOOLBAR_PREFERENCES.floating],
      hidden: [],
    })
    expect(checkbox(floatingList(), 'Show Highlight in the floating toolbar').checked).toBe(true)
    expect(checkbox(topList(), 'Show Vibe Study on the top toolbar').checked).toBe(true)
    expect(within(topList()).queryByText('Select')).not.toBeInTheDocument()
  })

  it('moves unchecked rows to the end and matches a reload', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<ToolbarSettings />)
    await loaded()
    await user.click(checkbox(topList(), 'Show Translate on the top toolbar'))
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))
    await user.click(checkbox(topList(), 'Show Highlight on the top toolbar'))
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(2))
    await screen.findByText('Saved')
    const beforeReload = rowOrder(topList())
    expect(beforeReload.slice(-2)).toEqual(['Translate', 'Highlight'])

    const savedDocument = api.saveToolbarPreferences.mock.calls.at(-1)?.[0]
    unmount()
    window.localStorage.clear()
    resetToolbarPreferencesStore('alice')
    api.getToolbarPreferences.mockResolvedValue({ preferences: savedDocument })
    render(<ToolbarSettings />)
    await loaded()
    expect(checkbox(topList(), 'Show Translate on the top toolbar').checked).toBe(false)
    expect(checkbox(topList(), 'Show Highlight on the top toolbar').checked).toBe(false)
    expect(rowOrder(topList())).toEqual(beforeReload)
  })

  it.each(['load', 'save'])('localizes the accessible description after a failed %s', async (action) => {
    setTestLanguage('zh')
    const request = action === 'load' ? api.getToolbarPreferences : api.saveToolbarPreferences
    request.mockRejectedValueOnce(new Error('Toolbar preferences are temporarily unavailable'))
    const user = userEvent.setup()
    render(<ToolbarSettings />)
    if (action === 'save') {
      await waitFor(() => expect(screen.getByRole('button', { name: '恢复默认' })).toBeEnabled())
      await user.click(screen.getByRole('checkbox', { name: '在浮动工具栏显示 复制' }))
    }
    expect(await screen.findByRole('alert')).toHaveAttribute(
      'aria-description',
      '工具栏偏好设置暂时不可用。请稍后重试。',
    )
  })

  it('keeps the edited rows after a failed save and retries the same preferences', async () => {
    api.saveToolbarPreferences
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(async (document) => ({ preferences: document }))
    const user = userEvent.setup()
    render(<ToolbarSettings />)
    await loaded()

    await user.click(checkbox(floatingList(), 'Show Copy in the floating toolbar'))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Changes not saved')
    expect(checkbox(floatingList(), 'Show Copy in the floating toolbar').checked).toBe(false)

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(2))
    expect(api.saveToolbarPreferences.mock.calls[1][0].floating).not.toContain('copy')
    expect(await screen.findByText('Saved')).toBeInTheDocument()
    expect(checkbox(floatingList(), 'Show Copy in the floating toolbar').checked).toBe(false)
  })

  it('disables the controls when loading fails and reloads them through Retry', async () => {
    api.getToolbarPreferences.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ preferences: null })
    const user = userEvent.setup()
    render(<ToolbarSettings />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Toolbar preferences are unavailable')
    expect(alert).toHaveAttribute('aria-description', 'offline')
    expect(checkbox(floatingList(), 'Show Copy in the floating toolbar')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Restore defaults' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(api.getToolbarPreferences).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(checkbox(floatingList(), 'Show Copy in the floating toolbar')).toBeEnabled())
    expect(checkbox(floatingList(), 'Show Copy in the floating toolbar').checked).toBe(true)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('hides its controls while the reading group is inactive', async () => {
    render(<ToolbarSettings active={false} />)
    await waitFor(() => expect(api.getToolbarPreferences).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('heading', { name: 'Toolbars' })).not.toBeInTheDocument()
  })

  it('keeps one column toggled when both columns were hidden by the legacy hidden list', async () => {
    api.getToolbarPreferences.mockResolvedValue({
      preferences: {
        version: 1,
        top: ['select'],
        floating: [],
        hidden: ['highlight'],
      },
    })
    const user = userEvent.setup()
    render(<ToolbarSettings />)
    await waitFor(() => expect(checkbox(topList(), 'Show Highlight on the top toolbar').disabled).toBe(false))
    const topHighlight = checkbox(topList(), 'Show Highlight on the top toolbar')
    const floatingHighlight = checkbox(floatingList(), 'Show Highlight in the floating toolbar')
    expect(topHighlight.checked).toBe(false)
    expect(floatingHighlight.checked).toBe(false)

    await user.click(topHighlight)
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))
    expect(api.saveToolbarPreferences).toHaveBeenLastCalledWith(
      expect.objectContaining({
        top: expect.arrayContaining(['highlight']),
        floating: [],
        hidden: [],
      }),
    )
    expect(topHighlight.checked).toBe(true)
    expect(floatingHighlight.checked).toBe(false)
  })

  it('keeps the order and skips saving at the list edges', async () => {
    const user = userEvent.setup()
    render(<ToolbarSettings />)
    await loaded()
    layoutList(floatingList())
    const first = checkbox(floatingList(), 'Show Highlight in the floating toolbar')
    first.focus()
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}')
    const last = checkbox(floatingList(), 'Show Copy in the floating toolbar')
    last.focus()
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}')
    expect(rowOrder(floatingList()).at(0)).toContain('Highlight')
    expect(rowOrder(floatingList()).at(-1)).toContain('Copy')
    expect(api.saveToolbarPreferences).not.toHaveBeenCalled()
  })

  it('keeps the order and skips saving when a pointer drag is released outside the list', async () => {
    render(<ToolbarSettings />)
    await loaded()
    const label = within(floatingList()).getByText('Copy', { exact: true })
    await dragRow(floatingList(), label, 330, 22, true)
    expect(rowOrder(floatingList()).at(-1)).toContain('Copy')
    expect(api.saveToolbarPreferences).not.toHaveBeenCalled()
  })

  it('keeps an unsaved failed change and Retry after leaving and returning to the settings page', async () => {
    api.saveToolbarPreferences
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(async (document) => ({ preferences: document }))
    const user = userEvent.setup()
    const { unmount } = render(<ToolbarSettings />)
    await loaded()
    await user.click(checkbox(floatingList(), 'Show Copy in the floating toolbar'))
    await screen.findByText('Changes not saved')
    expect(checkbox(floatingList(), 'Show Copy in the floating toolbar').checked).toBe(false)
    unmount()

    render(<ToolbarSettings />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Changes not saved'))
    expect(checkbox(floatingList(), 'Show Copy in the floating toolbar').checked).toBe(false)
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('Saved')).toBeInTheDocument()
  })

  it('draws the checked actions in order and follows each change', async () => {
    const user = userEvent.setup()
    render(<ToolbarSettings />)
    await loaded()
    expect(previewed('top')).toEqual(visibleTopDefaults)
    expect(previewed('floating')).toEqual([...DEFAULT_TOOLBAR_PREFERENCES.floating])
    for (const surface of ['top', 'floating'] as const) {
      expect(preview(surface)).toHaveAttribute('aria-hidden', 'true')
      expect(preview(surface).querySelectorAll('button, a, input, [tabindex]')).toHaveLength(0)
    }

    await user.click(checkbox(floatingList(), 'Show Copy in the floating toolbar'))
    expect(previewed('floating')).not.toContain('copy')
    expect(previewed('top')).toEqual(visibleTopDefaults)

    layoutList(floatingList())
    checkbox(floatingList(), 'Show Format in the floating toolbar').focus()
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}')
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(2))
    expect(previewed('floating')).toEqual(api.saveToolbarPreferences.mock.calls[1][0].floating)
  })

  it('draws an action with a fixed position after the tool group', async () => {
    api.getToolbarPreferences.mockResolvedValue({
      preferences: { version: 1, top: ['full-text-translation', 'select'], floating: [], hidden: [] },
    })
    render(<ToolbarSettings />)
    await loaded()
    expect(previewed('top')).toEqual(['full-text-translation'])
    expect(previewed('floating')).toEqual([])
  })

  it('shows Saved only after a change made during this visit', async () => {
    const user = userEvent.setup()
    render(<ToolbarSettings />)
    await loaded()
    expect(screen.queryByText('Saved')).not.toBeInTheDocument()

    await user.click(checkbox(floatingList(), 'Show Copy in the floating toolbar'))
    expect((await screen.findByText('Saved')).getAttribute('role')).toBe('status')
  })

  it('shows the loaded preferences on every commit once the controls are enabled', async () => {
    api.getToolbarPreferences.mockResolvedValue({
      preferences: {
        version: 1,
        top: ['select', 'highlight'],
        floating: ['copy'],
        hidden: [],
      },
    })
    const commits: Array<{ enabled: boolean; checked: boolean }> = []
    render(
      <Profiler
        id="toolbar-settings"
        onRender={() => {
          const highlight = screen.queryByRole('checkbox', {
            name: 'Show Highlight in the floating toolbar',
          }) as HTMLInputElement | null
          if (!highlight) return
          commits.push({
            enabled: !highlight.disabled,
            checked: highlight.checked,
          })
        }}
      >
        <ToolbarSettings />
      </Profiler>,
    )

    await loaded()
    expect(commits.filter((commit) => commit.enabled).length).toBeGreaterThan(0)
    expect(commits.filter((commit) => commit.enabled).every((commit) => commit.checked === false)).toBe(true)
  })
})
