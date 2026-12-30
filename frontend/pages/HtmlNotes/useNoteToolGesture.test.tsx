import { useRef } from 'react'
import { fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReadingActionId } from '../../lib/actions/types'
import { useNoteToolGesture } from './useNoteToolGesture'
import '../../test/pointerEvent'

const START = { clientX: 10, clientY: 10 }
const END = { clientX: 40, clientY: 10 }
const FAR = { clientX: 40, clientY: 30 }
const TEXT_TOOLS: ReadingActionId[] = ['highlight', 'erase-highlight', 'save-knowledge']
const TARGETS = [
  ['image', 'img'],
  ['link', 'a'],
] as const
const GESTURES = TEXT_TOOLS.flatMap((tool) =>
  TARGETS.map(([name, selector]) => [`${tool} on ${name}`, selector, tool] as const),
)
const savedRangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
const savedCaret = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint')

function renderNoteBody(activeTool: ReadingActionId = 'highlight') {
  const onClick = vi.fn()
  const callbacks = {
    onBoxStart: vi.fn(),
    onDrag: vi.fn(),
    onSelection: vi.fn(),
    onBlocks: vi.fn(),
    onCancel: vi.fn(),
  }

  function Body() {
    const surfaceRef = useRef<HTMLDivElement>(null)
    const bodyRef = useRef<HTMLDivElement>(null)
    useNoteToolGesture({
      surfaceRef,
      getBody: () => bodyRef.current,
      activeTool,
      enabled: true,
      resetKey: null,
      ...callbacks,
    })
    return (
      <>
        <div ref={surfaceRef} data-note-surface>
          <div ref={bodyRef} data-note-body onClick={onClick}>
            <p>
              text <a href="#x">link</a>
            </p>
            <p>
              <img alt="figure" />
            </p>
            <div data-note-overlay>
              <input aria-label="quiz answer" />
              <details>
                <summary>Worked example</summary>
              </details>
            </div>
          </div>
        </div>
        <div data-outside>outside</div>
      </>
    )
  }

  render(<Body />)
  return { onClick, callbacks }
}

function target(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector)
  if (!element) throw new Error(`No ${selector} in the note body`)
  return element
}

const down = (element: Element, at = START) => fireEvent.pointerDown(element, { button: 0, ...at })
const move = (element: Element, at = END) => fireEvent.pointerMove(element, { buttons: 1, ...at })
const up = (element: Element, at = END) => fireEvent.pointerUp(element, { button: 0, buttons: 0, ...at })
const click = (element: Element, detail = 1, at?: { clientX: number; clientY: number }) =>
  fireEvent.click(element, { detail, ...at })
const escape = () => fireEvent.keyDown(document.body, { key: 'Escape' })
// jsdom has no DragEvent, so a plain event would carry no button.
const dragStart = (element: Element) =>
  fireEvent(element, new MouseEvent('dragstart', { bubbles: true, cancelable: true, button: 0 }))

/** A panel 400 x 300 at the viewport origin, with one 20px line per note block. */
function layOutNote() {
  const surface = target('[data-note-surface]')
  const body = target('[data-note-body]')
  surface.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300)
  Object.defineProperty(surface, 'clientWidth', { configurable: true, value: 400 })
  Object.defineProperty(surface, 'clientHeight', { configurable: true, value: 300 })
  body.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300)
  Array.from(body.children).forEach((block, index) => {
    block.getBoundingClientRect = () => new DOMRect(0, index * 30, 400, 20)
  })
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: () => [new DOMRect(0, 0, 400, 20)],
  })
  return { surface, body }
}

/** The browser reports a caret on the link text, at its start left of x=20 and its end to the right. */
function stubCaret(text: Text, split = 20) {
  Object.defineProperty(document, 'caretPositionFromPoint', {
    configurable: true,
    value: (x: number) => ({ offsetNode: text, offset: x < split ? 0 : text.length }),
  })
}

function restoreLayout() {
  if (savedRangeRects) Object.defineProperty(Range.prototype, 'getClientRects', savedRangeRects)
  else Reflect.deleteProperty(Range.prototype, 'getClientRects')
  if (savedCaret) Object.defineProperty(document, 'caretPositionFromPoint', savedCaret)
  else Reflect.deleteProperty(document, 'caretPositionFromPoint')
}

describe('useNoteToolGesture text tool click handling', () => {
  it.each(GESTURES)('swallows the click after a drag with %s', (_, selector, tool) => {
    const { onClick } = renderNoteBody(tool)
    const element = target(selector)

    down(element)
    move(element)
    up(element)

    expect(click(element)).toBe(false)
    expect(onClick).not.toHaveBeenCalled()
  })

  it.each(GESTURES)('swallows the click after a drag cancelled with Escape with %s', (_, selector, tool) => {
    const { onClick } = renderNoteBody(tool)
    const element = target(selector)

    down(element)
    move(element)
    escape()
    up(element)

    expect(click(element)).toBe(false)
    expect(onClick).not.toHaveBeenCalled()
  })

  it.each(GESTURES)('swallows the click after pressing Escape twice in a drag with %s', (_, selector, tool) => {
    const { onClick } = renderNoteBody(tool)
    const element = target(selector)
    const resetTool = vi.fn()
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') resetTool()
    }
    document.addEventListener('keydown', onEscape)
    try {
      down(element)
      move(element)
      expect(escape()).toBe(false)
      expect(escape()).toBe(false)
      expect(resetTool).not.toHaveBeenCalled()
      up(element)

      expect(click(element)).toBe(false)
      expect(onClick).not.toHaveBeenCalled()
      expect(escape()).toBe(true)
      expect(resetTool).toHaveBeenCalledTimes(1)
    } finally {
      document.removeEventListener('keydown', onEscape)
    }
  })

  it.each(GESTURES)('swallows the click after a press cancelled with Escape with %s', (_, selector, tool) => {
    const { onClick } = renderNoteBody(tool)
    const element = target(selector)

    down(element)
    escape()
    up(element, START)

    expect(click(element)).toBe(false)
    expect(onClick).not.toHaveBeenCalled()
  })

  it.each(GESTURES)('swallows the click after a drag loses its release with %s', (_, selector, tool) => {
    const { onClick } = renderNoteBody(tool)
    const element = target(selector)

    down(element)
    move(element)
    fireEvent.pointerMove(element, { buttons: 2, ...END })

    expect(click(element)).toBe(false)
    expect(onClick).not.toHaveBeenCalled()
  })

  it.each(GESTURES)('keeps a single click with %s', (_, selector, tool) => {
    const { onClick } = renderNoteBody(tool)
    const element = target(selector)

    down(element)
    up(element, START)

    expect(click(element)).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it.each(GESTURES)('keeps the click after a swallowed drag click with %s', (_, selector, tool) => {
    const { onClick } = renderNoteBody(tool)
    const element = target(selector)

    down(element)
    move(element)
    up(element)
    click(element)
    down(element)
    up(element, START)

    expect(click(element)).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it.each(GESTURES)('keeps a single click that follows a drag without a click with %s', (_, selector, tool) => {
    const { onClick } = renderNoteBody(tool)
    const element = target(selector)

    down(element)
    move(element)
    up(element)
    down(element)
    up(element, START)

    expect(click(element)).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it.each(GESTURES)('keeps a keyboard click after a drag with %s', (_, selector, tool) => {
    const { onClick } = renderNoteBody(tool)
    const element = target(selector)

    down(element)
    move(element)
    up(element)

    expect(click(element, 0)).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it.each(TEXT_TOOLS)('lets the press through for %s', (tool) => {
    renderNoteBody(tool)

    expect(fireEvent.mouseDown(target('a'), { button: 0 })).toBe(true)
  })

  it.each(TEXT_TOOLS)('stops drag and drop for %s', (tool) => {
    renderNoteBody(tool)

    expect(dragStart(target('a'))).toBe(false)
  })

  it('clears a swallowed click on the next press, even outside the note body', () => {
    const { onClick } = renderNoteBody()
    const link = target('a')

    down(link)
    move(link)
    up(link)
    down(target('[data-outside]'))

    expect(click(link)).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('keeps the next single click when a drag releases outside the note body', () => {
    const { onClick } = renderNoteBody()
    const link = target('a')
    const outside = target('[data-outside]')

    down(link)
    move(link)
    up(outside)

    expect(click(outside)).toBe(true)
    down(link)
    up(link, START)

    expect(click(link)).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('swallows the click of a drag where it lands on another target, then lets a single click through', () => {
    const { onClick } = renderNoteBody()
    const image = target('img')
    const link = target('a')

    down(image)
    move(image)
    up(image)

    expect(click(link)).toBe(false)
    down(link)
    up(link, START)

    expect(click(link)).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('keeps the next single click after an Escape-cancelled drag swallowed its click', () => {
    const { onClick } = renderNoteBody()
    const link = target('a')

    down(link)
    move(link)
    escape()
    up(link)

    expect(click(link)).toBe(false)
    down(link)
    up(link, START)

    expect(click(link)).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('keeps the next single click when a cancelled press had no click of its own', () => {
    const { onClick } = renderNoteBody()
    const link = target('a')

    down(link)
    escape()
    up(link, START)
    down(link)
    up(link, START)

    expect(click(link)).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})

describe('useNoteToolGesture text tool execution', () => {
  afterEach(restoreLayout)

  it.each(TEXT_TOOLS)('runs %s once on a drag over a link and swallows its click', async (tool) => {
    const { onClick, callbacks } = renderNoteBody(tool)
    layOutNote()
    const link = target('a')
    const text = link.firstChild as Text
    stubCaret(text)

    down(link)
    move(link)
    up(link)

    expect(click(link)).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(callbacks.onDrag).toHaveBeenCalledTimes(1)
    expect((callbacks.onDrag.mock.calls[0][0] as Range[]).map(String)).toEqual(['link'])
    expect(callbacks.onDrag.mock.calls[0][1]).toEqual({ node: text, offset: text.length })
    expect(callbacks.onCancel).not.toHaveBeenCalled()

    down(link)
    up(link, START)

    expect(click(link)).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('runs a drag past the right edge whose line end was scrolled out of view', async () => {
    const { callbacks } = renderNoteBody()
    const { surface } = layOutNote()
    const text = target('a').firstChild as Text
    // Scrolled sideways, the end of the line lies left of the note, where the browser names the next panel.
    Object.defineProperty(document, 'caretPositionFromPoint', {
      configurable: true,
      value: (x: number) =>
        x >= 20 && surface.scrollLeft > 0
          ? { offsetNode: target('[data-outside]').firstChild, offset: 0 }
          : { offsetNode: text, offset: x < 20 ? 0 : text.length },
    })

    down(target('a'))
    const past = { clientX: 420, clientY: 10 }
    move(target('[data-outside]'), past)
    surface.scrollLeft = 150
    up(target('[data-outside]'), past)

    await vi.waitFor(() => expect(callbacks.onDrag).toHaveBeenCalledTimes(1))
    expect(callbacks.onDrag.mock.calls[0][0].map(String)).toEqual(['link'])
    expect(surface.scrollLeft).toBe(0)
    expect(callbacks.onCancel).not.toHaveBeenCalled()
  })

  it('cancels without running the tool on Escape and still swallows its click', async () => {
    const { onClick, callbacks } = renderNoteBody('highlight')
    layOutNote()
    const link = target('a')
    stubCaret(link.firstChild as Text)

    down(link)
    move(link)
    escape()
    up(link)

    expect(click(link)).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(callbacks.onDrag).not.toHaveBeenCalled()
    expect(callbacks.onCancel).toHaveBeenCalledTimes(1)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('cancels without running the tool when the release is lost and still swallows its click', () => {
    const { onClick, callbacks } = renderNoteBody('erase-highlight')
    layOutNote()
    const image = target('img')
    stubCaret(target('a').firstChild as Text)

    down(image)
    move(image)
    fireEvent.pointerMove(image, { buttons: 2, ...END })

    expect(click(image)).toBe(false)
    expect(callbacks.onDrag).not.toHaveBeenCalled()
    expect(callbacks.onCancel).toHaveBeenCalledTimes(1)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('paints and reports every range of a table drag until Escape cancels the next drag', async () => {
    class TestHighlight implements Iterable<Range> {
      ranges: Range[]
      priority = 0
      constructor(...ranges: Range[]) {
        this.ranges = ranges
      }
      [Symbol.iterator](): Iterator<Range> {
        return this.ranges[Symbol.iterator]()
      }
    }
    const registry = new Map<string, TestHighlight>()
    vi.stubGlobal('CSS', { highlights: registry })
    vi.stubGlobal('Highlight', TestHighlight)
    const callbacks = {
      onBoxStart: vi.fn(),
      onDrag: vi.fn(),
      onSelection: vi.fn(),
      onBlocks: vi.fn(),
      onCancel: vi.fn(),
    }
    function TableBody() {
      const surfaceRef = useRef<HTMLDivElement>(null)
      const bodyRef = useRef<HTMLDivElement>(null)
      useNoteToolGesture({
        surfaceRef,
        getBody: () => bodyRef.current,
        activeTool: 'highlight',
        enabled: true,
        resetKey: null,
        ...callbacks,
      })
      return (
        <div ref={surfaceRef} data-note-surface>
          <div ref={bodyRef} data-note-body>
            <table>
              <tbody>
                <tr>
                  <td>R1A</td>
                  <td>R1B</td>
                  <td rowSpan={2}>SPANC</td>
                </tr>
                <tr>
                  <td>R2A</td>
                  <td>R2B</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )
    }
    try {
      render(<TableBody />)
      const surface = target('[data-note-surface]')
      const body = target('[data-note-body]')
      surface.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300)
      Object.defineProperty(surface, 'clientWidth', { configurable: true, value: 400 })
      Object.defineProperty(surface, 'clientHeight', { configurable: true, value: 300 })
      body.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300)
      body.firstElementChild!.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300)
      const rows = Array.from(body.querySelectorAll('tr'))
      rows.forEach((row, index) => {
        row.getBoundingClientRect = () => new DOMRect(0, index * 100, 400, 100)
      })
      for (const cell of Array.from(body.querySelectorAll('td'))) {
        cell.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300)
      }
      Object.defineProperty(Range.prototype, 'getClientRects', {
        configurable: true,
        value: () => [new DOMRect(0, 0, 400, 20)],
      })
      const cells = Array.from(document.querySelectorAll<HTMLTableCellElement>('[data-note-body] td'))
      const cellText = (text: string) => cells.find((cell) => cell.textContent === text)?.firstChild as Text
      const startNode = cellText('R2A')
      const endNode = cellText('SPANC')
      Object.defineProperty(document, 'caretPositionFromPoint', {
        configurable: true,
        value: (x: number) => (x < 30 ? { offsetNode: startNode, offset: 1 } : { offsetNode: endNode, offset: 2 }),
      })
      const cell = cells.find((item) => item.textContent === 'R2A')!
      const from = { clientX: 10, clientY: 10 }
      const to = { clientX: 60, clientY: 10 }

      down(cell, from)
      move(cell, to)
      expect(registry.get('note-tool-selection')?.ranges.map(String)).toEqual(['SP', '2AR2B'])
      fireEvent.pointerUp(cell, { button: 0, ...to })
      await vi.waitFor(() => expect(callbacks.onDrag).toHaveBeenCalledTimes(1))
      expect(callbacks.onDrag.mock.calls[0][0].map(String)).toEqual(['SP', '2AR2B'])
      expect(callbacks.onDrag.mock.calls[0][1]).toEqual(expect.objectContaining({ node: endNode, offset: 2 }))

      down(cell, from)
      move(cell, to)
      expect(registry.get('note-tool-selection')?.ranges.map(String)).toEqual(['SP', '2AR2B'])
      escape()
      expect(registry.get('note-tool-selection')).toBeUndefined()
      fireEvent.pointerUp(cell, { button: 0, ...to })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(callbacks.onDrag).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('useNoteToolGesture boxing tool', () => {
  afterEach(restoreLayout)

  const BLOCK_TOOLS: ReadingActionId[] = ['ask-vibe']

  it.each(BLOCK_TOOLS)('takes over the press, dragstart and click on the note body with %s', (tool) => {
    renderNoteBody(tool)
    const link = target('a')

    expect(fireEvent.mouseDown(link, { button: 0 })).toBe(false)
    expect(dragStart(link)).toBe(false)
    expect(click(link)).toBe(false)
  })

  it.each(BLOCK_TOOLS)('picks the block under a tap on its click with %s', (tool) => {
    const { callbacks } = renderNoteBody(tool)
    const { body } = layOutNote()
    const link = target('a')

    down(link, START)
    up(link, START)
    expect(callbacks.onBlocks).not.toHaveBeenCalled()

    expect(click(link, 1, START)).toBe(false)
    expect(callbacks.onBlocks).toHaveBeenCalledTimes(1)
    expect(callbacks.onBlocks).toHaveBeenCalledWith([body.children[0]])
  })

  it.each(BLOCK_TOOLS)('picks the boxed blocks on release of a drag with %s', (tool) => {
    const { callbacks } = renderNoteBody(tool)
    const { body } = layOutNote()
    const link = target('a')

    down(link, START)
    move(link, FAR)
    up(link, FAR)

    expect(callbacks.onBoxStart).toHaveBeenCalledTimes(1)
    expect(callbacks.onBlocks).toHaveBeenCalledTimes(1)
    expect(callbacks.onBlocks).toHaveBeenCalledWith([body.children[0], body.children[1]])
    expect(click(link)).toBe(false)
    expect(callbacks.onBlocks).toHaveBeenCalledTimes(1)
  })
})

describe('useNoteToolGesture note overlays', () => {
  afterEach(restoreLayout)

  const ALL_TOOLS: ReadingActionId[] = ['ask-vibe', 'highlight', 'erase-highlight', 'save-knowledge']

  it.each(ALL_TOOLS)('leaves a press inside an overlay to the control with %s', (tool) => {
    const { onClick, callbacks } = renderNoteBody(tool)
    layOutNote()
    const input = target('[data-note-overlay] input')
    const summary = target('[data-note-overlay] summary')

    expect(fireEvent.mouseDown(input, { button: 0 })).toBe(true)
    expect(fireEvent.mouseDown(summary, { button: 0 })).toBe(true)
    expect(dragStart(summary)).toBe(true)
    expect(click(input)).toBe(true)
    expect(callbacks.onBoxStart).not.toHaveBeenCalled()
    expect(callbacks.onSelection).not.toHaveBeenCalled()
    expect(callbacks.onBlocks).not.toHaveBeenCalled()
    expect(callbacks.onCancel).not.toHaveBeenCalled()
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it.each(ALL_TOOLS)('lets an overlay control drag into the note without starting a gesture with %s', async (tool) => {
    const { callbacks } = renderNoteBody(tool)
    layOutNote()
    const input = target('[data-note-overlay] input')
    const link = target('a')
    stubCaret(link.firstChild as Text)

    down(input, START)
    move(link, END)
    up(link, END)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(callbacks.onBoxStart).not.toHaveBeenCalled()
    expect(callbacks.onDrag).not.toHaveBeenCalled()
    expect(callbacks.onBlocks).not.toHaveBeenCalled()
    expect(callbacks.onSelection).not.toHaveBeenCalled()
    expect(callbacks.onCancel).not.toHaveBeenCalled()
    expect(click(input)).toBe(true)
  })

  it('still runs a text tool drag that starts in the note and ends on an overlay', async () => {
    const { callbacks } = renderNoteBody('highlight')
    layOutNote()
    const link = target('a')
    const text = link.firstChild as Text
    stubCaret(text)
    const overlay = target('[data-note-overlay]')

    down(link, START)
    move(overlay, END)
    up(overlay, END)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(callbacks.onDrag).toHaveBeenCalledTimes(1)
    expect((callbacks.onDrag.mock.calls[0][0] as Range[]).map(String)).toEqual(['link'])
    expect(callbacks.onCancel).not.toHaveBeenCalled()
  })
})

describe('useNoteToolGesture scrollbars over content', () => {
  afterEach(restoreLayout)

  function overflows(
    element: Element,
    box: { left?: number; top?: number; width: number; height: number; scrollWidth?: number; scrollHeight?: number },
  ) {
    const left = box.left ?? 0
    const top = box.top ?? 0
    element.getBoundingClientRect = () => new DOMRect(left, top, box.width, box.height)
    const define = (key: string, value: number) =>
      Object.defineProperty(element, key, { configurable: true, value })
    define('clientWidth', box.width)
    define('clientHeight', box.height)
    define('offsetWidth', box.width)
    define('offsetHeight', box.height)
    define('scrollWidth', box.scrollWidth ?? box.width)
    define('scrollHeight', box.scrollHeight ?? box.height)
  }

  const ALL_TOOLS: ReadingActionId[] = ['ask-vibe', 'highlight', 'erase-highlight', 'save-knowledge']

  it.each(ALL_TOOLS)('leaves a press on the note scroller scrollbar to the scroller with %s', async (tool) => {
    const { onClick, callbacks } = renderNoteBody(tool)
    layOutNote()
    const surface = target('[data-note-surface]')
    surface.style.overflowY = 'auto'
    overflows(surface, { width: 400, height: 300, scrollHeight: 600 })
    const link = target('a')
    const at = { clientX: 390, clientY: 10 }

    expect(fireEvent.mouseDown(link, { button: 0, ...at })).toBe(true)
    down(link, at)
    move(link, { clientX: 395, clientY: 10 })
    up(link, { clientX: 395, clientY: 10 })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(click(link, 1, at)).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(callbacks.onBoxStart).not.toHaveBeenCalled()
    expect(callbacks.onDrag).not.toHaveBeenCalled()
    expect(callbacks.onBlocks).not.toHaveBeenCalled()
    expect(callbacks.onSelection).not.toHaveBeenCalled()
    expect(callbacks.onCancel).not.toHaveBeenCalled()
  })

  it('keeps a text drag near the content edge when the scrollbar takes room', async () => {
    const { callbacks } = renderNoteBody('highlight')
    layOutNote()
    const surface = target('[data-note-surface]')
    surface.style.overflowY = 'auto'
    overflows(surface, { width: 415, height: 300, scrollHeight: 600 })
    Object.defineProperty(surface, 'clientWidth', { configurable: true, value: 400 })
    const link = target('a')
    stubCaret(link.firstChild as Text, 385)

    // The classic scrollbar occupies x >= 400; x=390 is note text just inside the content edge.
    down(link, { clientX: 390, clientY: 10 })
    move(link, { clientX: 380, clientY: 10 })
    up(link, { clientX: 380, clientY: 10 })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(callbacks.onDrag).toHaveBeenCalledTimes(1)
    expect(callbacks.onCancel).not.toHaveBeenCalled()
  })

  it('leaves a press on a classic scrollbar to the scroller', async () => {
    const { onClick, callbacks } = renderNoteBody('highlight')
    layOutNote()
    const surface = target('[data-note-surface]')
    surface.style.overflowY = 'auto'
    overflows(surface, { width: 415, height: 300, scrollHeight: 600 })
    Object.defineProperty(surface, 'clientWidth', { configurable: true, value: 400 })
    const link = target('a')
    const at = { clientX: 405, clientY: 10 }

    expect(fireEvent.mouseDown(link, { button: 0, ...at })).toBe(true)
    down(link, at)
    move(link, { clientX: 405, clientY: 40 })
    up(link, { clientX: 405, clientY: 40 })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(click(link, 1, at)).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(callbacks.onDrag).not.toHaveBeenCalled()
    expect(callbacks.onSelection).not.toHaveBeenCalled()
    expect(callbacks.onCancel).not.toHaveBeenCalled()
  })

  it('still starts a text drag away from the note scroller scrollbar', async () => {
    const { callbacks } = renderNoteBody('highlight')
    layOutNote()
    const surface = target('[data-note-surface]')
    surface.style.overflowY = 'auto'
    overflows(surface, { width: 400, height: 300, scrollHeight: 600 })
    const link = target('a')
    stubCaret(link.firstChild as Text)

    down(link)
    move(link)
    up(link)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(callbacks.onDrag).toHaveBeenCalledTimes(1)
    expect(callbacks.onCancel).not.toHaveBeenCalled()
  })

  it.each([
    { origin: 'last row with a hidden scrollbar', selector: 'td', width: 'none', drags: 1 },
    { origin: 'last row with a floating scrollbar', selector: 'td', width: 'auto', drags: 0 },
    { origin: 'separate scrollbar', selector: '.mineru-table-scrollbar', width: 'none', drags: 0 },
  ])('handles a drag 14px from the table bottom on the $origin', async ({ selector, width, drags }) => {
    const { callbacks } = renderNoteBody()
    const { body } = layOutNote()
    body.innerHTML = `
      <div class="mineru-table-scroll-main"><table><tbody><tr><td>wide table</td></tr></tbody></table></div>
      <div class="mineru-table-scrollbar"></div>`
    const scroller = target('.mineru-table-scroll-main')
    scroller.style.overflowX = 'auto'
    scroller.style.scrollbarWidth = width
    overflows(scroller, { width: 300, height: 24, scrollWidth: 600 })
    stubCaret(target('td').firstChild as Text)

    const origin = target(selector)
    down(origin)
    move(origin)
    up(origin)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(callbacks.onDrag).toHaveBeenCalledTimes(drags)
    expect(callbacks.onCancel).not.toHaveBeenCalled()
    expect(callbacks.onSelection).not.toHaveBeenCalled()
  })

  it('leaves a press on a nested code or table scrollbar to that scroller', async () => {
    const { callbacks } = renderNoteBody('highlight')
    layOutNote()
    const link = target('a')
    stubCaret(link.firstChild as Text)
    const body = target('[data-note-body]')
    const scroller = document.createElement('div')
    scroller.style.overflowX = 'auto'
    scroller.innerHTML = '<p data-note-code>wide code</p>'
    body.appendChild(scroller)
    overflows(scroller, { left: 0, top: 200, width: 300, height: 100, scrollWidth: 600 })
    const code = target('[data-note-code]')
    const at = { clientX: 50, clientY: 295 }

    expect(fireEvent.mouseDown(code, { button: 0, ...at })).toBe(true)
    down(code, at)
    move(code, { clientX: 80, clientY: 295 })
    up(code, { clientX: 80, clientY: 295 })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(click(code, 1, at)).toBe(true)
    expect(callbacks.onDrag).not.toHaveBeenCalled()
    expect(callbacks.onSelection).not.toHaveBeenCalled()
    expect(callbacks.onCancel).not.toHaveBeenCalled()
  })
})
