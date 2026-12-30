import { act, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/core'
import { TiptapEditor } from './index'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../lib/mermaid', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/mermaid')>()),
  renderMermaidSvg: vi.fn(async () => '<svg></svg>'),
}))

function selectedText(editor: Editor): string {
  const { from, to } = editor.state.selection
  return editor.state.doc.textBetween(from, to)
}

describe('TiptapEditor DOM selection sync', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    window.getSelection()?.removeAllRanges()
  })

  it('syncs a longer browser selection into editor state synchronously on keyup', async () => {
    vi.stubEnv('VITE_ENABLE_NOTE_EDIT', 'true')
    const { container, unmount } = render(
      <TiptapEditor
        content="<p>plain <strong>bold</strong></p>"
        editable
        showToolbar={false}
        autoSaveEnabled={false}
      />,
    )
    try {
      const dom = await waitFor(() => {
        const element = container.querySelector<HTMLElement>('.tiptap')
        expect(element).toBeTruthy()
        return element as HTMLElement
      })
      const editor = (dom as unknown as { editor: Editor }).editor
      const paragraph = dom.querySelector('p')
      const plain = paragraph?.firstChild
      const bold = paragraph?.querySelector('strong')?.firstChild
      if (!paragraph || plain?.nodeType !== Node.TEXT_NODE || bold?.nodeType !== Node.TEXT_NODE) {
        throw new Error('missing editor text nodes')
      }

      act(() => editor.commands.setTextSelection({ from: 1, to: 4 }))
      expect(selectedText(editor)).toBe('pla')

      vi.useFakeTimers()
      act(() => editor.view.focus())
      const selection = window.getSelection()
      if (!selection) throw new Error('missing window selection')
      const range = document.createRange()
      range.setStart(plain, 2)
      range.setEnd(bold, 2)
      selection.removeAllRanges()
      selection.addRange(range)
      expect(selection.toString()).toBe('ain bo')
      expect(selectedText(editor)).toBe('pla')

      act(() => {
        dom.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }))
      })
      expect(selectedText(editor)).toBe('ain bo')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(25)
      })

      expect(selectedText(editor)).toBe('ain bo')
      expect(selection.toString()).toBe('ain bo')
    } finally {
      unmount()
    }
  })
})
