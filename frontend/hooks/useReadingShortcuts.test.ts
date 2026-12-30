import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useReadingShortcuts } from './useReadingShortcuts'
import type { ReadingActionCommands, ReadingActionId } from '../lib/actions/types'
import { DEFAULT_TOOLBAR_PREFERENCES } from '../lib/toolbarPreferences'

function capabilities(ids: ReadingActionId[]): ReadonlySet<ReadingActionId> {
  return new Set<ReadingActionId>(ids)
}

function renderShortcuts(overrides: Partial<Parameters<typeof useReadingShortcuts>[0]> = {}) {
  const onToolChange = vi.fn()
  const options: Parameters<typeof useReadingShortcuts>[0] = {
    enabled: true,
    panel: 'note',
    activeTool: 'select',
    onToolChange,
    capabilities: capabilities(['select', 'highlight', 'save-knowledge', 'ask-vibe']),
    commands: {},
    preferences: DEFAULT_TOOLBAR_PREFERENCES,
    ...overrides,
  }
  const hook = renderHook((props: Parameters<typeof useReadingShortcuts>[0]) => useReadingShortcuts(props), {
    initialProps: options,
  })
  return { ...hook, onToolChange }
}

describe('useReadingShortcuts', () => {
  it('triggers registry tool shortcuts with bare letters and toggles the active tool back to select', () => {
    const { onToolChange, rerender } = renderShortcuts()
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }))
    })
    expect(onToolChange).toHaveBeenLastCalledWith('highlight')

    rerender({
      enabled: true,
      panel: 'note',
      activeTool: 'highlight',
      onToolChange,
      capabilities: capabilities(['select', 'highlight', 'save-knowledge', 'ask-vibe']),
      commands: {},
      preferences: DEFAULT_TOOLBAR_PREFERENCES,
    })
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'H', bubbles: true }))
    })
    expect(onToolChange).toHaveBeenLastCalledWith('select')
  })

  it('returns to the plain selection state with V from an active tool', () => {
    const { onToolChange } = renderShortcuts({ activeTool: 'highlight' })
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true }))
    })
    expect(onToolChange).toHaveBeenLastCalledWith('select')
  })

  it('ignores shortcuts from inputs and contenteditable editors', () => {
    const { onToolChange } = renderShortcuts()
    const input = document.createElement('input')
    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    document.body.append(input, editor)
    try {
      act(() => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }))
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }))
      })
      expect(onToolChange).not.toHaveBeenCalled()
    } finally {
      input.remove()
      editor.remove()
    }
  })

  it('ignores modified keys and disabled handlers', () => {
    const { onToolChange, rerender } = renderShortcuts()
    for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey'] as const) {
      act(() => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', [modifier]: true, bubbles: true }))
      })
    }
    expect(onToolChange).not.toHaveBeenCalled()

    rerender({
      enabled: false,
      panel: 'note',
      activeTool: 'select',
      onToolChange,
      capabilities: capabilities(['select', 'highlight']),
      commands: {},
      preferences: DEFAULT_TOOLBAR_PREFERENCES,
    })
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }))
    })
    expect(onToolChange).not.toHaveBeenCalled()
  })

  it('binds shortcuts inside an HTML note iframe and ignores editable targets there', () => {
    const frame = document.createElement('iframe')
    document.body.append(frame)
    try {
      const frameDocument = frame.contentDocument
      expect(frameDocument).not.toBeNull()
      const frameInput = frameDocument!.createElement('input')
      frameDocument!.body.append(frameInput)
      const { onToolChange } = renderShortcuts({
        iframe: { current: frame },
        frameKey: 'task-1/note.html',
      })
      act(() => {
        frameDocument!.body.dispatchEvent(
          new frameDocument!.defaultView!.KeyboardEvent('keydown', { key: 'h', bubbles: true }),
        )
      })
      expect(onToolChange).toHaveBeenLastCalledWith('highlight')

      onToolChange.mockClear()
      act(() => {
        frameInput.dispatchEvent(
          new frameDocument!.defaultView!.KeyboardEvent('keydown', { key: 'h', bubbles: true }),
        )
      })
      expect(onToolChange).not.toHaveBeenCalled()
    } finally {
      frame.remove()
    }
  })

  it('ignores IME composition and repeated keydown events', () => {
    const { onToolChange } = renderShortcuts()
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', isComposing: true, bubbles: true }))
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', repeat: true, bubbles: true }))
    })
    expect(onToolChange).not.toHaveBeenCalled()
  })

  it('does not trigger shortcuts while a dialog is open', () => {
    const { onToolChange } = renderShortcuts()
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.append(dialog)
    try {
      act(() => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }))
      })
      expect(onToolChange).not.toHaveBeenCalled()
    } finally {
      dialog.remove()
    }
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }))
    })
    expect(onToolChange).toHaveBeenLastCalledWith('highlight')
  })

  it('removes both parent and iframe listeners on unmount', () => {
    const frame = document.createElement('iframe')
    document.body.append(frame)
    try {
      const frameDocument = frame.contentDocument
      expect(frameDocument).not.toBeNull()
      const { onToolChange, unmount } = renderShortcuts({
        iframe: { current: frame },
        frameKey: 'task-1/note.html',
      })
      act(() => {
        frameDocument!.body.dispatchEvent(
          new frameDocument!.defaultView!.KeyboardEvent('keydown', { key: 'h', bubbles: true }),
        )
      })
      expect(onToolChange).toHaveBeenCalledTimes(1)
      onToolChange.mockClear()
      unmount()
      act(() => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }))
        frameDocument!.body.dispatchEvent(
          new frameDocument!.defaultView!.KeyboardEvent('keydown', { key: 'h', bubbles: true }),
        )
      })
      expect(onToolChange).not.toHaveBeenCalled()
    } finally {
      frame.remove()
    }
  })

  it('uses panel capabilities and preferences to decide which shortcuts exist', () => {
    const commands: ReadingActionCommands = {}
    const paper = renderShortcuts({
      panel: 'paper',
      capabilities: capabilities(['select', 'highlight', 'translate-selection', 'annotate', 'add-to-chat']),
      commands,
    })
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }))
    })
    expect(paper.onToolChange).toHaveBeenLastCalledWith('translate-selection')
    paper.unmount()

    const hidden = renderShortcuts({
      capabilities: capabilities(['select', 'highlight']),
      preferences: { ...DEFAULT_TOOLBAR_PREFERENCES, hidden: ['highlight'] },
      commands,
    })
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }))
    })
    expect(hidden.onToolChange).not.toHaveBeenCalled()
  })
})
