import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { TiptapEditorRef } from '../../components/TiptapEditor'
import { useOpenNoteDraft } from './openNoteDraft'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const SAVE_ERROR = 'Could not save the open note. Save it, then try again.'

function setup(selectedNoteId: string | null, save?: () => Promise<boolean>) {
  const editorRef = {
    current: save ? ({ save } as unknown as TiptapEditorRef) : null,
  }
  const hook = renderHook(() => useOpenNoteDraft({ selectedNoteId, editorRef }))
  return { ...hook, editorRef }
}

describe('useOpenNoteDraft', () => {
  it('runs the action directly when another note is open', async () => {
    const save = vi.fn().mockResolvedValue(true)
    const action = vi.fn().mockResolvedValue('done')
    const { result } = setup('task-1', save)

    await expect(result.current.withSavedDraft(['task-2'], action)).resolves.toBe('done')

    expect(save).not.toHaveBeenCalled()
    expect(action).toHaveBeenCalledOnce()
    expect(result.current.locked).toBe(false)
  })

  it('runs the action directly when there is no editor', async () => {
    const action = vi.fn().mockResolvedValue('done')
    const { result } = setup('task-1')

    await expect(result.current.withSavedDraft(['task-1'], action)).resolves.toBe('done')

    expect(action).toHaveBeenCalledOnce()
    expect(result.current.locked).toBe(false)
  })

  it('runs the action directly when no note is open for the "open" target', async () => {
    const save = vi.fn().mockResolvedValue(true)
    const action = vi.fn().mockResolvedValue('done')
    const { result } = setup(null, save)

    await expect(result.current.withSavedDraft('open', action)).resolves.toBe('done')

    expect(save).not.toHaveBeenCalled()
    expect(action).toHaveBeenCalledOnce()
  })

  it('locks editor input while saving and until the action settles', async () => {
    const saveResult = Promise.withResolvers<boolean>()
    const actionResult = Promise.withResolvers<string>()
    const save = vi.fn(() => saveResult.promise)
    const action = vi.fn(() => actionResult.promise)
    const { result } = setup('task-1', save)

    let pending!: Promise<string>
    act(() => {
      pending = result.current.withSavedDraft(['task-1'], action)
    })
    expect(result.current.locked).toBe(true)
    expect(save).toHaveBeenCalledOnce()
    expect(action).not.toHaveBeenCalled()

    await act(async () => {
      saveResult.resolve(true)
      await Promise.resolve()
    })
    expect(action).toHaveBeenCalledOnce()
    expect(result.current.locked).toBe(true)

    await act(async () => {
      actionResult.resolve('done')
      await expect(pending).resolves.toBe('done')
    })
    expect(result.current.locked).toBe(false)
  })

  it('saves the open note for the "open" target and keeps the save before the action', async () => {
    const order: string[] = []
    const save = vi.fn(async () => {
      order.push('save')
      return true
    })
    const action = vi.fn(async () => {
      order.push('action')
      return 'done'
    })
    const { result } = setup('task-1', save)

    await expect(result.current.withSavedDraft('open', action)).resolves.toBe('done')

    expect(order).toEqual(['save', 'action'])
    expect(result.current.locked).toBe(false)
  })

  it('throws the user message, skips the action and unlocks when the save fails', async () => {
    const save = vi.fn().mockResolvedValue(false)
    const action = vi.fn().mockResolvedValue('done')
    const { result } = setup('task-1', save)

    await act(async () => {
      await expect(result.current.withSavedDraft(['task-1'], action)).rejects.toThrow(SAVE_ERROR)
    })

    expect(action).not.toHaveBeenCalled()
    expect(result.current.locked).toBe(false)
  })

  it('unlocks when the action rejects', async () => {
    const save = vi.fn().mockResolvedValue(true)
    const action = vi.fn().mockRejectedValue(new Error('move failed'))
    const { result } = setup('task-1', save)

    await act(async () => {
      await expect(result.current.withSavedDraft(['task-1'], action)).rejects.toThrow('move failed')
    })

    await waitFor(() => expect(result.current.locked).toBe(false))
  })
})
