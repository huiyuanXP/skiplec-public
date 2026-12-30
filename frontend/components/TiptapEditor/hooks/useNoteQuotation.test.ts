import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useNoteQuotation } from './useNoteQuotation'

// Create a mock editor with a real DOM element
function createMockEditor() {
  const editorDom = document.createElement('div')
  editorDom.className = 'ProseMirror'
  document.body.appendChild(editorDom)

  return {
    editor: {
      view: {
        dom: editorDom,
      },
    } as any,
    editorDom,
    cleanup: () => {
      document.body.removeChild(editorDom)
    },
  }
}

describe('useNoteQuotation', () => {
  let mockEditorSetup: ReturnType<typeof createMockEditor>

  beforeEach(() => {
    mockEditorSetup = createMockEditor()
  })

  afterEach(() => {
    mockEditorSetup.cleanup()
    vi.restoreAllMocks()
  })

  it('returns initial null quotedContext', () => {
    const { result } = renderHook(() => useNoteQuotation({ editor: mockEditorSetup.editor }))

    expect(result.current.quotedContext).toBeNull()
  })

  it('provides clearQuotedContext function', () => {
    const { result } = renderHook(() => useNoteQuotation({ editor: mockEditorSetup.editor }))

    expect(typeof result.current.clearQuotedContext).toBe('function')
  })

  it('provides confirmQuotedContext function', () => {
    const { result } = renderHook(() => useNoteQuotation({ editor: mockEditorSetup.editor }))

    expect(typeof result.current.confirmQuotedContext).toBe('function')
  })

  it('copies a selection across a card without the card', () => {
    const { editorDom } = mockEditorSetup
    editorDom.innerHTML =
      '<p>Before the card.</p><note-chapter-end data-note-overlay><div>Quick Check: the hidden quiz text</div></note-chapter-end><p>After the card.</p>'
    renderHook(() => useNoteQuotation({ editor: mockEditorSetup.editor }))
    const [before, after] = editorDom.querySelectorAll('p')
    window.getSelection()?.setBaseAndExtent(before.firstChild as Text, 0, after.firstChild as Text, 15)
    const setData = vi.fn()

    const copy = Object.assign(new Event('copy', { bubbles: true, cancelable: true }), { clipboardData: { setData } })
    act(() => {
      editorDom.dispatchEvent(copy)
    })

    expect(setData).toHaveBeenCalledTimes(1)
    const [type, text] = setData.mock.calls[0]
    expect(type).toBe('text/plain')
    expect(text).toContain('Before the card.')
    expect(text).toContain('After the card.')
    expect(text).not.toMatch(/Quick Check|hidden quiz text/)
  })

  it.each(['copy', 'cut'])('keeps indentation and literal dollars on %s inside a code block', (type) => {
    const { editorDom, editor } = mockEditorSetup
    editorDom.innerHTML = '<pre><code>start\n  echo $HOME\nend</code></pre>'
    editorDom.addEventListener(type, (event) => event.preventDefault())
    renderHook(() => useNoteQuotation({ editor }))
    const text = editorDom.querySelector('code')!.firstChild!
    window.getSelection()?.setBaseAndExtent(text, 6, text, 18)
    const setData = vi.fn()
    editorDom.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { clipboardData: { setData } }))
    expect(setData).toHaveBeenCalledWith('text/plain', '  echo $HOME')
  })

  it('writes Markdown captured before ProseMirror removes the cut selection', () => {
    const { editorDom, editor } = mockEditorSetup
    editorDom.innerHTML = '<p>See <img src="slides_img/chart.png" alt="Chart"></p>'
    editorDom.addEventListener('cut', (event) => {
      event.clipboardData?.setData('text/plain', 'See ')
      event.clipboardData?.setData('text/html', '<p data-pm-slice="1 1 []">See <img src="slides_img/chart.png"></p>')
      event.preventDefault()
      editorDom.replaceChildren()
    })
    renderHook(() => useNoteQuotation({ editor }))
    window.getSelection()?.selectAllChildren(editorDom)
    const setData = vi.fn()
    const cut = Object.assign(new Event('cut', { bubbles: true, cancelable: true }), { clipboardData: { setData } })
    editorDom.dispatchEvent(cut)

    expect(editorDom).toBeEmptyDOMElement()
    expect(setData).toHaveBeenCalledTimes(3)
    expect(setData).toHaveBeenLastCalledWith('text/plain', 'See ![Chart](slides_img/chart.png)')
  })

  it('leaves the clipboard alone when a read-only editor skips cut', () => {
    const { editorDom, editor } = mockEditorSetup
    editorDom.innerHTML = '<p>Keep <strong>this</strong></p>'
    renderHook(() => useNoteQuotation({ editor }))
    window.getSelection()?.selectAllChildren(editorDom)
    const setData = vi.fn()
    const cut = Object.assign(new Event('cut', { bubbles: true, cancelable: true }), { clipboardData: { setData } })

    expect(editorDom.dispatchEvent(cut)).toBe(true)
    expect(setData).not.toHaveBeenCalled()
  })

  it.each(['copy', 'cut'])('leaves %s inside a note overlay to its own handler', (type) => {
    const { editorDom, editor } = mockEditorSetup
    const overlay = document.createElement('div')
    overlay.dataset.noteOverlay = ''
    overlay.textContent = 'Quiz text'
    editorDom.appendChild(overlay)
    overlay.addEventListener(type, (event) => event.preventDefault())
    renderHook(() => useNoteQuotation({ editor }))
    window.getSelection()?.selectAllChildren(overlay)
    const setData = vi.fn()
    const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clipboardData: { setData } })
    overlay.dispatchEvent(event)

    expect(setData).not.toHaveBeenCalled()
  })

  it('does nothing when editor is null', () => {
    const { result } = renderHook(() => useNoteQuotation({ editor: null }))

    expect(result.current.quotedContext).toBeNull()
  })

  it('does nothing when disabled', () => {
    const { result } = renderHook(() => useNoteQuotation({ editor: mockEditorSetup.editor, enabled: false }))

    expect(result.current.quotedContext).toBeNull()
  })

  it('clearQuotedContext sets quotedContext to null', () => {
    const { result } = renderHook(() => useNoteQuotation({ editor: mockEditorSetup.editor }))

    act(() => {
      result.current.clearQuotedContext()
    })

    expect(result.current.quotedContext).toBeNull()
  })

  it('captures text selection on mouseup within editor', () => {
    const { editorDom } = mockEditorSetup

    // Add some text content
    editorDom.innerHTML = '<p>Hello world this is selected text</p>'

    const { result } = renderHook(() => useNoteQuotation({ editor: mockEditorSetup.editor }))

    // Simulate a text selection within the editor DOM
    const textNode = editorDom.querySelector('p')!.firstChild!
    const range = document.createRange()
    range.setStart(textNode, 0)
    range.setEnd(textNode, 11) // "Hello world"

    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    // Fire mouseup on the editor element
    act(() => {
      editorDom.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })

    expect(result.current.quotedContext).not.toBeNull()
    expect(result.current.quotedContext!.text).toBe('Hello world')
  })

  it('ignores collapsed selection on mouseup', () => {
    const { editorDom } = mockEditorSetup

    editorDom.innerHTML = '<p>Hello world</p>'

    const { result } = renderHook(() => useNoteQuotation({ editor: mockEditorSetup.editor }))

    // Create a collapsed (empty) selection
    const textNode = editorDom.querySelector('p')!.firstChild!
    const range = document.createRange()
    range.setStart(textNode, 0)
    range.collapse(true) // collapsed = no text selected

    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    act(() => {
      editorDom.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })

    expect(result.current.quotedContext).toBeNull()
  })

  it('enriches text with image descriptions', () => {
    const { editorDom } = mockEditorSetup
    editorDom.innerHTML = '<p>Text content</p><img src="slides_img/page_001.png" alt="slide">'

    const imageDescriptions = {
      slides: { page_001: { brief_summary: 'Title slide' } },
      frames: null,
    }

    const { result } = renderHook(() =>
      useNoteQuotation({
        editor: mockEditorSetup.editor,
        imageDescriptions,
      }),
    )

    // Select the entire content
    const range = document.createRange()
    range.selectNodeContents(editorDom)

    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    act(() => {
      editorDom.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })

    expect(result.current.quotedContext).not.toBeNull()
    expect(result.current.quotedContext!.text).toContain('[Image: Title slide]')
  })

  it('ignores selection outside editor DOM', () => {
    const { editorDom } = mockEditorSetup

    // Create an outside element
    const outsideDiv = document.createElement('div')
    outsideDiv.textContent = 'Outside text'
    document.body.appendChild(outsideDiv)

    editorDom.innerHTML = '<p>Inside text</p>'

    const { result } = renderHook(() => useNoteQuotation({ editor: mockEditorSetup.editor }))

    // Select text in the outside element
    const textNode = outsideDiv.firstChild!
    const range = document.createRange()
    range.setStart(textNode, 0)
    range.setEnd(textNode, 7) // "Outside"

    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    act(() => {
      editorDom.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })

    expect(result.current.quotedContext).toBeNull()

    document.body.removeChild(outsideDiv)
  })

  it('cleans up event listener on unmount', () => {
    const { editorDom } = mockEditorSetup
    const removeEventListenerSpy = vi.spyOn(editorDom, 'removeEventListener')

    const { unmount } = renderHook(() => useNoteQuotation({ editor: mockEditorSetup.editor }))

    unmount()

    expect(removeEventListenerSpy).toHaveBeenCalledWith('mouseup', expect.any(Function))
    expect(removeEventListenerSpy).toHaveBeenCalledWith('copy', expect.any(Function))
    expect(removeEventListenerSpy).toHaveBeenCalledWith('cut', expect.any(Function), true)
    expect(removeEventListenerSpy).toHaveBeenCalledWith('cut', expect.any(Function))
  })

  it('cleans up event listener when disabled changes to false', () => {
    const { editorDom } = mockEditorSetup
    const removeEventListenerSpy = vi.spyOn(editorDom, 'removeEventListener')

    const { rerender } = renderHook(({ enabled }) => useNoteQuotation({ editor: mockEditorSetup.editor, enabled }), {
      initialProps: { enabled: true },
    })

    rerender({ enabled: false })

    expect(removeEventListenerSpy).toHaveBeenCalledWith('mouseup', expect.any(Function))
  })

  it('defaults imageDescriptions to nulls when not provided', () => {
    const { editorDom } = mockEditorSetup
    editorDom.innerHTML = '<p>Text</p><img src="slides_img/page_001.png">'

    const { result } = renderHook(() => useNoteQuotation({ editor: mockEditorSetup.editor }))

    // Select all
    const range = document.createRange()
    range.selectNodeContents(editorDom)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    act(() => {
      editorDom.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })

    // Should still work but without image descriptions
    expect(result.current.quotedContext).not.toBeNull()
    expect(result.current.quotedContext!.text).not.toContain('[Image:')
  })

  it('copies selection as markdown with image descriptions', () => {
    const { editorDom } = mockEditorSetup
    editorDom.innerHTML = '<p>Hello</p><button class="citation-pill" data-citation-page="1">p.1</button>'

    const imageDescriptions = {
      slides: { page_001: { brief_summary: 'Title slide' } },
      frames: null,
    }

    renderHook(() =>
      useNoteQuotation({
        editor: mockEditorSetup.editor,
        imageDescriptions,
      }),
    )

    const range = document.createRange()
    range.selectNodeContents(editorDom)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    const setData = vi.fn()
    const copyEvent = new Event('copy', { bubbles: true, cancelable: true }) as ClipboardEvent
    Object.defineProperty(copyEvent, 'clipboardData', {
      value: { setData },
      configurable: true,
    })

    const notCancelled = editorDom.dispatchEvent(copyEvent)

    expect(notCancelled).toBe(false)
    expect(setData).toHaveBeenCalledWith('text/plain', expect.stringContaining('[Image: Title slide]'))
    expect(setData).toHaveBeenCalledWith('text/plain', expect.stringContaining('p.1'))
  })
})
