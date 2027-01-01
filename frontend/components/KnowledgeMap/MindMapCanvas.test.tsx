import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@/test/pointerEvent'
import type { RenderMapCard } from './MindMapCard'
import { MindMapCanvas } from './MindMapCanvas'
import { noteMapFixture } from './mapFixtures'
import { buildMindMap, READABLE_SCALE, type MindMapItem } from './mindMap'

const computePositionMock = vi.hoisted(() =>
  vi.fn<(...args: [unknown, unknown, { placement?: string }?]) => Promise<{ x: number; y: number }>>(),
)

vi.mock('@panzoom/panzoom', () => vi.importActual('@panzoom/panzoom/dist/panzoom.es.js'))
vi.mock('@floating-ui/dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@floating-ui/dom')>()),
  computePosition: computePositionMock,
}))
vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

const tree = buildMindMap(noteMapFixture(), { prerequisites: 'Prerequisites' })
const originalRect = HTMLElement.prototype.getBoundingClientRect
let frameSize = { width: 1200, height: 800 }
const resizeObservers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = []

const renderCard: RenderMapCard = (item, card) => (
  <>
    <p>{item.label}</p>
    <p>{card.touch ? 'Touch card' : 'Pointer card'}</p>
    <button type="button" onClick={card.close}>Close {item.label}</button>
  </>
)

function canvas(props: { onActivate: (item: MindMapItem) => void; highlightedId?: string }) {
  return <MindMapCanvas tree={tree} label="Knowledge map" renderCard={renderCard} {...props} />
}

function isCanvasFrame(element: Element) {
  const svg = element.firstElementChild?.firstElementChild
  return svg?.localName === 'svg' && svg.getAttribute('role') === 'tree'
}

function translateOf(element: Element) {
  const match = /translate\(\s*(-?[\d.]+)[ ,]+(-?[\d.]+)\s*\)/.exec(element.getAttribute('transform') ?? '')
  if (!match) throw new Error(`missing transform on ${element.getAttribute('data-node-id') ?? element.tagName}`)
  return { x: Number(match[1]), y: Number(match[2]) }
}

function canvasTransform(canvasElement: HTMLElement) {
  const match = /scale\(([^)]+)\) translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(canvasElement.style.transform)
  if (!match) throw new Error(`missing canvas transform: ${canvasElement.style.transform}`)
  return { scale: Number(match[1]), x: Number(match[2]), y: Number(match[3]) }
}

function resizeCanvas(width: number, height: number) {
  frameSize = { width, height }
  act(() => {
    for (const observer of resizeObservers) {
      const targets = [...observer.targets].filter(isCanvasFrame)
      if (!targets.length) continue
      const entries = targets.map(
        (target) => ({ target, contentRect: new DOMRect(0, 0, width, height) }) as ResizeObserverEntry,
      )
      observer.callback(entries, {} as ResizeObserver)
    }
  })
}

async function settleFrames() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
}

beforeEach(() => {
  frameSize = { width: 1200, height: 800 }
  resizeObservers.length = 0
  computePositionMock.mockReset()
  computePositionMock.mockResolvedValue({ x: 0, y: 0 })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (isCanvasFrame(this)) return new DOMRect(0, 0, frameSize.width, frameSize.height)
    return originalRect.call(this)
  })
  vi.stubGlobal('ResizeObserver', class implements ResizeObserver {
    readonly callback: ResizeObserverCallback
    readonly targets = new Set<Element>()
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
      resizeObservers.push(this)
    }
    observe(target: Element) { this.targets.add(target) }
    unobserve(target: Element) { this.targets.delete(target) }
    disconnect() { this.targets.clear() }
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('MindMapCanvas', () => {
  it('keeps one tab stop in the tree and moves with arrows, Home and End', () => {
    render(canvas({ onActivate: vi.fn() }))
    const root = screen.getByRole('treeitem', { name: 'Lecture 2' })
    const spectra = screen.getByRole('treeitem', { name: 'Spectra' })
    const matrix = screen.getByRole('treeitem', { name: 'Matrix' })
    const field = screen.getByRole('treeitem', { name: 'Field' })
    const tabStops = () => screen.getAllByRole('treeitem').filter((item) => item.getAttribute('tabindex') === '0')

    expect(tabStops()).toEqual([root])
    fireEvent.keyDown(root, { key: 'ArrowDown' })
    expect(spectra).toHaveFocus()
    expect(tabStops()).toEqual([spectra])
    fireEvent.keyDown(spectra, { key: 'ArrowDown' })
    expect(matrix).toHaveFocus()
    expect(tabStops()).toEqual([matrix])
    fireEvent.keyDown(matrix, { key: 'ArrowUp' })
    expect(spectra).toHaveFocus()
    fireEvent.keyDown(spectra, { key: 'End' })
    expect(field).toHaveFocus()
    fireEvent.keyDown(field, { key: 'Home' })
    expect(root).toHaveFocus()
  })

  it('expands and collapses chapters with Left and Right, returning Left to the parent', () => {
    render(canvas({ onActivate: vi.fn() }))
    const eigenvalues = screen.getByRole('treeitem', { name: 'Eigenvalues' })
    act(() => eigenvalues.focus())

    fireEvent.keyDown(eigenvalues, { key: 'ArrowLeft' })
    expect(screen.queryByRole('treeitem', { name: 'Eigenvalue' })).not.toBeInTheDocument()
    expect(eigenvalues).toHaveAttribute('aria-expanded', 'false')
    expect(eigenvalues).toHaveFocus()

    fireEvent.keyDown(eigenvalues, { key: 'ArrowRight' })
    expect(screen.getByRole('treeitem', { name: 'Eigenvalue' })).toBeInTheDocument()
    expect(eigenvalues).toHaveAttribute('aria-expanded', 'true')

    fireEvent.keyDown(eigenvalues, { key: 'ArrowLeft' })
    fireEvent.keyDown(eigenvalues, { key: 'ArrowLeft' })
    expect(screen.getByRole('treeitem', { name: 'Spectra' })).toHaveFocus()
  })

  it('returns focus to a visible ancestor when the focused node is folded away', () => {
    render(canvas({ onActivate: vi.fn() }))
    const point = screen.getByRole('treeitem', { name: 'Eigenvalue' })
    act(() => point.focus())

    fireEvent.click(screen.getByRole('button', { name: 'Collapse Eigenvalues' }))

    expect(screen.queryByRole('treeitem', { name: 'Eigenvalue' })).not.toBeInTheDocument()
    expect(screen.getByRole('treeitem', { name: /^Eigenvalues/ })).toHaveFocus()
  })

  it('labels a folded chapter with its point count and expands all', () => {
    render(canvas({ onActivate: vi.fn() }))
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Spectra' }))

    expect(screen.getByRole('treeitem', { name: 'Spectra, 2 knowledge points inside' }))
      .toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('treeitem', { name: 'Matrix' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }))

    expect(screen.getByRole('treeitem', { name: 'Spectra' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('treeitem', { name: 'Matrix' })).toBeInTheDocument()
    expect(screen.getByRole('treeitem', { name: 'Eigenvalue' })).toBeInTheDocument()
  })

  it('shows the card after 300ms of hover, keeps it on the card, and closes it after leaving', () => {
    vi.useFakeTimers()
    render(canvas({ onActivate: vi.fn() }))
    const matrix = screen.getByRole('treeitem', { name: 'Matrix' })

    fireEvent.pointerEnter(matrix, { pointerType: 'mouse' })
    act(() => { vi.advanceTimersByTime(299) })
    expect(screen.queryByRole('dialog', { name: 'Matrix' })).not.toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(1) })
    const dialog = screen.getByRole('dialog', { name: 'Matrix' })

    fireEvent.pointerLeave(matrix)
    fireEvent.pointerEnter(dialog)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(dialog).toBeInTheDocument()

    fireEvent.pointerLeave(dialog)
    act(() => { vi.advanceTimersByTime(299) })
    expect(dialog).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.queryByRole('dialog', { name: 'Matrix' })).not.toBeInTheDocument()
  })

  it('closes the card with Escape and returns focus to the node', () => {
    vi.useFakeTimers()
    render(canvas({ onActivate: vi.fn() }))
    const matrix = screen.getByRole('treeitem', { name: 'Matrix' })
    fireEvent.pointerEnter(matrix, { pointerType: 'mouse' })
    act(() => { vi.advanceTimersByTime(300) })
    const dialog = screen.getByRole('dialog', { name: 'Matrix' })
    const close = within(dialog).getByRole('button', { name: 'Close Matrix' })

    act(() => close.focus())
    fireEvent.keyDown(close, { key: 'Escape' })

    expect(screen.queryByRole('dialog', { name: 'Matrix' })).not.toBeInTheDocument()
    expect(matrix).toHaveFocus()
  })

  it('opens a touch tap on a point as a card without activating it', () => {
    const onActivate = vi.fn()
    render(canvas({ onActivate }))
    const matrix = screen.getByRole('treeitem', { name: 'Matrix' })

    fireEvent.pointerDown(matrix, { button: 0, pointerType: 'touch', clientX: 10, clientY: 10 })
    fireEvent.pointerUp(document.body, { pointerType: 'touch', clientX: 10, clientY: 10 })
    fireEvent.click(matrix)

    expect(screen.getByRole('dialog', { name: 'Matrix' })).toHaveTextContent('Touch card')
    expect(onActivate).not.toHaveBeenCalled()
  })

  it('activates a point on a mouse click', () => {
    const onActivate = vi.fn()
    render(canvas({ onActivate }))
    const matrix = screen.getByRole('treeitem', { name: 'Matrix' })

    fireEvent.pointerDown(matrix, { button: 0, pointerType: 'mouse', clientX: 10, clientY: 10 })
    fireEvent.pointerUp(document.body, { pointerType: 'mouse', clientX: 10, clientY: 10 })
    fireEvent.click(matrix)

    expect(onActivate).toHaveBeenCalledWith(expect.objectContaining({ id: 'p-matrix', label: 'Matrix' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('does not activate after dragging more than 4px', () => {
    const onActivate = vi.fn()
    render(canvas({ onActivate }))
    const matrix = screen.getByRole('treeitem', { name: 'Matrix' })

    fireEvent.pointerDown(matrix, { button: 0, pointerType: 'mouse', clientX: 10, clientY: 10 })
    fireEvent.pointerMove(document.body, { pointerId: 1, clientX: 10, clientY: 15 })
    fireEvent.pointerUp(document.body, { button: 0, pointerType: 'mouse', clientX: 10, clientY: 15 })
    fireEvent.click(matrix)

    expect(onActivate).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('expands the folded chapter that holds the highlighted point', () => {
    const onActivate = vi.fn()
    const view = render(canvas({ onActivate }))
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Eigenvalues' }))
    expect(screen.queryByRole('treeitem', { name: 'Eigenvalue' })).not.toBeInTheDocument()

    view.rerender(canvas({ onActivate, highlightedId: 'p-eigen' }))

    expect(screen.getByRole('treeitem', { name: 'Eigenvalues' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('treeitem', { name: 'Eigenvalue' })).toHaveAttribute('aria-current', 'true')
  })

  it('switches to an indented tree and refits after a manual pan when the panel narrows from 800 to 400', async () => {
    frameSize = { width: 800, height: 800 }
    render(canvas({ onActivate: vi.fn() }))
    const svg = screen.getByRole('tree')
    const canvasElement = svg.parentElement as HTMLElement
    const frame = svg.parentElement!.parentElement!
    const root = screen.getByRole('treeitem', { name: 'Lecture 2' })
    await settleFrames()

    fireEvent.wheel(frame, { deltaX: 1000, deltaY: 1000 })
    await settleFrames()
    const panned = canvasTransform(canvasElement)
    const rootPanned = translateOf(root)
    expect(panned.scale * (rootPanned.y + panned.y)).toBeLessThan(0)

    resizeCanvas(400, 800)
    await settleFrames()

    const chapter = screen.getByRole('treeitem', { name: 'Spectra' })
    const rootAfter = translateOf(root)
    const chapterAfter = translateOf(chapter)
    expect(chapterAfter.x).toBeGreaterThan(rootAfter.x)
    expect(chapterAfter.x - rootAfter.x).toBeLessThan(40)
    expect(chapterAfter.y).toBeGreaterThan(rootAfter.y)

    const fitted = canvasTransform(canvasElement)
    const rect = root.querySelector('rect')!
    const width = Number(rect.getAttribute('width'))
    const height = Number(rect.getAttribute('height'))
    const left = fitted.scale * (rootAfter.x + fitted.x)
    const top = fitted.scale * (rootAfter.y + fitted.y)
    expect(left).toBeGreaterThanOrEqual(0)
    expect(top).toBeGreaterThanOrEqual(0)
    expect(left + fitted.scale * width).toBeLessThanOrEqual(400)
    expect(top + fitted.scale * height).toBeLessThanOrEqual(800)
  })

  it('keeps the whole map in view after Fit to window when the panel changes', async () => {
    frameSize = { width: 800, height: 60 }
    render(canvas({ onActivate: vi.fn() }))
    const canvasElement = screen.getByRole('tree').parentElement as HTMLElement
    await settleFrames()
    expect(canvasTransform(canvasElement).scale).toBe(READABLE_SCALE)

    fireEvent.click(screen.getByRole('button', { name: 'Fit to window' }))
    resizeCanvas(800, 62)
    await settleFrames()

    expect(canvasTransform(canvasElement).scale).toBeLessThan(READABLE_SCALE)
  })

  it('places a leaf card beside its node and a branch card above it', () => {
    vi.useFakeTimers()
    render(canvas({ onActivate: vi.fn() }))

    fireEvent.pointerEnter(screen.getByRole('treeitem', { name: 'Matrix' }), { pointerType: 'mouse' })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByRole('dialog', { name: 'Matrix' })).toBeInTheDocument()
    expect(computePositionMock.mock.calls.at(-1)?.[2]?.placement).toBe('right-start')

    fireEvent.click(within(screen.getByRole('dialog', { name: 'Matrix' })).getByRole('button', { name: 'Close Matrix' }))

    fireEvent.pointerEnter(screen.getByRole('treeitem', { name: 'Spectra' }), { pointerType: 'mouse' })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByRole('dialog', { name: 'Spectra' })).toBeInTheDocument()
    expect(computePositionMock.mock.calls.at(-1)?.[2]?.placement).toBe('top-start')
  })
})
