import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useLibraryMoves } from './useLibraryMoves'
import type { SortMode } from './types'

const notifications = vi.hoisted(() => ({
  notifySuccess: vi.fn(() => 'toast-1'),
  notifyError: vi.fn(),
  removeNotification: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? '')),
  }),
}))
vi.mock('../NotificationSystem', () => ({ useTaskNotifications: () => notifications }))

interface State {
  sortMode: SortMode
  near?: string
}

function setup() {
  const setNotice = vi.fn()
  const hook = renderHook(() => useLibraryMoves<State>(setNotice))
  const move = async (
    previous: State,
    next: State,
    describe?: (saved: State, actual: State) => string | undefined,
  ) => {
    await act(async () => {
      await hook.result.current.move({
        previous,
        next,
        apply: vi.fn(),
        describe,
        save: vi.fn(async () => next),
      })
    })
  }
  return { ...hook, setNotice, move }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('useLibraryMoves success toast text', () => {
  it('uses the text returned by describe in place of the default message', async () => {
    const { move } = setup()
    const previous: State = { sortMode: 'name', near: 'a' }
    const next: State = { sortMode: 'name', near: 'b' }
    const describe = vi.fn(() => 'Moved to Reading')

    await move(previous, next, describe)

    expect(describe).toHaveBeenCalledWith(previous, next)
    expect(notifications.notifySuccess).toHaveBeenCalledWith(
      'Moved to Reading',
      '',
      true,
      expect.objectContaining({ label: 'Undo' }),
    )
  })

  it('keeps the default message when describe returns undefined or is omitted', async () => {
    const { move } = setup()
    const previous: State = { sortMode: 'name' }
    const next: State = { sortMode: 'name' }

    await move(previous, next, vi.fn(() => undefined))
    expect(notifications.notifySuccess).toHaveBeenLastCalledWith(
      'Saved',
      '',
      true,
      expect.objectContaining({ label: 'Undo' }),
    )

    await move(previous, next)
    expect(notifications.notifySuccess).toHaveBeenLastCalledWith(
      'Saved',
      '',
      true,
      expect.objectContaining({ label: 'Undo' }),
    )
  })

  it('gives the manual-order notice priority over describe', async () => {
    const { move } = setup()
    const previous: State = { sortMode: 'name' }
    const next: State = { sortMode: 'manual' }
    const describe = vi.fn(() => 'Custom text')

    await move(previous, next, describe)

    expect(notifications.notifySuccess).toHaveBeenCalledWith(
      'Switched to manual order',
      '',
      true,
      expect.objectContaining({ label: 'Undo' }),
    )
    expect(describe).not.toHaveBeenCalled()
  })
})

describe('useLibraryMoves failure notice text', () => {
  function renderMoves() {
    const setNotice = vi.fn()
    const hook = renderHook(() => useLibraryMoves<State>(setNotice))
    return { setNotice, ...hook }
  }

  it('uses the caller failure label when the save fails without naming one', async () => {
    const { setNotice, result } = renderMoves()
    await act(async () => {
      await result.current.move({
        previous: { sortMode: 'manual' },
        next: { sortMode: 'manual', near: 'a' },
        failureLabel: 'Failed to move this paper.',
        apply: vi.fn(),
        save: vi.fn(async () => {
          throw new Error('Offline')
        }),
      })
    })

    expect(setNotice.mock.calls.at(-1)?.[0]).toContain('Failed to move this paper.')
    expect(setNotice.mock.calls.at(-1)?.[0]).not.toContain('Could not save the new order.')
  })

  it('uses the caller failure label when rereading placements fails before the write', async () => {
    const { setNotice, result } = renderMoves()
    const save = vi.fn(async (saved: State) => saved)
    await act(async () => {
      await result.current.move({
        previous: { sortMode: 'manual' },
        next: { sortMode: 'manual', near: 'a' },
        failureLabel: 'Failed to move this paper.',
        apply: vi.fn(),
        refresh: vi.fn(async () => {
          throw new Error('Offline')
        }),
        save,
      })
    })

    expect(setNotice.mock.calls.at(-1)?.[0]).toContain('Failed to move this paper.')
    expect(save).not.toHaveBeenCalled()
  })

  it('gives the beforeWrite label priority over the caller failure label', async () => {
    const { setNotice, result } = renderMoves()
    await act(async () => {
      await result.current.move({
        previous: { sortMode: 'manual' },
        next: { sortMode: 'manual', near: 'a' },
        failureLabel: 'Failed to move this paper.',
        apply: vi.fn(),
        save: vi.fn(async (saved, _requested, _undo, _previous, beforeWrite) => {
          beforeWrite(saved, 'Could not move the note')
          throw new Error('Offline')
        }),
      })
    })

    expect(setNotice.mock.calls.at(-1)?.[0]).toContain('Could not move the note')
    expect(setNotice.mock.calls.at(-1)?.[0]).not.toContain('Failed to move this paper.')
  })

  it('keeps the order notice when neither the caller nor the write names a failure', async () => {
    const { setNotice, result } = renderMoves()
    await act(async () => {
      await result.current.move({
        previous: { sortMode: 'manual' },
        next: { sortMode: 'manual', near: 'a' },
        apply: vi.fn(),
        save: vi.fn(async () => {
          throw new Error('Offline')
        }),
      })
    })

    expect(setNotice.mock.calls.at(-1)?.[0]).toContain('Could not save the new order.')
  })

  it('reuses the caller failure label for undo', async () => {
    const { setNotice, result } = renderMoves()
    const save = vi
      .fn()
      .mockResolvedValueOnce({ sortMode: 'manual', near: 'a' })
      .mockRejectedValueOnce(new Error('Offline'))
    await act(async () => {
      await result.current.move({
        previous: { sortMode: 'manual' },
        next: { sortMode: 'manual', near: 'a' },
        failureLabel: 'Failed to move this paper.',
        apply: vi.fn(),
        save,
      })
    })
    const [, , , action] = notifications.notifySuccess.mock.calls[0] as unknown as [
      string,
      string,
      boolean,
      { onClick: () => Promise<void> },
    ]

    await act(async () => {
      await action.onClick()
    })

    expect(setNotice.mock.calls.at(-1)?.[0]).toContain('Failed to move this paper.')
  })
})
