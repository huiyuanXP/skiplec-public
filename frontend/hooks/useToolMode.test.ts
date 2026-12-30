import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { ReadingActionId } from '../lib/actions/types'
import { topToolIdsFor } from '../lib/actions/registry'
import { DEFAULT_TOOLBAR_PREFERENCES } from '../lib/toolbarPreferences'
import { useToolMode } from './useToolMode'

describe('useToolMode', () => {
  it('keeps one active tool and resets on Escape', () => {
    const { result } = renderHook(() => useToolMode('select', 'note-1'))
    expect(result.current.activeTool).toBe('select')
    act(() => result.current.setActiveTool('highlight'))
    expect(result.current.activeTool).toBe('highlight')
    act(() => result.current.setActiveTool('select'))
    expect(result.current.activeTool).toBe('select')
    act(() => result.current.setActiveTool('translate-selection'))
    expect(result.current.activeTool).toBe('translate-selection')
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(result.current.activeTool).toBe('select')
  })

  it('ignores Escape inside form fields, dialogs and already-prevented events', () => {
    const { result } = renderHook(() => useToolMode('select', 'note-1'))
    act(() => result.current.setActiveTool('highlight'))
    const input = document.createElement('input')
    document.body.appendChild(input)
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)
    try {
      act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      expect(result.current.activeTool).toBe('highlight')
      act(() => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      expect(result.current.activeTool).toBe('highlight')
      const prevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      prevented.preventDefault()
      act(() => document.body.dispatchEvent(prevented))
      expect(result.current.activeTool).toBe('highlight')
      dialog.remove()
      act(() => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      expect(result.current.activeTool).toBe('select')
    } finally {
      input.remove()
      dialog.remove()
    }
  })

  it('returns to select on Escape from a contenteditable editor', () => {
    const { result } = renderHook(() => useToolMode('select', 'note-1'))
    act(() => result.current.setActiveTool('highlight'))
    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    editor.tabIndex = 0
    document.body.appendChild(editor)
    try {
      act(() => editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      expect(result.current.activeTool).toBe('select')
    } finally {
      editor.remove()
    }
  })

  it('resets to the default tool when the document key changes', () => {
    const { result, rerender } = renderHook(({ key }) => useToolMode('select', key), {
      initialProps: { key: 'note-1' },
    })
    act(() => result.current.setActiveTool('highlight'))
    expect(result.current.activeTool).toBe('highlight')
    rerender({ key: 'note-2' })
    expect(result.current.activeTool).toBe('select')
  })

  it('returns to select when the active tool leaves the available top tools', () => {
    const allTools: ReadingActionId[] = ['select', 'highlight', 'translate-selection']
    const { result, rerender } = renderHook(
      ({ available }: { available: ReadingActionId[] }) => useToolMode('select', 'note-1', available),
      { initialProps: { available: allTools } },
    )
    act(() => result.current.setActiveTool('highlight'))
    expect(result.current.activeTool).toBe('highlight')

    rerender({ available: ['select', 'translate-selection'] })
    expect(result.current.activeTool).toBe('select')

    act(() => result.current.setActiveTool('translate-selection'))
    expect(result.current.activeTool).toBe('translate-selection')
    rerender({ available: allTools })
    expect(result.current.activeTool).toBe('translate-selection')
  })

  it('keeps an active note tool across a body reload and resets only when preferences remove it', () => {
    const { result, rerender } = renderHook(
      ({ preferences }) => useToolMode('select', 'note-1', topToolIdsFor('note', preferences)),
      { initialProps: { preferences: DEFAULT_TOOLBAR_PREFERENCES } },
    )
    act(() => result.current.setActiveTool('highlight'))
    expect(result.current.activeTool).toBe('highlight')

    rerender({ preferences: DEFAULT_TOOLBAR_PREFERENCES })
    expect(result.current.activeTool).toBe('highlight')

    rerender({ preferences: { ...DEFAULT_TOOLBAR_PREFERENCES, hidden: ['highlight'] } })
    expect(result.current.activeTool).toBe('select')
  })
})
