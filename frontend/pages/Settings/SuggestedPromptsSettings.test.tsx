import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getSuggestedPrompts: vi.fn(),
  saveSuggestedPrompts: vi.fn(),
}))

const notifications = vi.hoisted(() => ({
  notifySuccess: vi.fn(),
  notifyInfo: vi.fn(),
}))

vi.mock('../../services/api', () => ({ apiService: api }))
vi.mock('@/components/NotificationSystem', () => ({
  useTaskNotifications: () => notifications,
}))
vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

import { resetSuggestedPromptsStore, setSuggestedPromptsUser } from '../../hooks/useSuggestedPrompts'
import { SuggestedPromptsSettings } from './SuggestedPromptsSettings'

const loaded = () => waitFor(() => expect(screen.getByRole('switch', { name: 'Suggest from chapters' })).toBeEnabled())

function serverPrompts(fromChapters: boolean, texts: string[]) {
  return {
    base_version: 5,
    preferences: {
      version: 1,
      from_chapters: fromChapters,
      prompts: texts.map((text, index) => ({ id: `q${index + 1}`, text })),
    },
  }
}

function editQuestion(original: string, text: string) {
  fireEvent.click(screen.getByRole('button', { name: original }))
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: text } })
  fireEvent.keyDown(input, { key: 'Enter' })
}

const stale = Object.assign(new Error('stale'), { statusCode: 409 })
const unavailable = Object.assign(new Error('unavailable'), { statusCode: 503 })

describe('SuggestedPromptsSettings', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    resetSuggestedPromptsStore('alice')
    api.getSuggestedPrompts.mockResolvedValue({ preferences: null, base_version: 0 })
    api.saveSuggestedPrompts.mockImplementation(async ({ base_version, ...preferences }) => ({ preferences, base_version: base_version + 1 }))
  })

  it('shows the chapter switch, its cost note and the custom list', async () => {
    api.getSuggestedPrompts.mockResolvedValue(serverPrompts(true, ['Summarize this note']))
    render(<SuggestedPromptsSettings />)
    await loaded()

    const toggle = screen.getByRole('switch', { name: 'Suggest from chapters' })
    expect(toggle).toBeChecked()
    expect(toggle).toHaveAccessibleDescription(
      'Built from chapter headings in your browser; no model call and no cost.',
    )
    expect(screen.getByRole('button', { name: 'Summarize this note' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore defaults' })).toBeEnabled()
    expect(screen.getByRole('list', { name: 'Suggest from chapters' })).toBeInTheDocument()
  })

  it('adds, edits and deletes questions, refuses blank text, and undoes a deletion', async () => {
    const user = userEvent.setup()
    render(<SuggestedPromptsSettings />)
    await loaded()

    await user.click(screen.getByRole('button', { name: 'Add a question' }))
    const blankInput = screen.getByRole('textbox', { name: 'Suggested question' })
    await user.type(blankInput, '   ')
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('textbox', { name: 'Suggested question' })).not.toBeInTheDocument()
    expect(api.saveSuggestedPrompts).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Add a question' }))
    await user.type(screen.getByRole('textbox', { name: 'Suggested question' }), 'My question')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(1))
    const added = api.saveSuggestedPrompts.mock.calls[0][0]
    expect(added.prompts).toEqual([{ id: expect.any(String), text: 'My question' }])
    expect(await screen.findByRole('button', { name: 'My question' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'My question' }))
    const editInput = screen.getByRole('textbox', { name: 'Suggested question' })
    expect(editInput).toHaveValue('My question')
    await user.clear(editInput)
    await user.type(editInput, 'Edited question')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(2))
    expect(api.saveSuggestedPrompts.mock.calls[1][0].prompts).toEqual([
      { id: added.prompts[0].id, text: 'Edited question' },
    ])
    expect(await screen.findByRole('button', { name: 'Edited question' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Delete suggested question: Edited question' }))
    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(3))
    expect(api.saveSuggestedPrompts.mock.calls[2][0].prompts).toEqual([])
    expect(notifications.notifySuccess).toHaveBeenLastCalledWith(
      'Suggested question deleted',
      '',
      true,
      expect.objectContaining({ label: 'Undo' }),
    )
    const action = notifications.notifySuccess.mock.calls.at(-1)![3] as { onClick: () => void }
    act(() => action.onClick())
    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(4))
    expect(api.saveSuggestedPrompts.mock.calls[3][0].prompts).toEqual([
      { id: added.prompts[0].id, text: 'Edited question' },
    ])
  })

  it('keeps both versions next to each other when two tabs edit the same question', async () => {
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(true, ['Original', 'Next']))
      .mockResolvedValueOnce({ ...serverPrompts(true, ['A version', 'Next']), base_version: 6 })
    api.saveSuggestedPrompts.mockRejectedValueOnce(stale)
    render(<SuggestedPromptsSettings />)
    await loaded()
    editQuestion('Original', 'B version')

    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(2))
    const saved = api.saveSuggestedPrompts.mock.calls[1][0]
    expect(saved).toMatchObject({
      base_version: 6,
      prompts: [{ id: 'q1', text: 'A version' }, { id: expect.any(String), text: 'B version' }, { id: 'q2', text: 'Next' }],
    })
    expect(saved.prompts[1].id).not.toBe('q1')
    expect(screen.getByRole('button', { name: 'A version' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'B version' })).toBeVisible()
  })

  it('retires the retry after a new edit succeeds on the same question following a 503', async () => {
    api.getSuggestedPrompts.mockResolvedValue(serverPrompts(true, ['Original']))
    api.saveSuggestedPrompts.mockRejectedValueOnce(unavailable)
    render(<SuggestedPromptsSettings />)
    await loaded()
    editQuestion('Original', 'failed version')
    await screen.findByRole('button', { name: 'Retry' })
    editQuestion('Original', 'latest saved')
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())

    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.queryByText('Changes not saved')).toBeNull()
    expect(screen.getByRole('button', { name: 'latest saved' })).toBeVisible()
    expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(2)
  })

  it('retries only the other failed edit after the first question is saved again', async () => {
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(true, ['Original', 'Other']))
      .mockResolvedValueOnce({ ...serverPrompts(true, ['latest saved', 'Other']), base_version: 6 })
    api.saveSuggestedPrompts.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable)
    render(<SuggestedPromptsSettings />)
    await loaded()
    editQuestion('Original', 'failed version')
    await screen.findByRole('button', { name: 'Retry' })
    editQuestion('Other', 'retry me')
    await screen.findByRole('button', { name: 'Retry' })
    editQuestion('Original', 'latest saved')
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(4))
    expect(api.saveSuggestedPrompts.mock.calls[3][0].prompts).toEqual([
      { id: 'q1', text: 'latest saved' }, { id: 'q2', text: 'retry me' },
    ])
  })

  it.each([
    { mode: 'delete', failure: new TypeError('Failed to fetch') },
    { mode: 'reset', failure: new TypeError('Failed to fetch') },
    { mode: 'off', failure: new TypeError('Failed to fetch') },
    { mode: 'delete', failure: Object.assign(new Error('Bad Gateway'), { statusCode: 502 }) },
    { mode: 'delete', failure: Object.assign(new Error('Gateway Timeout'), { statusCode: 504 }) },
  ])('recovers one undo after losing the response to $mode with $failure', async ({ mode, failure }) => {
    const original = serverPrompts(mode !== 'reset', ['Original', 'Next'])
    let stored = original
    api.getSuggestedPrompts.mockImplementation(async () => stored)
    api.saveSuggestedPrompts.mockImplementationOnce(async ({ base_version, ...preferences }) => {
      stored = { base_version: base_version + 1, preferences }
      throw failure
    })
    render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(mode === 'off' ? screen.getByRole('switch') : screen.getByRole('button', {
      name: mode === 'reset' ? 'Restore defaults' : 'Delete suggested question: Original',
    }))
    await screen.findByRole('alert')
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
    if (mode === 'off') {
      api.getSuggestedPrompts.mockRejectedValueOnce(unavailable)
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await screen.findByRole('alert')
      expect(notifications.notifySuccess).not.toHaveBeenCalled()
    }
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(1)
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(1)
    await act(async () => notifications.notifySuccess.mock.calls[0][3].onClick())
    expect(api.saveSuggestedPrompts.mock.calls[1][0]).toEqual({ ...original.preferences, base_version: 6 })
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(1)
  })

  it.each([
    { failure: unavailable, revision: 6, remaining: 'Next' },
    { failure: new TypeError('offline'), revision: 7, remaining: 'Next' },
    { failure: new TypeError('offline'), revision: 6, remaining: 'Edited elsewhere' },
  ])('skips undo for a remote deletion after $failure at revision $revision with $remaining', async ({
    failure, revision, remaining,
  }) => {
    const original = serverPrompts(true, ['Original', 'Next'])
    api.getSuggestedPrompts.mockResolvedValueOnce(original).mockResolvedValueOnce({
      base_version: revision,
      preferences: { ...original.preferences, prompts: [{ id: 'q2', text: remaining }] },
    })
    api.saveSuggestedPrompts.mockRejectedValueOnce(failure)
    render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Delete suggested question: Original' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(screen.getByRole('button', { name: remaining })).toBeVisible()
    expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(1)
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
  })

  it.each([
    { deleted: ['First', 'Second'], undo: [0, 1] },
    { deleted: ['First', 'Second'], undo: [1, 0] },
    { deleted: ['Second', 'Third', 'First'], undo: [0, 2, 1] },
    { deleted: ['First', 'Second', 'Third'], undo: [1, 0, 2] },
  ])('restores the original order after deleting $deleted and undoing $undo', async ({ deleted, undo }) => {
    const original = serverPrompts(true, ['First', 'Second', 'Third'])
    api.getSuggestedPrompts.mockResolvedValue(original)
    render(<SuggestedPromptsSettings />)
    await loaded()
    for (const question of deleted) {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Delete suggested question: ' + question }))
      })
    }
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(deleted.length)
    for (const index of undo) {
      await act(async () => notifications.notifySuccess.mock.calls[index][3].onClick())
    }
    expect(api.saveSuggestedPrompts.mock.calls.at(-1)![0]).toMatchObject(original.preferences)
  })

  it('offers one undo after retrying a failed deletion on returning to settings', async () => {
    const original = serverPrompts(true, ['First', 'Original', 'Next'])
    api.getSuggestedPrompts.mockResolvedValue(original)
    api.saveSuggestedPrompts.mockRejectedValueOnce(unavailable)
    const view = render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Delete suggested question: Original' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to save suggested questions.')
    expect(screen.getByRole('button', { name: 'Original' })).toBeVisible()
    expect(notifications.notifySuccess).not.toHaveBeenCalled()

    view.unmount()
    render(<SuggestedPromptsSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(screen.queryByRole('button', { name: 'Original' })).toBeNull()
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(1)
    expect(notifications.notifySuccess.mock.calls[0][0]).toBe('Suggested question deleted')
    await act(async () => notifications.notifySuccess.mock.calls[0][3].onClick())
    expect(api.saveSuggestedPrompts.mock.calls[2][0].prompts).toEqual(original.preferences.prompts)
  })

  it('undoes only effective deletions in a retry after an edit supersedes one of them', async () => {
    const latest = serverPrompts(true, ['First', 'Edited', 'Third', 'Last'])
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(true, ['First', 'Second', 'Third', 'Last']))
      .mockResolvedValue({ ...latest, base_version: 6 })
    render(<SuggestedPromptsSettings />)
    await loaded()
    for (const question of ['First', 'Second', 'Third']) {
      api.saveSuggestedPrompts.mockRejectedValueOnce(unavailable)
      fireEvent.click(screen.getByRole('button', { name: 'Delete suggested question: ' + question }))
      await screen.findByRole('alert')
    }
    editQuestion('Second', 'Edited')
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(api.saveSuggestedPrompts.mock.calls[4][0].prompts).toEqual([
      { id: 'q2', text: 'Edited' }, { id: 'q4', text: 'Last' },
    ])
    expect(notifications.notifyInfo).not.toHaveBeenCalled()
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(1)
    await act(async () => notifications.notifySuccess.mock.calls[0][3].onClick())
    expect(api.saveSuggestedPrompts.mock.calls[5][0].prompts).toEqual(latest.preferences.prompts)
  })

  it('restores the questions and chapter switch only after a failed reset succeeds on retry', async () => {
    const original = serverPrompts(false, ['First', 'Second'])
    api.getSuggestedPrompts.mockResolvedValue(original)
    api.saveSuggestedPrompts.mockRejectedValueOnce(unavailable)
    render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Restore defaults' }))
    await screen.findByRole('alert')
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(1)
    expect(notifications.notifySuccess.mock.calls[0][0]).toBe('Restored defaults')
    await act(async () => notifications.notifySuccess.mock.calls[0][3].onClick())
    expect(api.saveSuggestedPrompts.mock.calls[2][0]).toMatchObject(original.preferences)
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(1)
  })

  it('undoes a queued deletion at the position confirmed after replay', async () => {
    const original = serverPrompts(true, ['First', 'Second'])
    const remote = [{ id: 'extra', text: 'Extra' }, ...original.preferences.prompts]
    api.getSuggestedPrompts.mockResolvedValueOnce(original)
      .mockResolvedValueOnce({ base_version: 7, preferences: { ...original.preferences, prompts: remote } })
    api.saveSuggestedPrompts.mockRejectedValueOnce(stale)
    render(<SuggestedPromptsSettings />)
    await loaded()
    editQuestion('First', 'Edited')
    fireEvent.click(screen.getByRole('button', { name: 'Delete suggested question: Second' }))
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(1)
    await act(async () => notifications.notifySuccess.mock.calls[0][3].onClick())
    expect(api.saveSuggestedPrompts.mock.calls[3][0].prompts).toEqual([
      remote[0], { id: 'q1', text: 'Edited' }, remote[2],
    ])
  })

  it('skips undo when an unsaved addition and its queued deletion cancel each other on retry', async () => {
    api.saveSuggestedPrompts.mockRejectedValueOnce(unavailable)
    render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Add a question' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Temporary' } })
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: 'Delete suggested question: Temporary' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(1)
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
  })

  it('skips undo when another tab already deleted the question', async () => {
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(true, ['Original']))
      .mockResolvedValueOnce({ ...serverPrompts(true, []), base_version: 6 })
    api.saveSuggestedPrompts.mockRejectedValueOnce(stale)
    render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Delete suggested question: Original' }))
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(1)
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
    expect(notifications.notifyInfo).not.toHaveBeenCalled()
  })

  it('shows the remote edit when a deletion conflicts with it', async () => {
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(true, ['Original']))
      .mockResolvedValueOnce({ ...serverPrompts(true, ['Remote']), base_version: 6 })
    api.saveSuggestedPrompts.mockRejectedValueOnce(stale)
    render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Delete suggested question: Original' }))

    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(screen.getByRole('button', { name: 'Remote' })).toBeVisible()
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
    expect(notifications.notifyInfo).toHaveBeenCalledTimes(1)
    expect(notifications.notifyInfo.mock.calls[0][0]).toContain('changed elsewhere')
    fireEvent.click(screen.getByRole('button', { name: 'Delete suggested question: Remote' }))
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(api.saveSuggestedPrompts.mock.calls[1][0].prompts).toEqual([])
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(1)
  })

  it('undoes just the switch when a remote edit prevents the reset from deleting the question', async () => {
    const remote = serverPrompts(false, ['Remote'])
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(false, ['Original']))
      .mockResolvedValueOnce({ ...remote, base_version: 6 })
    api.saveSuggestedPrompts.mockRejectedValueOnce(stale)
    render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Restore defaults' }))
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(screen.getByRole('switch')).toBeChecked()
    expect(screen.getByRole('button', { name: 'Remote' })).toBeVisible()
    expect(notifications.notifyInfo).toHaveBeenCalledTimes(1)
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(1)
    expect(notifications.notifySuccess.mock.calls[0][0]).toBe('Saved')
    await act(async () => notifications.notifySuccess.mock.calls[0][3].onClick())
    expect(api.saveSuggestedPrompts.mock.calls[2][0]).toMatchObject(remote.preferences)
  })

  it('keeps the local conflict copy for retry when all 20 slots are taken', async () => {
    const full = Array.from({ length: 20 }, (_, index) => 'Remote ' + (index + 1))
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(true, ['Original']))
      .mockResolvedValueOnce({ ...serverPrompts(true, full), base_version: 6 })
      .mockResolvedValueOnce({ ...serverPrompts(true, full.slice(0, 19)), base_version: 7 })
    api.saveSuggestedPrompts.mockRejectedValueOnce(stale)
    render(<SuggestedPromptsSettings />)
    await loaded()
    editQuestion('Original', 'Mine')

    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(1)
    expect(screen.getByText('You can keep up to 20 suggested questions.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Remote 1' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Remote 20' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(2))
    expect(api.saveSuggestedPrompts.mock.calls[1][0].prompts.map((p: { text: string }) => p.text))
      .toEqual(['Remote 1', 'Mine', ...full.slice(1, 19)])
  })

  it('keeps a single question when both tabs made the same edit', async () => {
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(true, ['Original']))
      .mockResolvedValueOnce({ ...serverPrompts(true, ['Same']), base_version: 6 })
    api.saveSuggestedPrompts.mockRejectedValueOnce(stale)
    render(<SuggestedPromptsSettings />)
    await loaded()
    editQuestion('Original', 'Same')

    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(screen.getAllByRole('button', { name: 'Same' })).toHaveLength(1)
  })

  it('keeps consecutive edits on the local copy when the first save conflicts', async () => {
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(true, ['Original']))
      .mockResolvedValueOnce({ ...serverPrompts(true, ['Remote']), base_version: 6 })
    api.saveSuggestedPrompts.mockRejectedValueOnce(stale)
    render(<SuggestedPromptsSettings />)
    await loaded()
    editQuestion('Original', 'First')
    editQuestion('First', 'Second')
    editQuestion('Second', 'Last')

    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    const copyId = api.saveSuggestedPrompts.mock.calls[1][0].prompts[1]?.id
    expect(api.saveSuggestedPrompts.mock.calls.at(-1)![0].prompts).toEqual([
      { id: 'q1', text: 'Remote' }, { id: copyId, text: 'Last' },
    ])
  })

  it('follows the local copy when the first conflict resolves during the next edit', async () => {
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(true, ['Original']))
      .mockResolvedValueOnce({ ...serverPrompts(true, ['Remote']), base_version: 6 })
    api.saveSuggestedPrompts.mockRejectedValueOnce(stale)
    render(<SuggestedPromptsSettings />)
    await loaded()
    editQuestion('Original', 'First')
    fireEvent.click(screen.getByRole('button', { name: 'First' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Last' } })
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    expect(api.saveSuggestedPrompts.mock.calls.at(-1)![0].prompts).toEqual([
      { id: 'q1', text: 'Remote' }, { id: api.saveSuggestedPrompts.mock.calls[1][0].prompts[1].id, text: 'Last' },
    ])
  })

  it('compares with the text at edit start when another save refreshes the list during typing', async () => {
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(true, ['Original']))
      .mockResolvedValueOnce({ ...serverPrompts(true, ['Remote']), base_version: 6 })
    api.saveSuggestedPrompts.mockRejectedValueOnce(stale)
    render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Original' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Mine' } })
    fireEvent.click(screen.getByRole('switch'))
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    await waitFor(() => expect(screen.queryByText('Saving')).toBeNull())

    expect(api.saveSuggestedPrompts.mock.calls.at(-1)![0]).toMatchObject({
      from_chapters: false,
      prompts: [{ id: 'q1', text: 'Remote' }, { id: expect.any(String), text: 'Mine' }],
    })
  })

  it('keeps the edited text when another tab deleted the original and added a different question', async () => {
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(true, ['Original'])).mockResolvedValueOnce({
      base_version: 9,
      preferences: { version: 1, from_chapters: false, prompts: [{ id: 'other', text: 'Remote' }] },
    })
    api.saveSuggestedPrompts.mockRejectedValueOnce(Object.assign(new Error('stale'), { statusCode: 409 }))
    render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Original' }))
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Edited' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(2))
    expect(api.saveSuggestedPrompts.mock.calls[1][0]).toEqual({
      base_version: 9, version: 1, from_chapters: false,
      prompts: [{ id: 'other', text: 'Remote' }, { id: 'q1', text: 'Edited' }],
    })
  })

  it('keeps all 20 remote questions and can retry the addition when space is available', async () => {
    const full = Array.from({ length: 20 }, (_, index) => 'Remote ' + (index + 1))
    api.getSuggestedPrompts.mockResolvedValueOnce({ preferences: null, base_version: 0 })
      .mockResolvedValueOnce(serverPrompts(true, full))
      .mockResolvedValueOnce({ ...serverPrompts(true, full.slice(0, 19)), base_version: 6 })
    api.saveSuggestedPrompts.mockRejectedValueOnce(Object.assign(new Error('stale'), { statusCode: 409 }))
    render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Add a question' }))
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Mine' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(await screen.findByText('You can keep up to 20 suggested questions.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remote 20' })).toBeInTheDocument()
    expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(2))
    const retry = api.saveSuggestedPrompts.mock.calls[1][0]
    expect(retry.base_version).toBe(6)
    expect(retry.prompts).toHaveLength(20)
    expect(retry.prompts[19]).toEqual(api.saveSuggestedPrompts.mock.calls[0][0].prompts[0])
  })

  it('does not submit an edit while an IME composition is active', async () => {
    render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Add a question' }))
    const input = screen.getByRole('textbox', { name: 'Suggested question' })
    fireEvent.change(input, { target: { value: '草稿' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(screen.getByRole('textbox', { name: 'Suggested question' })).toBeInTheDocument()
    expect(api.saveSuggestedPrompts).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(1))
    expect(api.saveSuggestedPrompts.mock.calls[0][0].prompts[0].text).toBe('草稿')
  })

  it('moves a row with Alt+Arrow and saves the new order', async () => {
    const user = userEvent.setup()
    api.getSuggestedPrompts.mockResolvedValue(serverPrompts(true, ['First', 'Second', 'Third']))
    render(<SuggestedPromptsSettings />)
    await loaded()

    const first = await screen.findByRole('button', { name: 'First' })
    first.focus()
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}')
    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(1))
    expect(api.saveSuggestedPrompts.mock.calls[0][0].prompts.map((p: { text: string }) => p.text)).toEqual([
      'Second',
      'First',
      'Third',
    ])
    const second = await screen.findByRole('button', { name: 'Second' })
    second.focus()
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}')
    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(1))
    expect(api.saveSuggestedPrompts.mock.calls[0][0].prompts.map((p: { text: string }) => p.text)).toEqual([
      'Second',
      'First',
      'Third',
    ])
  })

  it('replays a move and a deletion by id while retaining remote text and additions', async () => {
    const user = userEvent.setup()
    const remote = { id: 'remote', text: 'Remote' }
    const first = { id: 'q1', text: 'First edited elsewhere' }
    const second = { id: 'q2', text: 'Second' }
    const extra = { id: 'extra', text: 'Extra' }
    api.getSuggestedPrompts
      .mockResolvedValueOnce(serverPrompts(true, ['First', 'Second']))
      .mockResolvedValueOnce({
        base_version: 7,
        preferences: { version: 1, from_chapters: false, prompts: [second, remote, first] },
      })
      .mockResolvedValueOnce({
        base_version: 9,
        preferences: { version: 1, from_chapters: false, prompts: [extra, second, first, remote] },
      })
    const conflict = Object.assign(new Error('stale'), { statusCode: 409 })
    api.saveSuggestedPrompts.mockRejectedValueOnce(conflict)
    render(<SuggestedPromptsSettings />)
    await loaded()
    screen.getByRole('button', { name: 'First' }).focus()
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}')
    await screen.findByRole('button', { name: first.text })
    expect(api.saveSuggestedPrompts.mock.calls[1][0]).toMatchObject({
      base_version: 7, from_chapters: false, prompts: [second, first, remote],
    })
    api.saveSuggestedPrompts.mockRejectedValueOnce(conflict)
    await user.click(screen.getByRole('button', { name: 'Delete suggested question: Second' }))
    await screen.findByRole('button', { name: extra.text })
    expect(api.saveSuggestedPrompts.mock.calls[3][0]).toMatchObject({
      base_version: 9, from_chapters: false, prompts: [extra, first, remote],
    })
  })

  it('disables adding at 20 questions and explains the limit', async () => {
    const texts = Array.from({ length: 20 }, (_, index) => `Question ${index + 1}`)
    api.getSuggestedPrompts.mockResolvedValue(serverPrompts(true, texts))
    render(<SuggestedPromptsSettings />)
    await loaded()

    expect(await screen.findByRole('button', { name: 'Question 20' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add a question' })).toBeDisabled()
    expect(screen.getByText('You can keep up to 20 suggested questions.')).toBeInTheDocument()
  })

  it('restores defaults and can undo it', async () => {
    const user = userEvent.setup()
    api.getSuggestedPrompts.mockResolvedValue(serverPrompts(false, ['First']))
    render(<SuggestedPromptsSettings />)
    await loaded()

    await user.click(screen.getByRole('button', { name: 'Restore defaults' }))
    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(1))
    expect(api.saveSuggestedPrompts.mock.calls[0][0]).toEqual({
      base_version: 5,
      version: 1,
      from_chapters: true,
      prompts: [],
    })
    expect(notifications.notifySuccess).toHaveBeenLastCalledWith(
      'Restored defaults',
      '',
      true,
      expect.objectContaining({ label: 'Undo' }),
    )
    const action = notifications.notifySuccess.mock.calls.at(-1)![3] as { onClick: () => void }
    act(() => action.onClick())
    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(2))
    expect(api.saveSuggestedPrompts.mock.calls[1][0]).toMatchObject({
      from_chapters: false,
      prompts: [{ id: 'q1', text: 'First' }],
    })
  })

  it('leaves drafts and undo actions with the account that made them', async () => {
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(false, ['Alice']))
    render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Restore defaults' }))
    await waitFor(() => expect(screen.queryByText('Saving')).not.toBeInTheDocument())
    const undo = notifications.notifySuccess.mock.calls.at(-1)![3] as { onClick: () => void }
    fireEvent.click(screen.getByRole('button', { name: 'Add a question' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Alice draft' } })
    act(() => setSuggestedPromptsUser('bob'))
    await loaded()

    await act(async () => undo.onClick())
    expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Alice' })).not.toBeInTheDocument()
  })

  it('keeps unseen additions across restore defaults and undo', async () => {
    const remote = { id: 'remote', text: 'Remote' }
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(false, ['First'])).mockResolvedValueOnce({
      base_version: 8,
      preferences: { version: 1, from_chapters: false, prompts: [{ id: 'q1', text: 'First' }, remote] },
    })
    api.saveSuggestedPrompts.mockRejectedValueOnce(Object.assign(new Error('stale'), { statusCode: 409 }))
    render(<SuggestedPromptsSettings />)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Restore defaults' }))
    await screen.findByRole('button', { name: 'Remote' })
    expect(api.saveSuggestedPrompts.mock.calls[1][0].prompts).toEqual([remote])
    const undo = notifications.notifySuccess.mock.calls.at(-1)![3] as { onClick: () => void }
    await act(async () => undo.onClick())
    expect(api.saveSuggestedPrompts.mock.calls[2][0].prompts).toEqual([{ id: 'q1', text: 'First' }, remote])
  })

  it('disables edits after a failed read and retries loading', async () => {
    const user = userEvent.setup()
    api.getSuggestedPrompts.mockRejectedValueOnce(new Error('offline'))
    api.getSuggestedPrompts.mockResolvedValueOnce(serverPrompts(false, ['Loaded']))
    render(<SuggestedPromptsSettings />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Suggested question preferences are unavailable')
    expect(screen.getByRole('switch', { name: 'Suggest from chapters' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Add a question' })).toBeDisabled()
    expect(api.saveSuggestedPrompts).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await loaded()
    expect(await screen.findByRole('button', { name: 'Loaded' })).toBeInTheDocument()
  })

  it('rolls back a failed save, explains why, and retries the change', async () => {
    const user = userEvent.setup()
    api.getSuggestedPrompts.mockResolvedValue(serverPrompts(true, ['Keep me']))
    api.saveSuggestedPrompts.mockRejectedValueOnce(new Error('offline'))
    render(<SuggestedPromptsSettings />)
    await loaded()
    await screen.findByRole('button', { name: 'Keep me' })

    await user.click(screen.getByRole('button', { name: 'Delete suggested question: Keep me' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Failed to save suggested questions. offline')
    expect(screen.getByText('Changes not saved')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Keep me' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(2))
    expect(api.saveSuggestedPrompts.mock.calls[1][0].prompts).toEqual([])
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Keep me' })).not.toBeInTheDocument(),
    )
  })
})
