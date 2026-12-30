import { act, fireEvent, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VibeBranchNode } from '../../services/api/vibeStudyApi'
import { collectRenderedText, locatePassage, offsetsForRange } from './renderedText'
import { findMatches } from '../../components/DocumentFind/documentSearch'
import { StudyAnchors } from './StudyAnchors'

class HighlightSet extends Set<Range> {
  constructor(...ranges: Range[]) {
    super(ranges)
  }
}

const highlights = new Map<string, HighlightSet>()
const open = vi.fn()
const passage = (extra: Partial<VibeBranchNode> = {}): VibeBranchNode => ({
  id: 'second',
  parent_id: null,
  anchor_source: 'note',
  anchor_text: 'Cache',
  anchor_start: 9,
  answer: 'A copy.',
  diagram: null,
  model: 'sample',
  created_at: '2026-12-14',
  ...extra,
})

function Surface({ roots, editor = false }: { roots: VibeBranchNode[]; editor?: boolean }) {
  const scroll = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  return (
    <div ref={scroll}>
      <button>Cache</button>
      <div ref={body} className={editor ? 'tiptap' : undefined} data-testid="body">
        <p>📚 Cache</p>
        <p>
          <strong>Ca</strong>che and <a href="#details">link</a>
        </p>
      </div>
      <StudyAnchors roots={roots} scrollerRef={scroll} rootRef={editor ? undefined : body} onOpen={open} />
    </div>
  )
}

function installRects(view: typeof window) {
  const saved = Object.getOwnPropertyDescriptor(view.Range.prototype, 'getClientRects')
  Object.defineProperty(view.Range.prototype, 'getClientRects', {
    configurable: true,
    value: () => [new DOMRect(20, 40, 70, 18)],
  })
  return () => {
    if (saved) Object.defineProperty(view.Range.prototype, 'getClientRects', saved)
    else Reflect.deleteProperty(view.Range.prototype, 'getClientRects')
  }
}
let restore: () => void
const position = { clientX: 35, clientY: 45 }
const ranges = (registry = highlights) => Array.from(Array.from(registry.values())[0] ?? [])

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('CSS', { highlights })
  vi.stubGlobal('Highlight', HighlightSet)
  restore = installRects(window)
})

afterEach(() => {
  restore()
  window.getSelection()?.removeAllRanges()
  highlights.clear()
  open.mockClear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('StudyAnchors', () => {
  it.each([true, false])(
    'reopens only the captured occurrence across inline formatting without changing the body (editor %s)',
    (editor) => {
      const { getByTestId, unmount } = render(
        <Surface
          editor={editor}
          roots={[
            passage(),
            passage({ id: 'child', parent_id: 'second' }),
            passage({ id: 'from-diagram', anchor_source: 'diagram' }),
            passage({ id: 'missing', anchor_text: 'no longer here' }),
          ]}
        />,
      )
      const body = getByTestId('body')
      const [first, second] = body.querySelectorAll('p')
      const painted = ranges()
      expect(painted).toHaveLength(1)
      expect(painted[0].toString()).toBe('Cache')
      expect(second.contains(painted[0].startContainer)).toBe(true)
      expect(second.querySelectorAll('*')).toHaveLength(2)
      fireEvent.click(first, position)
      expect(open).not.toHaveBeenCalled()
      fireEvent.click(second, position)
      expect(open).toHaveBeenCalledWith('second')
      const name = Array.from(highlights.keys())[0]
      expect(document.head.textContent).toContain('::highlight(' + name + ')')
      // A passage running across a note overlay tints the note's text, not the card or translation between.
      expect(document.head.textContent).toMatch(
        new RegExp(`\\[data-note-overlay\\] \\*::highlight\\(${name}\\) \\{[^}]*background-color: transparent`),
      )
      unmount()
      expect(highlights.size).toBe(0)
      expect(document.head.textContent).not.toContain('::highlight(' + name + ')')
    },
  )

  it('leaves knowledge popovers, links, dragging, native selection and editing gestures in control', () => {
    const { getByTestId, getByRole } = render(
      <Surface editor roots={[passage(), passage({ id: 'link', anchor_start: 19, anchor_text: 'link' })]} />,
    )
    const p = getByTestId('body').querySelectorAll('p')[1]
    const known = document.createRange()
    known.selectNodeContents(p)
    highlights.set('knowledge-term', new HighlightSet(known))
    fireEvent.click(p, position)
    highlights.delete('knowledge-term')
    fireEvent.click(getByRole('link'), position)
    fireEvent.click(p, { ...position, metaKey: true })
    fireEvent.click(p, { clientX: 26, clientY: 16 })
    fireEvent.mouseDown(p, { clientX: 5, clientY: 11 })
    fireEvent.click(p, position)
    fireEvent.mouseDown(p, position)
    window.getSelection()?.addRange(known)
    fireEvent.click(p, position)
    expect(open).not.toHaveBeenCalled()
    window.getSelection()?.removeAllRanges()
    fireEvent.mouseDown(p, position)
    fireEvent.click(p, position)
    expect(open).toHaveBeenCalledTimes(1)
  })

  it.each(['CacheCache', 'Cache Cache'])('locates a cross-block quote %s but keeps real word boundaries', (text) => {
    render(
      <Surface
        roots={[passage({ anchor_text: text, anchor_start: 3 }), passage({ id: 'missing', anchor_text: 'Cacheand' })]}
      />,
    )
    expect(ranges().map((range) => range.toString())).toEqual(['CacheCache'])
  })

  it.each([
    ['<p>line<br><br>next</p>', 'linenext', 0],
    ['<p>a<br><br>b</p>', 'ab', 0],
    ['<p>xx one</p><p>two</p>', 'onetwo', 12],
  ] as const)('shares passage boundaries across selection, underline and reveal for %s', (html, text, start) => {
    const root = document.createElement('div')
    root.innerHTML = html
    const ref = { current: root }
    render(
      <StudyAnchors
        roots={[passage({ anchor_text: text, anchor_start: start })]}
        scrollerRef={ref}
        rootRef={ref}
        onOpen={open}
      />,
    )
    const [underline] = ranges()
    expect(underline?.toString()).toBe(text)
    const result = findMatches(root, text, { query: text, start, passage: true, noteId: 'n', requestId: 1 })
    const hit = result.hits[result.index]
    expect(underline.compareBoundaryPoints(Range.START_TO_START, hit.range)).toBe(0)
    expect(underline.compareBoundaryPoints(Range.END_TO_END, hit.range)).toBe(0)
    const rendered = collectRenderedText(root)
    expect(rendered && locatePassage(rendered, text, { start: 0 })?.start).toBe(hit.start)
    fireEvent.click(root, position)
    expect(open).toHaveBeenCalledWith('second')
  })

  it('keeps a highlight crossing a failed image locatable', () => {
    const root = document.createElement('div')
    root.innerHTML =
      '<p>Alpha paragraph.</p><span role="alert">Failed to load image<span>Diagram</span></span><p>Beta paragraph.</p>'
    const ref = { current: root }
    render(
      <StudyAnchors
        roots={[passage({ anchor_text: 'paragraph.\nBeta', anchor_start: 6 })]}
        scrollerRef={ref}
        rootRef={ref}
        onOpen={open}
      />,
    )
    const [underline] = ranges()
    const rendered = collectRenderedText(root)
    expect(underline && rendered && offsetsForRange(rendered, underline)).toEqual({ start: 6, end: 21 })
    fireEvent.click(root, position)
    expect(open).toHaveBeenCalledWith('second')
  })

  it('keeps the note editable without a custom highlight API', () => {
    vi.stubGlobal('CSS', {})
    const { getByTestId } = render(<Surface editor roots={[passage()]} />)
    const body = getByTestId('body')
    fireEvent.click(body, position)
    expect(open).not.toHaveBeenCalled()
    expect(body).toHaveTextContent('Cache')
  })

  it('tracks a changed block, then clears an erased anchor and a removed branch', async () => {
    const { getByTestId, rerender } = render(<Surface roots={[passage()]} />)
    const body = getByTestId('body')
    body.prepend(document.createTextNode('Hi!'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1800)
    })
    expect(body.querySelectorAll('p')[1].contains(ranges()[0]?.startContainer)).toBe(true)
    body.textContent = 'Nothing'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1800)
    })
    expect(highlights.size).toBe(0)
    body.textContent = 'Cache'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1800)
    })
    expect(ranges()[0]?.toString()).toBe('Cache')
    rerender(<Surface roots={[]} />)
    expect(highlights.size).toBe(0)
  })

  it('uses the iframe document on load and cleans up its own styles, ranges and click listeners', () => {
    const iframe = document.createElement('iframe')
    document.body.appendChild(iframe)
    const doc = iframe.contentDocument
    const view = doc?.defaultView
    if (!doc || !view) throw new Error('Missing iframe')
    const registry = new Map<string, HighlightSet>()
    Object.defineProperty(view, 'CSS', { value: { highlights: registry } })
    Object.defineProperty(view, 'Highlight', { value: HighlightSet })
    const cleanup = installRects(view)
    try {
      const { unmount } = render(<StudyAnchors roots={[passage()]} onOpen={open} iframeRef={{ current: iframe }} />)
      doc.body.textContent = 'Cache'
      fireEvent.load(iframe)
      expect(ranges(registry)[0]?.toString()).toBe('Cache')
      expect(highlights.size).toBe(0)
      fireEvent.click(doc.body, position)
      expect(open).toHaveBeenCalledWith('second')
      unmount()
      fireEvent.click(doc.body, position)
      expect(open).toHaveBeenCalledTimes(1)
      expect(registry.size).toBe(0)
      expect(doc.head.textContent).not.toContain('::highlight')
    } finally {
      cleanup()
      iframe.remove()
    }
  })
})
