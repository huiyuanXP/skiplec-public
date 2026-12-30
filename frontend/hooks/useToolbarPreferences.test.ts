import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getToolbarPreferences: vi.fn(),
  saveToolbarPreferences: vi.fn(),
}))

vi.mock('../services/api', () => ({ apiService: api }))

import {
  resetToolbarPreferencesStore,
  setToolbarPreferencesUser,
  useToolbarPreferences,
} from './useToolbarPreferences'
import {
  DEFAULT_TOOLBAR_PREFERENCES,
  LEGACY_TOOLBAR_PREFERENCES_STORAGE_KEY,
  toolbarPreferencesStorageKey,
} from '../lib/toolbarPreferences'

function secondVersion(preferences: {
  version: number
  top: readonly string[]
  floating: readonly string[]
  hidden: readonly string[]
}) {
  return {
    version: preferences.version,
    top: [...preferences.top],
    floating: [...preferences.floating],
    hidden: [...preferences.hidden],
  }
}

describe('useToolbarPreferences', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    resetToolbarPreferencesStore('alice')
    api.getToolbarPreferences.mockResolvedValue({ preferences: null })
    api.saveToolbarPreferences.mockImplementation(async (document) => ({ preferences: document }))
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  it('loads saved preferences from the server and caches them locally for the current user', async () => {
    api.getToolbarPreferences.mockResolvedValue({
      preferences: {
        version: 1,
        top: ['select', 'highlight'],
        floating: ['highlight', 'format'],
        hidden: ['copy'],
      },
    })
    const { result } = renderHook(() => useToolbarPreferences())

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.preferences.top).toEqual(['select', 'highlight'])
    expect(result.current.preferences.floating).toEqual(['highlight', 'format'])
    expect(result.current.preferences.hidden).toEqual(['copy'])
    expect(result.current.error).toBeNull()
    expect(
      JSON.parse(window.localStorage.getItem(toolbarPreferencesStorageKey('alice')) ?? '{}').top,
    ).toEqual(['select', 'highlight'])
  })

  it('uses defaults when neither server nor browser has stored preferences', async () => {
    const { result } = renderHook(() => useToolbarPreferences())

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.preferences).toEqual(DEFAULT_TOOLBAR_PREFERENCES)
    expect(api.saveToolbarPreferences).not.toHaveBeenCalled()
  })

  it('migrates a version 0 browser copy scoped to the current user to the server once', async () => {
    window.localStorage.setItem(
      toolbarPreferencesStorageKey('alice'),
      JSON.stringify({ version: 0, top: ['select'], floating: ['highlight'], hidden: [] }),
    )
    const { result } = renderHook(() => useToolbarPreferences())

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(api.saveToolbarPreferences).toHaveBeenCalledWith(
      expect.objectContaining({
        version: 1,
        top: expect.arrayContaining(['select']),
        floating: ['highlight'],
      }),
    )
    expect(result.current.preferences.floating).toEqual(['highlight'])
  })

  it('shares one load and one legacy upload across mounted instances and syncs saves', async () => {
    window.localStorage.setItem(
      toolbarPreferencesStorageKey('alice'),
      JSON.stringify({ version: 0, top: ['select'], floating: ['highlight'], hidden: [] }),
    )
    const first = renderHook(() => useToolbarPreferences())
    const second = renderHook(() => useToolbarPreferences())

    await waitFor(() => expect(first.result.current.loading).toBe(false))
    await waitFor(() => expect(second.result.current.loading).toBe(false))
    expect(api.getToolbarPreferences).toHaveBeenCalledTimes(1)
    expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1)

    const next = {
      version: 1,
      top: ['select' as const, 'highlight' as const],
      floating: ['highlight' as const, 'format' as const],
      hidden: ['copy' as const],
    }
    await act(async () => {
      await first.result.current.savePreferences(next)
    })
    expect(second.result.current.preferences).toEqual(next)
    expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(2)
  })

  it('reloads the next account preferences and invalidates the previous account store state', async () => {
    api.getToolbarPreferences
      .mockResolvedValueOnce({
        preferences: { version: 1, top: ['select'], floating: ['highlight'], hidden: [] },
      })
      .mockResolvedValueOnce({
        preferences: {
          version: 1,
          top: ['select', 'translate-selection'],
          floating: ['copy'],
          hidden: ['annotate'],
        },
      })
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.preferences.top).toEqual(['select'])

    act(() => setToolbarPreferencesUser('bob'))

    await waitFor(() => expect(api.getToolbarPreferences).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.preferences.top).toEqual(['select', 'translate-selection'])
    expect(result.current.preferences.floating).toEqual(['copy'])
    expect(result.current.preferences.hidden).toEqual(['annotate'])
    expect(JSON.parse(window.localStorage.getItem(toolbarPreferencesStorageKey('bob')) ?? '{}').top).toEqual([
      'select',
      'translate-selection',
    ])
  })

  it('deletes an unscoped legacy browser copy without uploading it to the next account', async () => {
    resetToolbarPreferencesStore('bob')
    window.localStorage.setItem(
      LEGACY_TOOLBAR_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ version: 0, top: ['select'], floating: ['highlight'], hidden: [] }),
    )
    const { result } = renderHook(() => useToolbarPreferences())

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(api.saveToolbarPreferences).not.toHaveBeenCalled()
    expect(result.current.preferences).toEqual(DEFAULT_TOOLBAR_PREFERENCES)
    expect(window.localStorage.getItem(LEGACY_TOOLBAR_PREFERENCES_STORAGE_KEY)).toBeNull()
    expect(window.localStorage.getItem(toolbarPreferencesStorageKey('bob'))).toBeNull()
  })

  it('ignores an in-flight GET from the previous account after switching accounts', async () => {
    let resolveAlice: (value: { preferences: Record<string, unknown> }) => void = () => undefined
    api.getToolbarPreferences
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAlice = resolve
          }),
      )
      .mockResolvedValueOnce({
        preferences: { version: 1, top: ['select'], floating: ['copy'], hidden: ['annotate'] },
      })
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(api.getToolbarPreferences).toHaveBeenCalledTimes(1))

    act(() => setToolbarPreferencesUser('bob'))
    await waitFor(() => expect(api.getToolbarPreferences).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.preferences.floating).toEqual(['copy'])

    await act(async () => {
      resolveAlice({
        preferences: { version: 1, top: ['select', 'translate-selection'], floating: ['highlight'], hidden: [] },
      })
      await Promise.resolve()
    })
    expect(result.current.preferences.top).toEqual(['select'])
    expect(result.current.preferences.floating).toEqual(['copy'])
    expect(JSON.parse(window.localStorage.getItem(toolbarPreferencesStorageKey('bob')) ?? '{}').floating).toEqual([
      'copy',
    ])
  })

  it('keeps save results when an initial GET resolves later', async () => {
    let resolveGet: (value: { preferences: Record<string, unknown> }) => void = () => undefined
    api.getToolbarPreferences.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveGet = resolve
        }),
    )
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(api.getToolbarPreferences).toHaveBeenCalledTimes(1))

    const next = {
      version: 1,
      top: ['select' as const],
      floating: ['copy' as const],
      hidden: ['annotate' as const],
    }
    await act(async () => {
      await result.current.savePreferences(next)
    })
    expect(result.current.preferences).toEqual(next)

    await act(async () => {
      resolveGet({
        preferences: { version: 1, top: ['select', 'translate-selection'], floating: ['highlight'], hidden: [] },
      })
      await Promise.resolve()
    })
    expect(result.current.preferences).toEqual(next)
  })

  it('retries a failed load on a later mount instead of treating it as loaded', async () => {
    api.getToolbarPreferences
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        preferences: { version: 1, top: ['select', 'highlight'], floating: ['format'], hidden: [] },
      })
    const first = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(first.result.current.error).toBe('offline'))
    first.unmount()

    const second = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(api.getToolbarPreferences).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(second.result.current.loading).toBe(false))
    expect(second.result.current.error).toBeNull()
    expect(second.result.current.preferences.top).toEqual(['select', 'highlight'])
  })

  it('retries a failed load through refresh', async () => {
    api.getToolbarPreferences
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        preferences: { version: 1, top: ['select', 'highlight'], floating: ['format'], hidden: [] },
      })
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(result.current.error).toBe('offline'))

    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.error).toBeNull()
    expect(result.current.preferences.top).toEqual(['select', 'highlight'])
  })

  it('keeps the edited preferences and reports a failed save so it can be retried', async () => {
    api.saveToolbarPreferences.mockRejectedValueOnce(new Error('storage unavailable'))
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(result.current.loading).toBe(false))

    const next = {
      version: 1,
      top: ['select' as const],
      floating: ['copy' as const],
      hidden: [],
    }
    await act(async () => {
      await expect(result.current.savePreferences(next)).rejects.toThrow('storage unavailable')
    })
    expect(result.current.error).toBeNull()
    expect(result.current.saveState).toBe('failed')
    expect(result.current.saveError).toBe('storage unavailable')
    expect(result.current.preferences).toEqual(next)
    expect(window.localStorage.getItem(toolbarPreferencesStorageKey('alice'))).toBeNull()

    await act(async () => {
      await result.current.savePreferences(result.current.preferences)
    })
    expect(result.current.saveState).toBe('idle')
    expect(result.current.saveError).toBeNull()
    expect(result.current.preferences).toEqual(next)
    expect(JSON.parse(window.localStorage.getItem(toolbarPreferencesStorageKey('alice')) ?? '{}').floating).toEqual([
      'copy',
    ])
  })

  it('serializes rapid edits and coalesces queued saves to the latest preferences', async () => {
    let resolveFirst: (value: { preferences: Record<string, unknown> }) => void = () => undefined
    const first = {
      version: 1,
      top: ['select' as const],
      floating: ['highlight' as const],
      hidden: [],
    }
    const second = {
      version: 1,
      top: ['select' as const],
      floating: ['copy' as const],
      hidden: [],
    }
    const third = {
      version: 1,
      top: ['select' as const],
      floating: ['format' as const],
      hidden: [],
    }
    api.saveToolbarPreferences
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockImplementation(async (document) => ({ preferences: document }))
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(result.current.loading).toBe(false))

    let firstSave: Promise<unknown> = Promise.resolve()
    let secondSave: Promise<unknown> = Promise.resolve()
    let thirdSave: Promise<unknown> = Promise.resolve()
    act(() => {
      firstSave = result.current.savePreferences(first)
      secondSave = result.current.savePreferences(second)
      thirdSave = result.current.savePreferences(third)
    })
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))
    expect(api.saveToolbarPreferences).toHaveBeenLastCalledWith(secondVersion(first))
    expect(result.current.preferences).toEqual(third)
    expect(result.current.saveState).toBe('saving')

    await act(async () => {
      resolveFirst({ preferences: first })
      await Promise.all([firstSave, secondSave, thirdSave])
    })
    expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(2)
    expect(api.saveToolbarPreferences).toHaveBeenLastCalledWith(secondVersion(third))
    expect(result.current.preferences).toEqual(third)
    expect(result.current.saveState).toBe('idle')
  })

  it('clears queued saves when the account changes and ignores the previous account response', async () => {
    let resolveAlice: (value: { preferences: Record<string, unknown> }) => void = () => undefined
    api.saveToolbarPreferences.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAlice = resolve
        }),
    )
    api.getToolbarPreferences.mockResolvedValueOnce({ preferences: null }).mockResolvedValueOnce({
      preferences: { version: 1, top: ['select'], floating: ['format'], hidden: [] },
    })
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(result.current.loading).toBe(false))

    const first = { version: 1, top: ['select' as const], floating: ['copy' as const], hidden: [] }
    const queued = { version: 1, top: ['select' as const], floating: ['highlight' as const], hidden: [] }
    let firstSave: Promise<unknown> = Promise.resolve()
    let queuedSave: Promise<unknown> = Promise.resolve()
    act(() => {
      firstSave = result.current.savePreferences(first)
      queuedSave = result.current.savePreferences(queued)
    })
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))

    act(() => setToolbarPreferencesUser('bob'))
    await expect(queuedSave).rejects.toThrow('owner changed')
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.preferences.floating).toEqual(['format'])

    await act(async () => {
      resolveAlice({ preferences: first })
      await firstSave.catch(() => undefined)
    })
    expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1)
    expect(result.current.preferences.floating).toEqual(['format'])
  })

  it('retries a save after a failure and keeps unsaved changes across refresh', async () => {
    api.saveToolbarPreferences.mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(result.current.loading).toBe(false))
    const next = { version: 1, top: ['select' as const], floating: ['copy' as const], hidden: [] }
    await act(async () => {
      await expect(result.current.savePreferences(next)).rejects.toThrow('offline')
    })
    await act(async () => {
      await result.current.refresh()
    })
    expect(api.getToolbarPreferences).toHaveBeenCalledTimes(1)
    expect(result.current.preferences).toEqual(next)
    expect(result.current.saveState).toBe('failed')
  })

  it('updates every mounted instance from a storage event unless local edits are unsaved', async () => {
    api.getToolbarPreferences.mockResolvedValueOnce({ preferences: null }).mockResolvedValueOnce({ preferences: null })
    api.saveToolbarPreferences.mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(result.current.loading).toBe(false))

    const external = { version: 1, top: ['select' as const], floating: ['format' as const], hidden: [] }
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: toolbarPreferencesStorageKey('alice'),
          newValue: JSON.stringify(external),
        }),
      )
    })
    expect(result.current.preferences).toEqual(external)
    expect(result.current.ready).toBe(true)

    const local = { version: 1, top: ['select' as const], floating: ['copy' as const], hidden: [] }
    await act(async () => {
      await expect(result.current.savePreferences(local)).rejects.toThrow('offline')
    })
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: toolbarPreferencesStorageKey('alice'),
          newValue: JSON.stringify(external),
        }),
      )
    })
    expect(result.current.preferences).toEqual(local)
    expect(result.current.saveState).toBe('failed')
  })

  it('keeps the browser copy and reports a failed migration upload so it can be retried', async () => {
    window.localStorage.setItem(
      toolbarPreferencesStorageKey('alice'),
      JSON.stringify({ version: 0, top: ['select'], floating: ['highlight'], hidden: [] }),
    )
    api.saveToolbarPreferences.mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(result.current.loading).toBe(false))

    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))
    expect(result.current.preferences.floating).toEqual(['highlight'])
    expect(result.current.ready).toBe(true)
    expect(result.current.error).toBeNull()
    expect(result.current.saveState).toBe('failed')
    expect(result.current.saveError).toBe('offline')

    await act(async () => {
      await result.current.savePreferences(result.current.preferences)
    })
    expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(2)
    expect(result.current.saveState).toBe('idle')
    expect(result.current.preferences.floating).toEqual(['highlight'])
  })

  it('continues with the newest queued preferences after an earlier save fails', async () => {
    let rejectFirst: (failure: unknown) => void = () => undefined
    const first = { version: 1, top: ['select' as const], floating: ['copy' as const], hidden: [] }
    const latest = { version: 1, top: ['select' as const], floating: ['format' as const], hidden: [] }
    api.saveToolbarPreferences
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject
          }),
      )
      .mockImplementation(async (document) => ({ preferences: document }))
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(result.current.loading).toBe(false))

    let firstSave: Promise<unknown> = Promise.resolve()
    let latestSave: Promise<unknown> = Promise.resolve()
    act(() => {
      firstSave = result.current.savePreferences(first).catch((failure) => failure)
      latestSave = result.current.savePreferences(latest)
    })
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))
    expect(result.current.preferences).toEqual(latest)

    await act(async () => {
      rejectFirst(new Error('offline'))
      await expect(latestSave).resolves.toEqual(latest)
      await firstSave
    })
    expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(2)
    expect(api.saveToolbarPreferences).toHaveBeenLastCalledWith(secondVersion(latest))
    expect(result.current.preferences).toEqual(latest)
    expect(result.current.saveState).toBe('idle')
    expect(JSON.parse(window.localStorage.getItem(toolbarPreferencesStorageKey('alice')) ?? '{}').floating).toEqual([
      'format',
    ])
  })

  it('caches each successful save for other tabs even when a later queued save fails', async () => {
    let resolveFirst: (value: { preferences: Record<string, unknown> }) => void = () => undefined
    const first = { version: 1, top: ['select' as const], floating: ['highlight' as const], hidden: [] }
    const latest = { version: 1, top: ['select' as const], floating: ['format' as const], hidden: [] }
    api.saveToolbarPreferences
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(result.current.loading).toBe(false))

    let firstSave: Promise<unknown> = Promise.resolve()
    let latestSave: Promise<unknown> = Promise.resolve()
    act(() => {
      firstSave = result.current.savePreferences(first)
      latestSave = result.current.savePreferences(latest).catch((failure) => failure)
    })
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(1))

    await act(async () => {
      resolveFirst({ preferences: first })
      await firstSave
    })
    await waitFor(() => expect(api.saveToolbarPreferences).toHaveBeenCalledTimes(2))
    await act(async () => {
      await latestSave
    })
    expect(JSON.parse(window.localStorage.getItem(toolbarPreferencesStorageKey('alice')) ?? '{}')).toEqual(first)
    expect(result.current.preferences).toEqual(latest)
    expect(result.current.saveState).toBe('failed')
    expect(result.current.saveError).toBe('offline')
  })

  it('keeps a storage update that arrives while the current GET is still in flight', async () => {
    let resolveGet: (value: { preferences: Record<string, unknown> }) => void = () => undefined
    api.getToolbarPreferences.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveGet = resolve
        }),
    )
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(api.getToolbarPreferences).toHaveBeenCalledTimes(1))

    const external = { version: 1, top: ['select' as const], floating: ['format' as const], hidden: [] }
    window.localStorage.setItem(toolbarPreferencesStorageKey('alice'), JSON.stringify(external))
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: toolbarPreferencesStorageKey('alice'),
          newValue: JSON.stringify(external),
        }),
      )
    })
    expect(result.current.preferences).toEqual(external)

    await act(async () => {
      resolveGet({
        preferences: { version: 1, top: ['select', 'translate-selection'], floating: ['copy'], hidden: [] },
      })
      await Promise.resolve()
    })
    expect(result.current.preferences).toEqual(external)
    expect(result.current.loading).toBe(false)
    expect(JSON.parse(window.localStorage.getItem(toolbarPreferencesStorageKey('alice')) ?? '{}').floating).toEqual([
      'format',
    ])
  })

  it('saves and resets preferences through the server channel', async () => {
    const { result } = renderHook(() => useToolbarPreferences())
    await waitFor(() => expect(result.current.loading).toBe(false))
    const next = {
      version: 1,
      top: ['select' as const, 'highlight' as const],
      floating: ['highlight' as const, 'format' as const],
      hidden: ['copy' as const],
    }
    await act(async () => {
      await result.current.savePreferences(next)
    })
    expect(api.saveToolbarPreferences).toHaveBeenLastCalledWith({
      version: 1,
      top: ['select', 'highlight'],
      floating: ['highlight', 'format'],
      hidden: ['copy'],
    })
    expect(result.current.preferences).toEqual(next)

    await act(async () => {
      await result.current.resetPreferences()
    })
    expect(result.current.preferences).toEqual(DEFAULT_TOOLBAR_PREFERENCES)
  })

  it('falls back to browser preferences when the server request fails', async () => {
    window.localStorage.setItem(
      toolbarPreferencesStorageKey('alice'),
      JSON.stringify({
        version: 1,
        top: ['select'],
        floating: ['copy'],
        hidden: [],
      }),
    )
    api.getToolbarPreferences.mockRejectedValue(new Error('offline'))
    const { result } = renderHook(() => useToolbarPreferences())

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.preferences.top).toEqual(['select'])
    expect(result.current.preferences.floating).toEqual(['copy'])
    expect(result.current.error).toBe('offline')
  })
})
