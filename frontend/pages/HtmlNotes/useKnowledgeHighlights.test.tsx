import '../../test/pointerEvent'
import { act, fireEvent, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useKnowledgeHighlights } from './useKnowledgeHighlights'

const matchKnowledgeText = vi.fn()
vi.mock('../../services/api', () => ({
  apiService: { matchKnowledgeText: (...args: unknown[]) => matchKnowledgeText(...args) },
}))

const text = 'alpha beta alpha'
const alpha = {
  point: { id: 'a', term: 'alpha', mastery: 50, needs_attention: true },
  occurrences: [
    { start: 0, end: 5 },
    { start: 11, end: 16 },
  ],
}
const beta = { point: { id: 'b', term: 'beta', mastery: 99, needs_attention: true }, occurrences: [{ start: 6, end: 10 }] }

function box(top: number, height = 20) {
  return { left: 0, right: 100, width: 100, top, bottom: top + height, height } as DOMRect
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('CSS', { highlights: new Map() })
  vi.stubGlobal('Highlight', class {})
  matchKnowledgeText.mockResolvedValue({ point_count: 2, matches: [beta, alpha] })
  Range.prototype.getBoundingClientRect = function () {
    return box(this.startOffset * 10)
  }
  Range.prototype.getClientRects = function () {
    return [this.getBoundingClientRect()] as unknown as DOMRectList
  }
})

afterEach(() => {
  document.getSelection()?.removeAllRanges()
  document.documentElement.removeAttribute('data-note-tool-drag')
  Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
  Reflect.deleteProperty(Range.prototype, 'getClientRects')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function setup(editable = false) {
  const { container: scroller, getByText } = render(<p className="tiptap">{text}</p>)
  scroller.getBoundingClientRect = () => box(0, 100)
  const ref = { current: scroller }
  const { result } = renderHook(() => useKnowledgeHighlights(ref, { taskId: 'note', editable }))
  await advance(400)
  const move = (clientY: number, init: PointerEventInit = {}) =>
    fireEvent.pointerMove(scroller, { pointerType: 'mouse', clientX: 10, clientY, ...init })
  return { scroller, paragraph: getByText(text), result, move }
}

function shortcut(extra: KeyboardEventInit = {}) {
  return fireEvent.keyDown(document, { code: 'KeyK', key: '˚', altKey: true, ...extra })
}

describe('knowledge term previews', () => {
  it('coalesces motion per frame and counts dwell time across moves on the same occurrence', async () => {
    const { result, scroller, move } = await setup()
    const measure = vi.spyOn(Range.prototype, 'getClientRects')
    move(70)
    move(10)
    await advance(16)
    expect(measure).toHaveBeenCalledTimes(1)
    expect(scroller).toHaveAttribute('data-over-term')
    move(15)
    await advance(299)
    expect(result.current.active).toBeNull()
    await advance(1)
    expect(result.current.active).toMatchObject({ pointId: 'a', term: 'alpha', via: 'hover' })
    move(70)
    await advance(290)
    expect(result.current.active?.term).toBe('alpha')
    await advance(30)
    expect(result.current.active?.term).toBe('beta')
  })

  it('skips measuring term fragments in a paragraph outside the pointer', async () => {
    const { move, paragraph, result } = await setup()
    paragraph.getBoundingClientRect = () => box(500)
    const measure = vi.spyOn(Range.prototype, 'getClientRects')
    move(10)
    await advance(500)
    expect(measure).not.toHaveBeenCalled()
    expect(result.current.active).toBeNull()
  })

  it('keeps the preview open across the gap and closes 300 ms after leaving the card', async () => {
    const { result, scroller, move } = await setup()
    move(10)
    await advance(320)
    move(35)
    await advance(200)
    expect(scroller).not.toHaveAttribute('data-over-term')
    result.current.cardHover.onPointerOver()
    await advance(500)
    expect(result.current.active?.term).toBe('alpha')
    result.current.cardHover.onPointerLeave()
    await advance(299)
    expect(result.current.active).not.toBeNull()
    await advance(1)
    expect(result.current.active).toBeNull()
  })

  it('stays open when a resizing card slides over the resting pointer and away', async () => {
    const { move, result, scroller } = await setup()
    move(10)
    await advance(320)
    fireEvent.pointerLeave(scroller)
    result.current.cardHover.onPointerOver()
    result.current.cardHover.onPointerLeave()
    fireEvent.pointerOver(scroller, { pointerType: 'mouse', clientX: 10, clientY: 10 })
    await advance(500)
    expect(result.current.active?.term).toBe('alpha')

    act(() => result.current.close())
    fireEvent.pointerOver(scroller, { pointerType: 'mouse', clientX: 10, clientY: 10 })
    await advance(500)
    expect(result.current.active).toBeNull()
  })

  it('closes after leaving the term without entering the card', async () => {
    const { move, result, scroller } = await setup()
    move(10)
    await advance(320)
    expect(result.current.active?.via).toBe('hover')
    fireEvent.pointerLeave(scroller)
    await advance(300)
    expect(result.current.active).toBeNull()
  })

  it.each(['leave', 'scroll', 'type', 'press'])('cancels an unfinished hover on %s', async (reason) => {
    const { scroller, move, result } = await setup()
    move(10)
    await advance(180)
    if (reason === 'leave') fireEvent.pointerLeave(scroller)
    if (reason === 'scroll') fireEvent.scroll(scroller)
    if (reason === 'type') fireEvent.keyDown(document, { key: 'a' })
    if (reason === 'press') fireEvent.pointerDown(scroller, { buttons: 1 })
    await advance(500)
    expect(result.current.active).toBeNull()
  })

  it('does not open when the pointer crosses a term on the way to plain text', async () => {
    const { move, result } = await setup()
    move(10)
    await advance(200)
    move(35)
    await advance(500)
    expect(result.current.active).toBeNull()
  })

  it.each(['touch', 'pen', 'drag', 'selection', 'reading tool'])('skips hover for %s', async (gesture) => {
    const { move, paragraph, result } = await setup()
    if (gesture === 'selection') document.getSelection()?.selectAllChildren(paragraph)
    if (gesture === 'reading tool') document.documentElement.setAttribute('data-note-tool-drag', '')
    move(10, {
      pointerType: gesture === 'touch' || gesture === 'pen' ? gesture : 'mouse',
      buttons: gesture === 'drag' ? 1 : 0,
    })
    await advance(500)
    expect(result.current.active).toBeNull()
  })

  it.each(['pin', 'click'])('keeps the same term after %s even when hovering another term', async (action) => {
    const { scroller, move, result } = await setup()
    move(10)
    await advance(320)
    if (action === 'pin') result.current.pin()
    else fireEvent.click(scroller, { clientX: 10, clientY: 10 })
    fireEvent.pointerLeave(scroller)
    await advance(500)
    move(70)
    await advance(500)
    expect(result.current.active?.term).toBe('alpha')
  })

  it('uses the click after a touch tap and respects editor drags', async () => {
    const { scroller, result } = await setup(true)
    fireEvent.mouseDown(scroller, { clientX: 50, clientY: 70 })
    fireEvent.click(scroller, { clientX: 10, clientY: 70 })
    expect(result.current.active).toBeNull()
    fireEvent.pointerDown(scroller, { pointerType: 'touch' })
    fireEvent.mouseDown(scroller, { clientX: 10, clientY: 70 })
    fireEvent.click(scroller, { clientX: 10, clientY: 70 })
    expect(result.current.active).toMatchObject({ term: 'beta', via: 'press' })
  })

  it('reanchors at the nearest matching offset after DOM replacement and closes when the term disappears', async () => {
    const { scroller, paragraph, result } = await setup()
    fireEvent.click(scroller, { clientX: 10, clientY: 120 })
    const original = result.current.active?.range
    paragraph.textContent = text
    await advance(500)
    expect(result.current.active?.range).not.toBe(original)
    expect(result.current.active?.range.startContainer).toBe(paragraph.firstChild)
    expect(result.current.active?.range.startOffset).toBe(11)
    matchKnowledgeText.mockResolvedValue({ point_count: 1, matches: [beta] })
    act(result.current.refresh)
    await advance(500)
    expect(result.current.active).toBeNull()
  })

  it.each([
    ['same occurrence', [beta, alpha], 10, 0],
    ['nearest occurrence', [alpha, beta], 120, 11],
  ])('keeps a waiting hover across a re-match onto the %s', async (_, matches, clientY, startOffset) => {
    const { move, result } = await setup()
    move(clientY)
    await advance(100)
    matchKnowledgeText.mockResolvedValue({ point_count: 2, matches })
    act(result.current.refresh)
    await advance(215)
    expect(result.current.active).toBeNull()
    await advance(1)
    expect(result.current.active).toMatchObject({ pointId: 'a', term: 'alpha', via: 'hover' })
    expect(result.current.active?.range.startOffset).toBe(startOffset)
  })

  it('leaves the waiting hover unopened when a re-match moves the term away from the pointer', async () => {
    const { move, result } = await setup()
    move(10)
    await advance(100)
    matchKnowledgeText.mockResolvedValue({
      point_count: 1,
      matches: [{ ...alpha, occurrences: [{ start: 11, end: 16 }] }],
    })
    act(result.current.refresh)
    await advance(500)
    expect(result.current.active).toBeNull()
  })

  it('cancels a waiting hover when the re-match drops the term', async () => {
    const { move, result } = await setup()
    move(10)
    await advance(100)
    matchKnowledgeText.mockResolvedValue({ point_count: 1, matches: [beta] })
    act(result.current.refresh)
    await advance(500)
    expect(result.current.active).toBeNull()
  })

  it('opens the waiting term when a re-match drops only the open card term', async () => {
    const { move, result } = await setup()
    move(10)
    await advance(320)
    expect(result.current.active?.term).toBe('alpha')
    move(70)
    await advance(100)
    matchKnowledgeText.mockResolvedValue({ point_count: 1, matches: [beta] })
    act(result.current.refresh)
    await advance(215)
    expect(result.current.active).toBeNull()
    await advance(1)
    expect(result.current.active).toMatchObject({ pointId: 'b', term: 'beta', via: 'hover' })
  })
})

describe('keyboard navigation of highlighted terms', () => {
  it('starts in the viewport, scrolls to the next occurrence in document order and wraps', async () => {
    const { result, scroller, move } = await setup()
    scroller.getBoundingClientRect = () => box(50, 50)
    expect(result.current.hasHighlights).toBe(true)
    expect(shortcut()).toBe(false)
    expect(result.current.active).toMatchObject({ term: 'beta', via: 'keyboard' })
    move(10)
    await advance(500)
    expect(result.current.active?.term).toBe('beta')
    shortcut()
    expect(result.current.active?.range.startOffset).toBe(11)
    expect(scroller.scrollTop).toBeGreaterThan(0)
    act(result.current.openNext)
    expect(result.current.active?.range.startOffset).toBe(0)
  })

  it.each([
    [7, 7, 6],
    [12, 14, 11],
    [5, 5, 6],
  ])('starts from a caret or selection at %i–%i', async (start, end, expected) => {
    const { result, paragraph } = await setup()
    const node = paragraph.firstChild
    if (!node) throw new Error('Expected rendered note text')
    document.getSelection()?.setBaseAndExtent(node, start, node, end)
    shortcut()
    expect(result.current.active?.range.startOffset).toBe(expected)
  })

  it('scrolls a wide container horizontally to bring the next term into view', async () => {
    Range.prototype.getBoundingClientRect = function () {
      const left = this.startOffset * 10
      return { left, right: left + 100, width: 100, top: 0, bottom: 20, height: 20 } as DOMRect
    }
    const { container } = render(
      <div>
        <div data-testid="wide">
          <p className="tiptap">{text}</p>
        </div>
      </div>,
    )
    const scroller = container
    scroller.getBoundingClientRect = () => box(0, 100)
    const wide = container.querySelector('[data-testid="wide"]') as HTMLElement
    wide.getBoundingClientRect = () => box(0, 100)
    Object.defineProperty(wide, 'scrollWidth', { value: 500 })
    Object.defineProperty(wide, 'clientWidth', { value: 100 })
    const ref = { current: scroller }
    const { result } = renderHook(() => useKnowledgeHighlights(ref, { taskId: 'note', editable: false }))
    await advance(400)
    shortcut()
    expect(result.current.active?.range.startOffset).toBe(0)
    expect(wide.scrollLeft).toBe(0)
    act(result.current.openNext)
    expect(result.current.active?.range.startOffset).toBe(6)
    expect(wide.scrollLeft).toBe(60)
  })

  it('leaves modified shortcuts and modal input alone', async () => {
    const { result } = await setup()
    for (const extra of [
      { altKey: false },
      { metaKey: true },
      { shiftKey: true },
      { ctrlKey: true },
      { code: 'KeyL' },
    ]) {
      expect(shortcut(extra)).toBe(true)
    }
    render(<div role="dialog" aria-modal="true" />)
    expect(shortcut()).toBe(true)
    expect(result.current.active).toBeNull()
  })

  it('leaves Alt+K available when no term needs attention', async () => {
    matchKnowledgeText.mockResolvedValue({
      point_count: 1,
      matches: [{ ...alpha, point: { ...alpha.point, needs_attention: false } }],
    })
    const { result } = await setup()
    expect(result.current.hasHighlights).toBe(false)
    expect(shortcut()).toBe(true)
  })
})

describe('suggested terms', () => {
  const suggestion = { id: 'a', term: 'alpha', definition: 'first' }

  it('claims a suggestion click before overlapping annotations, leaving controls alone', async () => {
    matchKnowledgeText.mockResolvedValue({
      point_count: 0, matches: [], suggestion_count: 1, suggestions: [{ suggestion, occurrences: alpha.occurrences }],
    })
    const { result, paragraph, scroller } = await setup()
    const annotation = vi.fn()
    scroller.addEventListener('click', (event) => { if (!event.defaultPrevented) annotation() })
    fireEvent.click(paragraph, { clientX: 10, clientY: 10 })
    expect(result.current.active?.pointId).toBe('a')
    expect(annotation).not.toHaveBeenCalled()
    act(result.current.close)
    const button = document.createElement('button')
    paragraph.append(button)
    expect(fireEvent.click(button, { clientX: 10, clientY: 10 })).toBe(true)
    expect(result.current.active).toBeNull()
  })

  it('paints only the first occurrence without h2 and navigates only painted positions', async () => {
    matchKnowledgeText.mockResolvedValue({
      point_count: 1, matches: [beta], suggestion_count: 1, suggestions: [{ suggestion, occurrences: alpha.occurrences }],
    })
    const { result, scroller, move } = await setup()
    move(120)
    await advance(350)
    expect(result.current.active).toBeNull()
    fireEvent.click(scroller, { clientX: 10, clientY: 120 })
    expect(result.current.active).toBeNull()
    shortcut()
    expect(result.current.active?.suggestion).toEqual(suggestion)
    shortcut()
    expect(result.current.active?.pointId).toBe('b')
    shortcut()
    expect(result.current.active?.range.startOffset).toBe(0)
  })

  it('marks a suggestion in the text of each h2 section, or in a heading when the note has it nowhere else', async () => {
    const { container } = render(
      <div>
        <h2><strong>alpha</strong> beta</h2>
        <p>alpha beta</p>
        <div data-note-overlay><h2>excluded</h2></div>
        <p>alpha</p>
        <h2>second</h2>
        <h3>alpha</h3>
        <p>alpha alpha</p>
        <h2>alpha</h2>
        <p>last</p>
      </div>,
    )
    vi.stubGlobal('Highlight', class {
      ranges: Range[]
      constructor(...ranges: Range[]) { this.ranges = ranges }
    })
    matchKnowledgeText.mockImplementation(async (body: string) => {
      const occurrences = (term: string) => Array.from(body.matchAll(new RegExp(term, 'g')), ({ index }) => {
        if (index === undefined) throw new Error('Expected a term offset')
        return { start: index, end: index + term.length }
      })
      return {
        point_count: 1, matches: [{ ...beta, occurrences: occurrences('beta') }],
        suggestion_count: 1, suggestions: [{ suggestion, occurrences: occurrences('alpha').reverse() }],
      }
    })
    const ref = { current: container }
    renderHook(() => useKnowledgeHighlights(ref, { taskId: 'note', editable: false }))
    await advance(400)
    const registry = CSS.highlights as unknown as Map<string, { ranges: Range[] }>
    const ranges = registry.get('knowledge-suggestion')?.ranges ?? []
    expect(ranges.map((range) => range.startContainer.parentElement?.tagName)).toEqual(['P', 'P'])
    expect(ranges[0].startContainer.parentElement?.textContent).toBe('alpha beta')
    expect(ranges[1].startContainer.parentElement?.textContent).toBe('alpha alpha')
    expect(ranges[1].startOffset).toBe(0)
    expect(registry.get('knowledge-term')?.ranges.map(String)).toEqual(['beta', 'beta'])

    container.querySelectorAll('p').forEach((paragraph) => { paragraph.textContent = 'beta' })
    await advance(400)
    const heading = registry.get('knowledge-suggestion')?.ranges ?? []
    expect(heading.map((range) => range.startContainer.parentElement?.tagName)).toEqual(['STRONG'])
  })

  it('keeps matching edited text when only suggestions exist, even when none matched yet', async () => {
    matchKnowledgeText.mockResolvedValue({ point_count: 0, matches: [], suggestion_count: 1, suggestions: [] })
    const { paragraph } = await setup()
    paragraph.textContent = 'new text'
    await advance(500)
    expect(matchKnowledgeText).toHaveBeenLastCalledWith('new text', expect.objectContaining({ taskId: 'note' }))
  })

  it('matches identical text again when the task changes even after two empty counts', async () => {
    matchKnowledgeText.mockResolvedValueOnce({ point_count: 0, matches: [], suggestion_count: 0, suggestions: [] })
    const { container } = render(<p>{text}</p>)
    const ref = { current: container }
    const view = renderHook((taskId) => useKnowledgeHighlights(ref, { taskId, editable: false }), {
      initialProps: 'first',
    })
    await advance(400)
    view.rerender('second')
    await advance(400)
    expect(matchKnowledgeText).toHaveBeenLastCalledWith(text, expect.objectContaining({ taskId: 'second' }))
    expect(view.result.current.hasHighlights).toBe(true)
  })

  it('preserves painted ranges while refreshing and on match failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { result } = await setup()
    const painted = CSS.highlights.get('knowledge-term')
    matchKnowledgeText.mockRejectedValueOnce(new Error('offline'))
    act(result.current.refresh)
    await advance(0)
    expect(CSS.highlights.get('knowledge-term')).toBe(painted)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
