import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { TiptapEditorRef } from '../../components/TiptapEditor'
import { useNoteWriteback } from './useNoteWriteback'

function editorRef(edits: Partial<TiptapEditorRef>) {
  return { current: edits as TiptapEditorRef }
}

describe('useNoteWriteback', () => {
  it('is undefined while no editable note is open', () => {
    const { result } = renderHook(() => useNoteWriteback(editorRef({}), {}, false))
    expect(result.current).toBeUndefined()
  })

  it('inserts with the reading position at the moment of the call, not at render time', async () => {
    const insertBelowSelection = vi.fn(async () => ({ status: 'saved' as const }))
    const ref = editorRef({ insertBelowSelection })
    const { result, rerender } = renderHook(({ position }) => useNoteWriteback(ref, position, true), {
      initialProps: { position: { page: 1, hash: 'aaaa1111' } },
    })
    const handle = result.current
    rerender({ position: { page: 6, hash: 'bbbb2222' } })

    expect(result.current).toBe(handle)
    await handle?.insertBelowSelection('Text', 'From Chat')
    expect(insertBelowSelection).toHaveBeenCalledWith('Text', 'From Chat', { page: 6, hash: 'bbbb2222' })
  })
})
