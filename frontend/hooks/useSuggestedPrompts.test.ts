import { act, renderHook, waitFor } from '@testing-library/react'
import type { SuggestedPromptsResponse } from '../services/api/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getSuggestedPrompts: vi.fn(),
  saveSuggestedPrompts: vi.fn(),
}))

vi.mock('../services/api', () => ({ apiService: api }))
vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)
vi.mock('../components/NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifyInfo: vi.fn(), notifySuccess: vi.fn() }),
}))

import {
  defaultSuggestedPrompts,
  resetSuggestedPromptsStore,
  setSuggestedPromptsUser,
  useSuggestedPrompts,
  type SuggestedPrompts,
} from './useSuggestedPrompts'

function prefs(fromChapters: boolean, texts: string[]): SuggestedPrompts {
  return {
    version: 1,
    fromChapters,
    prompts: texts.map((text, index) => ({ id: `q${index + 1}`, text })),
  }
}

describe('useSuggestedPrompts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetSuggestedPromptsStore('alice')
    api.getSuggestedPrompts.mockResolvedValue({ preferences: null, base_version: 0 })
    api.saveSuggestedPrompts.mockImplementation(async ({ base_version, ...preferences }) => ({ preferences, base_version: base_version + 1 }))
  })

  it('loads the account preferences and falls back to defaults when none are stored', async () => {
    api.getSuggestedPrompts.mockResolvedValueOnce({
      base_version: 7,
      preferences: { version: 1, from_chapters: false, prompts: [{ id: 'q1', text: 'Explain this' }] },
    })
    const { result } = renderHook(() => useSuggestedPrompts())
    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(result.current.ready).toBe(true)
    expect(result.current.preferences).toEqual(prefs(false, ['Explain this']))
  })

  it('shows defaults on a read failure, rejects overwrites, and recovers on retry', async () => {
    api.getSuggestedPrompts.mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => useSuggestedPrompts())
    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(result.current.ready).toBe(false)
    expect(result.current.error).toBe('offline')
    expect(result.current.preferences).toEqual(defaultSuggestedPrompts())
    await expect(result.current.savePreferences(addQuestion('q1', 'Mine'))).rejects.toThrow('offline')
    expect(api.saveSuggestedPrompts).not.toHaveBeenCalled()

    api.getSuggestedPrompts.mockResolvedValueOnce({
      base_version: 7,
      preferences: { version: 1, from_chapters: true, prompts: [{ id: 'q1', text: 'Saved' }] },
    })
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.ready).toBe(true)
    expect(result.current.error).toBeNull()
    expect(result.current.preferences).toEqual(prefs(true, ['Saved']))
  })

  it('rolls back to the server content after a failed save and retries the latest change', async () => {
    api.getSuggestedPrompts.mockResolvedValue({
      base_version: 7,
      preferences: { version: 1, from_chapters: true, prompts: [{ id: 'q1', text: 'Server' }] },
    })
    api.saveSuggestedPrompts.mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => useSuggestedPrompts())
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await expect(result.current.savePreferences([
        { kind: 'chapters', enabled: false }, editQuestion('Server', 'Changed'),
      ])).rejects.toThrow('offline')
    })
    expect(result.current.preferences).toEqual(prefs(true, ['Server']))
    expect(result.current.saveState).toBe('failed')
    expect(result.current.saveError).toBe('offline')

    await act(async () => {
      await result.current.retrySave()
    })
    expect(api.saveSuggestedPrompts).toHaveBeenLastCalledWith({
      base_version: 7,
      version: 1,
      from_chapters: false,
      prompts: [{ id: 'q1', text: 'Changed' }],
    })
    expect(result.current.preferences).toEqual(prefs(false, ['Changed']))
    expect(result.current.saveState).toBe('idle')
    expect(result.current.saveError).toBeNull()
  })

  it('saves rapid edits one after another and keeps the last one', async () => {
    const resolvers: Array<() => void> = []
    api.saveSuggestedPrompts.mockImplementation(
      ({ base_version, ...preferences }) =>
        new Promise((resolve) => {
          resolvers.push(() => resolve({ preferences, base_version: base_version + 1 }))
        }),
    )
    const { result } = renderHook(() => useSuggestedPrompts())
    await waitFor(() => expect(result.current.loading).toBe(false))

    let first!: Promise<SuggestedPrompts>
    let second!: Promise<SuggestedPrompts>
    act(() => {
      first = result.current.savePreferences(addQuestion('q1', 'First'))
      second = result.current.savePreferences(editQuestion('First', 'Second'))
    })
    expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(1)
    expect(api.saveSuggestedPrompts).toHaveBeenLastCalledWith(
      expect.objectContaining({ prompts: [{ id: 'q1', text: 'First' }] }),
    )
    expect(result.current.preferences.prompts.map((prompt) => prompt.text)).toEqual(['Second'])

    await act(async () => {
      resolvers[0]()
      await Promise.resolve()
    })
    await waitFor(() => expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(2))
    expect(api.saveSuggestedPrompts).toHaveBeenLastCalledWith(
      expect.objectContaining({ prompts: [{ id: 'q1', text: 'Second' }] }),
    )

    await act(async () => {
      resolvers[1]()
      await Promise.all([first, second])
    })
    expect(result.current.preferences.prompts.map((prompt) => prompt.text)).toEqual(['Second'])
    expect(result.current.saveState).toBe('idle')
  })

  it('keeps accounts apart when an earlier account read resolves after switching', async () => {
    let resolveAlice: (value: SuggestedPromptsResponse) => void = () => undefined
    api.getSuggestedPrompts
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAlice = resolve
          }),
      )
      .mockResolvedValueOnce({
        base_version: 7,
        preferences: { version: 1, from_chapters: false, prompts: [{ id: 'q1', text: 'Bob question' }] },
      })
    const { result } = renderHook(() => useSuggestedPrompts())
    await waitFor(() => expect(api.getSuggestedPrompts).toHaveBeenCalledTimes(1))

    act(() => setSuggestedPromptsUser('bob'))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.preferences).toEqual(prefs(false, ['Bob question']))

    await act(async () => {
      resolveAlice({
        base_version: 7,
        preferences: { version: 1, from_chapters: true, prompts: [{ id: 'a1', text: 'Alice question' }] },
      })
      await Promise.resolve()
    })
    expect(result.current.preferences).toEqual(prefs(false, ['Bob question']))
  })

  it('shares one loaded copy across mounted consumers', async () => {
    api.getSuggestedPrompts.mockResolvedValue({
      base_version: 7,
      preferences: { version: 1, from_chapters: true, prompts: [{ id: 'q1', text: 'Shared' }] },
    })
    const first = renderHook(() => useSuggestedPrompts())
    const second = renderHook(() => useSuggestedPrompts())
    await waitFor(() => expect(first.result.current.loading).toBe(false))
    await waitFor(() => expect(second.result.current.loading).toBe(false))
    expect(api.getSuggestedPrompts).toHaveBeenCalledTimes(1)

    await act(async () => {
      await first.result.current.savePreferences(editQuestion('Shared', 'Updated'))
    })
    expect(second.result.current.preferences.prompts.map((prompt) => prompt.text)).toEqual(['Updated'])
  })
})

function addQuestion(id: string, text = id) {
  return { kind: 'insert' as const, prompt: { id, text } }
}

function editQuestion(original: string, text: string) {
  return { kind: 'edit' as const, prompt: { id: 'q1', text: original }, text, copyId: 'copy' }
}

async function openTab() {
  vi.resetModules()
  const tab = await import('./useSuggestedPrompts')
  tab.resetSuggestedPromptsStore('alice')
  const { result } = renderHook(tab.useSuggestedPrompts)
  await waitFor(() => expect(result.current.ready).toBe(true))
  return { result, switchUser: tab.setSuggestedPromptsUser }
}

describe('suggested questions shared across tabs', () => {
  const conflict = Object.assign(new Error('stale version'), { statusCode: 409 })

  beforeEach(() => {
    vi.resetAllMocks()
    let stored: SuggestedPromptsResponse = { preferences: null, base_version: 0 }
    api.getSuggestedPrompts.mockImplementation(async () => stored)
    api.saveSuggestedPrompts.mockImplementation(async ({ base_version, ...preferences }) => {
      if (base_version !== stored.base_version) throw conflict
      stored = { preferences, base_version: base_version + 1 }
      return stored
    })
  })

  it('persists both edits across tabs and ignores a stale retry after a later successful save', async () => {
    const a = await openTab()
    await act(async () => { await a.result.current.savePreferences(addQuestion('q1', 'Original')) })
    const b = await openTab()
    await act(async () => {
      await a.result.current.savePreferences(editQuestion('Original', 'A version'))
      await b.result.current.savePreferences(editQuestion('Original', 'B version'))
      await a.result.current.refresh()
    })
    expect(a.result.current.preferences.prompts).toEqual([
      { id: 'q1', text: 'A version' }, { id: 'copy', text: 'B version' },
    ])

    api.saveSuggestedPrompts.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { statusCode: 503 }))
    await act(async () => {
      await expect(a.result.current.savePreferences(editQuestion('A version', 'old'))).rejects.toThrow('unavailable')
    })
    const retry = a.result.current.retrySave
    await act(async () => {
      await a.result.current.savePreferences(editQuestion('A version', 'latest saved'))
      await retry()
      await b.result.current.refresh()
    })
    expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(6)
    expect(a.result.current.saveState).toBe('idle')
    expect(a.result.current.saveError).toBeNull()
    expect(b.result.current.preferences.prompts).toEqual([
      { id: 'q1', text: 'latest saved' }, { id: 'copy', text: 'B version' },
    ])
  })

  it('retries only the latest local edit after repeated failures on the same original', async () => {
    const { result } = await openTab()
    await act(async () => { await result.current.savePreferences(addQuestion('q1', 'Original')) })
    for (const text of ['First', 'Second']) {
      api.saveSuggestedPrompts.mockRejectedValueOnce(new Error('offline'))
      await act(async () => {
        await expect(result.current.savePreferences(editQuestion('Original', text))).rejects.toThrow('offline')
      })
    }
    await act(async () => { await result.current.retrySave() })
    expect(result.current.preferences.prompts).toEqual([{ id: 'q1', text: 'Second' }])
  })

  it('supersedes failed moves and chapter toggles independently of question edits', async () => {
    const { result } = await openTab()
    await act(async () => {
      await result.current.savePreferences([addQuestion('q1'), addQuestion('q2'), addQuestion('q3')])
    })
    api.saveSuggestedPrompts.mockRejectedValueOnce(new Error('offline'))
    await act(async () => {
      await expect(result.current.savePreferences([
        { kind: 'chapters', enabled: false },
        { kind: 'order', activeId: 'q1', overId: 'q2', afterTarget: true },
        editQuestion('q1', 'Edited'),
      ])).rejects.toThrow('offline')
      await result.current.savePreferences((current) => ({ ...current, fromChapters: true }))
      await result.current.savePreferences({ kind: 'order', activeId: 'q3', overId: 'q1', afterTarget: false })
      await result.current.retrySave()
    })
    expect(result.current.preferences.fromChapters).toBe(true)
    expect(result.current.preferences.prompts.map(({ text }) => text)).toEqual(['q3', 'Edited', 'q2'])
  })

  it('preserves an addition in A when B only switches off chapter questions', async () => {
    const a = await openTab()
    const b = await openTab()
    await act(async () => {
      await a.result.current.savePreferences(addQuestion('a'))
      await b.result.current.savePreferences((current) => ({ ...current, fromChapters: false }))
      await a.result.current.refresh()
    })
    expect(a.result.current.preferences).toEqual({
      version: 1, fromChapters: false, prompts: [{ id: 'a', text: 'a' }],
    })
    expect(api.saveSuggestedPrompts.mock.calls.map(([body]) => body.base_version)).toEqual([0, 0, 1])
  })

  it('replays simultaneous additions and bases the next queued change on the merged result', async () => {
    const a = await openTab()
    const b = await openTab()
    await act(async () => {
      await Promise.all([
        a.result.current.savePreferences(addQuestion('a')),
        b.result.current.savePreferences(addQuestion('b')),
        b.result.current.savePreferences(addQuestion('c')),
      ])
      await a.result.current.refresh()
    })
    expect(a.result.current.preferences.prompts.map(({ id }) => id)).toEqual(['a', 'b', 'c'])
    expect(api.saveSuggestedPrompts.mock.calls.map(([body]) => body.base_version)).toEqual([0, 0, 1, 2])
  })

  it('stops after three replays and retries all unsaved changes over the latest document', async () => {
    const a = await openTab()
    const b = await openTab()
    for (let i = 0; i < 4; i++) api.saveSuggestedPrompts.mockRejectedValueOnce(conflict)
    await act(async () => {
      const results = await Promise.allSettled([
        b.result.current.savePreferences(addQuestion('b')),
        b.result.current.savePreferences((current) => ({ ...current, fromChapters: false })),
      ])
      expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected'])
    })
    expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(4)
    expect(api.getSuggestedPrompts).toHaveBeenCalledTimes(5)
    expect(b.result.current.saveState).toBe('failed')
    expect(b.result.current.preferences).toEqual(defaultSuggestedPrompts())

    await act(async () => {
      await a.result.current.savePreferences(addQuestion('a'))
      await b.result.current.retrySave()
      await a.result.current.refresh()
    })
    expect(a.result.current.preferences.fromChapters).toBe(false)
    expect(a.result.current.preferences.prompts.map(({ id }) => id)).toEqual(['a', 'b'])
    expect(b.result.current.saveState).toBe('idle')
  })

  it('keeps a failed addition for explicit retry when another setting changes', async () => {
    const a = await openTab()
    const b = await openTab()
    await act(async () => {
      await a.result.current.savePreferences(addQuestion('a'))
      api.getSuggestedPrompts.mockRejectedValueOnce(new Error('offline'))
      await expect(b.result.current.savePreferences(addQuestion('b'))).rejects.toThrow('offline')
    })
    expect(b.result.current.saveState).toBe('failed')
    await act(async () => {
      await b.result.current.savePreferences((current) => ({ ...current, fromChapters: false }))
      await a.result.current.refresh()
    })
    expect(a.result.current.preferences.prompts.map(({ id }) => id)).toEqual(['a'])
    expect(b.result.current.saveState).toBe('failed')
    await act(async () => {
      await b.result.current.retrySave()
      await a.result.current.refresh()
    })
    expect(a.result.current.preferences.prompts.map(({ id }) => id)).toEqual(['a', 'b'])
    expect(a.result.current.preferences.fromChapters).toBe(false)
  })

  it('drops a conflict read and queued changes when the account changes', async () => {
    const a = await openTab()
    const b = await openTab()
    await act(async () => { await a.result.current.savePreferences(addQuestion('a')) })
    let finishRead!: () => void
    api.getSuggestedPrompts.mockImplementationOnce(() => new Promise((resolve) => {
      finishRead = () => resolve({ preferences: null, base_version: 1 })
    })).mockResolvedValueOnce({ preferences: null, base_version: 0 })
    let pending!: Promise<PromiseSettledResult<SuggestedPrompts>[]>
    act(() => {
      pending = Promise.allSettled([
        b.result.current.savePreferences(addQuestion('b')),
        b.result.current.savePreferences(addQuestion('c')),
      ])
    })
    await waitFor(() => expect(finishRead).toBeDefined())
    act(() => b.switchUser('bob'))
    await waitFor(() => expect(b.result.current.ready).toBe(true))
    await act(async () => {
      finishRead()
      expect((await pending).map(({ status }) => status)).toEqual(['rejected', 'rejected'])
    })
    expect(api.saveSuggestedPrompts).toHaveBeenCalledTimes(2)
    expect(b.result.current.preferences).toEqual(defaultSuggestedPrompts())
    expect(b.result.current.saveState).toBe('idle')
  })
})
