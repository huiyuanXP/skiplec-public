import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import React from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocaleI18n } from '@/test/localeI18n'
import type { MineruLayoutPage } from '../../services/api/types'
import {
  emitMineruBlockSelect,
  MINERU_BLOCK_CLICKED_CLASS,
  MINERU_BLOCK_SELECTED_CLASS,
} from '../../lib/mineruBlockEvents'
import { SidebarPdfViewer } from './SidebarPdfViewer'
import type { SidebarPdfViewerProps } from './SidebarPdfViewer'

const mockViewer = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const state = {
    loaded: true,
    error: null as 'missing' | 'damaged' | 'network' | null,
    password: null as { wrong: boolean; submit: (value: string) => void } | null,
    page: 1,
    pageCount: 10,
    scale: 1,
    isFitWidth: true,
    pageElements: [] as HTMLElement[],
    goToPage: vi.fn(),
    zoomTo: vi.fn(),
    fitWidth: vi.fn(),
    retry: vi.fn(),
  }
  const mock = {
    state,
    listeners,
    options: null as Record<string, unknown> | null,
    reset() {
      state.loaded = true
      state.error = null
      state.password = null
      state.page = 1
      state.pageCount = 10
      state.scale = 1
      state.isFitWidth = true
      state.pageElements = []
      state.goToPage = vi.fn()
      state.zoomTo = vi.fn()
      state.fitWidth = vi.fn()
      state.retry = vi.fn()
      listeners.clear()
      mock.options = null
    },
    update(partial: Partial<typeof state>) {
      Object.assign(state, partial)
      listeners.forEach((listener) => listener())
    },
  }
  return mock
})

vi.mock('./usePdfViewer', async () => {
  const ReactModule = await import('react')
  function usePdfViewer(options: Record<string, unknown>) {
    const containerRef = ReactModule.useRef<HTMLDivElement>(null)
    const viewerRef = ReactModule.useRef<HTMLDivElement>(null)
    const [, forceRender] = ReactModule.useReducer((count: number) => count + 1, 0)
    ReactModule.useEffect(() => {
      mockViewer.listeners.add(forceRender)
      return () => {
        mockViewer.listeners.delete(forceRender)
      }
    }, [])
    mockViewer.options = options
    return { containerRef, viewerRef, ...mockViewer.state }
  }
  return {
    MIN_PDF_SCALE: 0.35,
    MAX_PDF_SCALE: 3,
    usePdfViewer,
  }
})

vi.mock('lucide-react', () => ({
  ChevronLeft: () => <div data-testid="chevron-left" />,
  ChevronRight: () => <div data-testid="chevron-right" />,
  Maximize2: () => <div data-testid="maximize" />,
  Move: () => <div data-testid="move" />,
  ZoomIn: () => <div data-testid="zoom-in" />,
  ZoomOut: () => <div data-testid="zoom-out" />,
}))

function makePage(): HTMLDivElement {
  const page = document.createElement('div')
  page.className = 'page'
  return page
}

function makeMineruPage(
  pageIndex: number,
  blocks: Array<{ id: string; bbox: [number, number, number, number]; text: string; type?: string }>,
): MineruLayoutPage {
  return {
    pageIndex,
    width: 576,
    height: 782,
    blocks: blocks.map((block) => ({ pageIndex, type: 'text', ...block })),
  }
}

function updateViewer(partial: Partial<typeof mockViewer.state>) {
  act(() => {
    mockViewer.update(partial)
  })
}

function renderViewer(props: Partial<SidebarPdfViewerProps> = {}) {
  const result = render(<SidebarPdfViewer pdfUrl="https://example.com/test.pdf" jumpRequest={null} {...props} />)
  const viewerElement = result.container.querySelector('.pdfViewer')
  for (const page of mockViewer.state.pageElements) viewerElement?.appendChild(page)
  return result
}

function getViewport(container: HTMLElement): HTMLElement {
  return container.querySelector('[data-testid="sidebar-pdf-viewer-viewport"]') as HTMLElement
}

function getScroller(container: HTMLElement): HTMLElement {
  return container.querySelector('.sidebar-pdf-viewer__scroller') as HTMLElement
}

describe('SidebarPdfViewer', () => {
  beforeEach(() => {
    vi.useRealTimers()
    mockViewer.reset()
    emitMineruBlockSelect(null)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('mounts the viewport, scroller and pdfViewer mount points', () => {
    const { container, getByTestId } = renderViewer()
    expect(container.firstChild).toHaveClass('sidebar-pdf-viewer')

    const viewport = getByTestId('sidebar-pdf-viewer-viewport')
    expect(viewport).toHaveClass(
      'sidebar-pdf-viewer__viewport',
      'relative',
      'h-0',
      'min-h-0',
      'flex-1',
      'overflow-hidden',
    )

    const scroller = getScroller(container)
    expect(viewport).toContainElement(scroller)
    expect(scroller).toHaveClass(
      'sidebar-pdf-viewer__scroller',
      'absolute',
      'inset-0',
      'overflow-auto',
      'overscroll-contain',
    )
    expect(scroller).toHaveAttribute('tabindex', '0')
    expect(scroller.querySelector('.pdfViewer')).toBeInTheDocument()
  })

  it('passes the document inputs to the viewer hook', () => {
    const jumpRequest = { page: 3, blockId: 'p0-b1', requestId: 7 }
    const mineruPages = [makeMineruPage(0, [{ id: 'p0-b1', bbox: [33, 61, 455, 71], text: 'Received' }])]
    const onPageChange = vi.fn()
    const onMissingRetry = vi.fn()
    const onBlockHover = vi.fn()
    const onBlockClick = vi.fn()
    renderViewer({ jumpRequest, mineruPages, onPageChange, onMissingRetry, onBlockHover, onBlockClick })

    expect(mockViewer.options).toMatchObject({
      pdfUrl: 'https://example.com/test.pdf',
      jumpRequest,
      mineruPages,
      onPageChange,
      onMissingRetry,
    })
  })

  it('shows Chinese PDF toolbar copy before and after the document loads', () => {
    mockViewer.state.loaded = false
    mockViewer.state.pageCount = 0
    const { container } = render(
      <I18nextProvider i18n={createLocaleI18n('zh')}>
        <SidebarPdfViewer pdfUrl="https://example.com/test.pdf" jumpRequest={null} />
      </I18nextProvider>,
    )
    const toolbar = container.firstChild?.firstElementChild as HTMLElement
    expect(toolbar).toHaveTextContent('加载中...')
    expect(toolbar).not.toHaveTextContent('Loading...')

    updateViewer({ loaded: true, pageCount: 10 })

    expect(toolbar).not.toHaveTextContent('加载中...')
    expect(toolbar).toHaveTextContent('适宽')
    expect(toolbar).toHaveTextContent('拖动')
    for (const name of ['上一页', '下一页', '缩小', '放大', 'PDF 适应宽度']) {
      expect(within(toolbar).getByRole('button', { name })).toBeInTheDocument()
    }

    const leftovers: string[] = []
    for (const element of [toolbar, ...toolbar.querySelectorAll('*')]) {
      const values = [
        ...Array.from(element.childNodes)
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.textContent ?? ''),
        element.getAttribute('aria-label') ?? '',
        element.getAttribute('title') ?? '',
      ]
      for (const value of values) {
        if (/[a-z]/i.test(value.replace(/PDF/g, ''))) leftovers.push(value)
      }
    }
    expect(leftovers).toEqual([])
  })

  it('steps one page per toolbar button and disables the ends', () => {
    mockViewer.state.page = 5
    const { getByLabelText } = renderViewer()
    expect(getByLabelText('Previous page').parentElement?.textContent).toBe('5 / 10')

    fireEvent.click(getByLabelText('Next page'))
    expect(mockViewer.state.goToPage).toHaveBeenLastCalledWith(6)

    fireEvent.click(getByLabelText('Previous page'))
    expect(mockViewer.state.goToPage).toHaveBeenLastCalledWith(4)

    updateViewer({ page: 1 })
    expect(getByLabelText('Previous page')).toBeDisabled()
    expect(getByLabelText('Next page')).not.toBeDisabled()

    updateViewer({ page: 10 })
    expect(getByLabelText('Next page')).toBeDisabled()
    expect(getByLabelText('Previous page')).not.toBeDisabled()
  })

  it('provides zoom controls backed by the viewer hook', () => {
    const { getByLabelText, getByText } = renderViewer()
    expect(getByText('Fit')).toBeInTheDocument()
    expect(getByLabelText('Fit PDF to width')).toBeDisabled()

    fireEvent.click(getByLabelText('Zoom in'))
    expect(mockViewer.state.zoomTo).toHaveBeenLastCalledWith(1.2)

    mockViewer.state.zoomTo.mockClear()
    updateViewer({ scale: 1.5, isFitWidth: false })
    expect(getByText('150%')).toBeInTheDocument()
    fireEvent.click(getByLabelText('Zoom in'))
    expect(mockViewer.state.zoomTo.mock.calls[0][0]).toBeCloseTo(1.8)
    expect(getByLabelText('Fit PDF to width')).not.toBeDisabled()

    fireEvent.click(getByLabelText('Zoom out'))
    expect(mockViewer.state.zoomTo.mock.calls[1][0]).toBeCloseTo(1.25)

    fireEvent.click(getByLabelText('Fit PDF to width'))
    expect(mockViewer.state.fitWidth).toHaveBeenCalledTimes(1)

    updateViewer({ scale: 0.35, isFitWidth: false })
    expect(getByLabelText('Zoom out')).toBeDisabled()
    expect(getByLabelText('Zoom in')).not.toBeDisabled()

    updateViewer({ scale: 3, isFitWidth: false })
    expect(getByLabelText('Zoom in')).toBeDisabled()
    expect(getByLabelText('Zoom out')).not.toBeDisabled()
  })

  it('pages with the keyboard while the pointer is over the PDF', () => {
    mockViewer.state.page = 2
    mockViewer.state.pageCount = 10
    const { container } = renderViewer()
    const viewport = getViewport(container)
    fireEvent.mouseEnter(viewport)

    const press = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
      document.dispatchEvent(event)
      return event
    }
    const goToPage = mockViewer.state.goToPage

    const pageDown = press({ key: 'PageDown' })
    expect(pageDown.defaultPrevented).toBe(true)
    expect(goToPage).toHaveBeenLastCalledWith(3)

    updateViewer({ page: 3 })
    const altDown = press({ key: 'ArrowDown', altKey: true })
    expect(altDown.defaultPrevented).toBe(true)
    expect(goToPage).toHaveBeenLastCalledWith(4)

    updateViewer({ page: 3 })
    const pageUp = press({ key: 'PageUp' })
    expect(pageUp.defaultPrevented).toBe(true)
    expect(goToPage).toHaveBeenLastCalledWith(2)

    updateViewer({ page: 2 })
    const altUp = press({ key: 'ArrowUp', altKey: true })
    expect(altUp.defaultPrevented).toBe(true)
    expect(goToPage).toHaveBeenLastCalledWith(1)

    goToPage.mockClear()
    const altPageDown = press({ key: 'PageDown', altKey: true })
    expect(altPageDown.defaultPrevented).toBe(false)
    const altPageUp = press({ key: 'PageUp', altKey: true })
    expect(altPageUp.defaultPrevented).toBe(false)
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
      expect(press({ key: 'PageDown', ...modifier }).defaultPrevented).toBe(false)
    }
    expect(goToPage).not.toHaveBeenCalled()

    updateViewer({ page: 10 })
    const atEnd = press({ key: 'PageDown' })
    expect(atEnd.defaultPrevented).toBe(true)
    expect(goToPage).not.toHaveBeenCalled()

    updateViewer({ page: 1 })
    const atStart = press({ key: 'PageUp' })
    expect(atStart.defaultPrevented).toBe(true)
    expect(goToPage).not.toHaveBeenCalled()

    updateViewer({ page: 5 })
    fireEvent.mouseLeave(viewport)
    const away = press({ key: 'PageDown' })
    expect(away.defaultPrevented).toBe(false)
    expect(goToPage).not.toHaveBeenCalled()
  })

  it('pages with the keyboard when focus is inside the PDF viewport', () => {
    mockViewer.state.page = 4
    mockViewer.state.pageCount = 10
    const { container } = renderViewer()
    const scroller = getScroller(container)
    scroller.focus()
    expect(document.activeElement).toBe(scroller)

    const event = new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true, cancelable: true })
    scroller.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(mockViewer.state.goToPage).toHaveBeenLastCalledWith(5)
  })

  it('leaves keys typed in editable content to that target while the pointer is over the PDF', () => {
    mockViewer.state.page = 4
    mockViewer.state.pageCount = 10
    const { container } = renderViewer()
    fireEvent.mouseEnter(getViewport(container))

    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    const span = document.createElement('span')
    editable.appendChild(span)
    document.body.appendChild(editable)
    const editableEvent = new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true, cancelable: true })
    span.dispatchEvent(editableEvent)
    expect(editableEvent.defaultPrevented).toBe(false)
    expect(mockViewer.state.goToPage).not.toHaveBeenCalled()

    const input = document.createElement('input')
    document.body.appendChild(input)
    const inputEvent = new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true, cancelable: true })
    input.dispatchEvent(inputEvent)
    expect(inputEvent.defaultPrevented).toBe(false)
    expect(mockViewer.state.goToPage).not.toHaveBeenCalled()

    editable.remove()
    input.remove()
  })

  it('ignores a keydown another handler already consumed', () => {
    mockViewer.state.page = 4
    mockViewer.state.pageCount = 10
    const { container } = renderViewer()
    fireEvent.mouseEnter(getViewport(container))

    const event = new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true, cancelable: true })
    event.preventDefault()
    document.dispatchEvent(event)
    expect(mockViewer.state.goToPage).not.toHaveBeenCalled()
  })

  it('captures browser zoom gestures inside the PDF viewport and zooms the PDF instead', () => {
    const { container } = renderViewer()
    const viewport = getViewport(container)

    const plainWheel = new WheelEvent('wheel', { deltaY: 80, cancelable: true, bubbles: true })
    viewport.dispatchEvent(plainWheel)
    expect(plainWheel.defaultPrevented).toBe(false)
    expect(mockViewer.state.zoomTo).not.toHaveBeenCalled()

    const zoomInWheel = new WheelEvent('wheel', { metaKey: true, deltaY: -80, cancelable: true, bubbles: true })
    viewport.dispatchEvent(zoomInWheel)
    expect(zoomInWheel.defaultPrevented).toBe(true)
    expect(mockViewer.state.zoomTo).toHaveBeenLastCalledWith(1.2)

    const zoomOutWheel = new WheelEvent('wheel', { ctrlKey: true, deltaY: 80, cancelable: true, bubbles: true })
    viewport.dispatchEvent(zoomOutWheel)
    expect(zoomOutWheel.defaultPrevented).toBe(true)
    expect(mockViewer.state.zoomTo).toHaveBeenLastCalledWith(1 / 1.2)
  })

  it('pans the PDF pages by dragging the preview area', () => {
    const { container } = renderViewer()
    const viewport = getViewport(container)
    const scroller = getScroller(container)
    scroller.scrollLeft = 50
    scroller.scrollTop = 100

    fireEvent.mouseDown(viewport, { button: 0, clientX: 200, clientY: 300 })
    expect(viewport).toHaveClass('cursor-grabbing')
    fireEvent.mouseMove(document, { clientX: 170, clientY: 250 })
    fireEvent.mouseUp(document)

    expect(scroller.scrollLeft).toBe(80)
    expect(scroller.scrollTop).toBe(150)
    expect(viewport).toHaveClass('cursor-grab')
    expect(document.body.style.cursor).toBe('')
  })

  it('clears an existing text selection when a drag starts on blank space', () => {
    const page = makePage()
    mockViewer.state.pageElements = [page]
    const mineruPages = [makeMineruPage(0, [{ id: 'p0-b1', bbox: [33, 61, 455, 71], text: 'Received' }])]
    const onBlockClick = vi.fn()
    const { container, getByTestId } = renderViewer({ mineruPages, onBlockClick })
    const viewport = getViewport(container)
    const box = getByTestId('mineru-box-p0-b1')

    let selected = true
    const removeAllRanges = vi.fn(() => {
      selected = false
    })
    vi.spyOn(window, 'getSelection').mockReturnValue({
      get isCollapsed() {
        return !selected
      },
      get rangeCount() {
        return selected ? 1 : 0
      },
      toString: () => (selected ? 'selected words' : ''),
      removeAllRanges,
    } as unknown as Selection)

    fireEvent.mouseDown(viewport, { button: 0, clientX: 200, clientY: 300 })
    expect(removeAllRanges).toHaveBeenCalledTimes(1)
    fireEvent.mouseUp(document)
    fireEvent.click(box)
    expect(onBlockClick).toHaveBeenCalledWith('p0-b1', 'pdf')
  })

  it('leaves presses on text and links to the browser instead of panning', () => {
    const page = makePage()
    const textLayer = document.createElement('div')
    textLayer.className = 'textLayer'
    const span = document.createElement('span')
    span.textContent = 'Sentence text'
    textLayer.appendChild(span)
    const link = document.createElement('a')
    link.href = '#'
    link.textContent = 'Citation link'
    page.appendChild(textLayer)
    page.appendChild(link)
    mockViewer.state.pageElements = [page]

    const { container } = renderViewer()
    const viewport = getViewport(container)
    const scroller = getScroller(container)
    scroller.scrollLeft = 50
    scroller.scrollTop = 100

    for (const target of [span, link]) {
      fireEvent.mouseDown(target, { button: 0, clientX: 200, clientY: 300 })
      fireEvent.mouseMove(document, { clientX: 170, clientY: 250 })
      fireEvent.mouseUp(document)
      expect(scroller.scrollLeft).toBe(50)
      expect(scroller.scrollTop).toBe(100)
      expect(viewport).toHaveClass('cursor-grab')
    }
  })

  it('reports MinerU block hover and clicks from the page overlay', () => {
    const page = makePage()
    const mineruPages = [
      makeMineruPage(0, [
        { id: 'p0-b1', bbox: [33, 61, 455, 71], text: 'Received 14 January 2024' },
        { id: 'p0-b2', bbox: [66, 69, 508, 208], text: '', type: 'image' },
      ]),
    ]
    mockViewer.state.pageElements = [page]
    const onBlockHover = vi.fn()
    const onBlockClick = vi.fn()
    const { getByTestId } = renderViewer({ mineruPages, onBlockHover, onBlockClick })

    const box = getByTestId('mineru-box-p0-b1')
    expect(box).toHaveAttribute('aria-label', 'Received 14 January 2024')
    expect(box).toHaveAttribute('data-tooltip')
    expect(box).not.toHaveClass(MINERU_BLOCK_SELECTED_CLASS)
    expect(page).toContainElement(box)

    fireEvent.mouseMove(box)
    expect(onBlockHover).toHaveBeenLastCalledWith('p0-b1', 'pdf')
    expect(onBlockHover).toHaveBeenCalledTimes(1)
    fireEvent.mouseMove(box)
    expect(onBlockHover).toHaveBeenCalledTimes(1)

    fireEvent.mouseLeave(page)
    expect(onBlockHover).toHaveBeenLastCalledWith(null, 'pdf')
    expect(onBlockHover).toHaveBeenCalledTimes(2)

    fireEvent.click(box)
    expect(onBlockClick).toHaveBeenCalledWith('p0-b1', 'pdf')
  })

  it('picks the smallest block under the pointer when the text layer covers the buttons', () => {
    const page = makePage()
    page.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 576, bottom: 782, width: 576, height: 782, x: 0, y: 0 }) as DOMRect
    const mineruPages = [
      makeMineruPage(0, [
        { id: 'page-block', bbox: [0, 0, 576, 782], text: 'page text' },
        { id: 'small-block', bbox: [100, 100, 200, 200], text: 'small text' },
      ]),
    ]
    mockViewer.state.pageElements = [page]
    const onBlockHover = vi.fn()
    const onBlockClick = vi.fn()
    renderViewer({ mineruPages, onBlockHover, onBlockClick })

    fireEvent.mouseMove(page, { clientX: 150, clientY: 150 })
    expect(onBlockHover).toHaveBeenLastCalledWith('small-block', 'pdf')

    fireEvent.mouseMove(page, { clientX: 300, clientY: 300 })
    expect(onBlockHover).toHaveBeenLastCalledWith('page-block', 'pdf')

    fireEvent.mouseMove(page, { clientX: 800, clientY: 800 })
    expect(onBlockHover).toHaveBeenLastCalledWith(null, 'pdf')

    fireEvent.click(page, { clientX: 150, clientY: 150 })
    expect(onBlockClick).toHaveBeenCalledWith('small-block', 'pdf')
  })

  it('ignores the block click that ends a drag and reports the next click', () => {
    const page = makePage()
    mockViewer.state.pageElements = [page]
    const mineruPages = [makeMineruPage(0, [{ id: 'p0-b1', bbox: [33, 61, 455, 71], text: 'Received' }])]
    const onBlockClick = vi.fn()
    const { container, getByTestId } = renderViewer({ mineruPages, onBlockClick })
    const viewport = getViewport(container)
    const box = getByTestId('mineru-box-p0-b1')

    fireEvent.mouseDown(viewport, { button: 0, clientX: 200, clientY: 300 })
    fireEvent.mouseMove(document, { clientX: 150, clientY: 300 })
    fireEvent.mouseUp(document)
    fireEvent.click(box)
    expect(onBlockClick).not.toHaveBeenCalled()

    fireEvent.click(box)
    expect(onBlockClick).toHaveBeenCalledWith('p0-b1', 'pdf')
  })

  it('ignores block clicks while a text selection is active', () => {
    const page = makePage()
    mockViewer.state.pageElements = [page]
    const mineruPages = [makeMineruPage(0, [{ id: 'p0-b1', bbox: [33, 61, 455, 71], text: 'Received' }])]
    const onBlockClick = vi.fn()
    const { getByTestId } = renderViewer({ mineruPages, onBlockClick })
    const box = getByTestId('mineru-box-p0-b1')

    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => 'selected words',
    } as unknown as Selection)
    fireEvent.click(box)
    expect(onBlockClick).not.toHaveBeenCalled()

    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: true,
      rangeCount: 1,
      toString: () => '',
    } as unknown as Selection)
    fireEvent.click(box)
    expect(onBlockClick).toHaveBeenCalledWith('p0-b1', 'pdf')
  })

  it('ignores block clicks on links inside the page', () => {
    const page = makePage()
    const link = document.createElement('a')
    link.href = '#'
    page.appendChild(link)
    mockViewer.state.pageElements = [page]
    const mineruPages = [makeMineruPage(0, [{ id: 'p0-b1', bbox: [33, 61, 455, 71], text: 'Received' }])]
    const onBlockClick = vi.fn()
    renderViewer({ mineruPages, onBlockClick })

    fireEvent.click(link)
    expect(onBlockClick).not.toHaveBeenCalled()
  })

  it('applies the selected class to blocks rendered after the selection', () => {
    emitMineruBlockSelect('p0-b1', 'note')
    const page = makePage()
    mockViewer.state.pageElements = [page]
    const mineruPages = [makeMineruPage(0, [{ id: 'p0-b1', bbox: [33, 61, 455, 71], text: 'Received' }])]
    const { getByTestId } = renderViewer({ mineruPages })

    expect(getByTestId('mineru-box-p0-b1')).toHaveClass(MINERU_BLOCK_SELECTED_CLASS)
  })

  it('syncs the selected block class from MinerU select events', () => {
    const page = makePage()
    mockViewer.state.pageElements = [page]
    const mineruPages = [makeMineruPage(0, [{ id: 'p0-b1', bbox: [33, 61, 455, 71], text: 'Received' }])]
    const { getByTestId } = renderViewer({ mineruPages })
    const box = getByTestId('mineru-box-p0-b1')

    act(() => emitMineruBlockSelect('p0-b1', 'note'))
    expect(box).toHaveClass(MINERU_BLOCK_SELECTED_CLASS)

    act(() => emitMineruBlockSelect(null))
    expect(box).not.toHaveClass(MINERU_BLOCK_SELECTED_CLASS)
  })

  it('flashes a selected MinerU box when its page renders', async () => {
    emitMineruBlockSelect('p0-b1', 'note')
    const page = makePage()
    mockViewer.state.pageElements = [page]
    const mineruPages = [makeMineruPage(0, [{ id: 'p0-b1', bbox: [66, 69, 508, 208], text: '', type: 'image' }])]
    const { getByTestId } = renderViewer({ mineruPages })
    const box = getByTestId('mineru-box-p0-b1')

    await waitFor(() => expect(box).toHaveClass(MINERU_BLOCK_CLICKED_CLASS))
    await waitFor(() => expect(box).not.toHaveClass(MINERU_BLOCK_CLICKED_CLASS), { timeout: 1500 })
  })

  it('puts the block host back when the PDF page view removes it', async () => {
    const page = makePage()
    mockViewer.state.pageElements = [page]
    const mineruPages = [makeMineruPage(0, [{ id: 'p0-b1', bbox: [33, 61, 455, 71], text: 'Received' }])]
    const { getByTestId, unmount } = renderViewer({ mineruPages })
    const box = getByTestId('mineru-box-p0-b1')
    const host = box.parentElement as HTMLElement

    expect(host.parentElement).toBe(page)
    expect(host).toHaveClass('pointer-events-none', 'absolute', 'inset-0', 'z-[1]')

    host.remove()
    expect(page).not.toContainElement(host)
    await waitFor(() => expect(page).toContainElement(host))

    unmount()
    expect(page).not.toContainElement(host)
  })

  it('renders block overlays only for pages within six of the current page', () => {
    const pages = Array.from({ length: 21 }, () => makePage())
    mockViewer.state.pageElements = pages
    mockViewer.state.page = 10
    const mineruPages = Array.from({ length: 21 }, (_, pageIndex) =>
      makeMineruPage(pageIndex, [{ id: `p${pageIndex}-b1`, bbox: [10, 10, 100, 100], text: `Page ${pageIndex}` }]),
    )
    const { queryByTestId } = renderViewer({ mineruPages })

    expect(queryByTestId('mineru-box-p2-b1')).not.toBeInTheDocument()
    expect(queryByTestId('mineru-box-p3-b1')).toBeInTheDocument()
    expect(queryByTestId('mineru-box-p15-b1')).toBeInTheDocument()
    expect(queryByTestId('mineru-box-p16-b1')).not.toBeInTheDocument()

    updateViewer({ page: 1 })
    expect(queryByTestId('mineru-box-p6-b1')).toBeInTheDocument()
    expect(queryByTestId('mineru-box-p7-b1')).not.toBeInTheDocument()
  })

  it.each([
    ['missing', 'This PDF is no longer available. It may have been replaced or deleted.'],
    ['damaged', 'This PDF file is damaged and cannot be opened.'],
    ['network', 'Could not load the PDF file. Check your connection and retry.'],
  ] as const)('shows the %s error without a document and retries', (kind, message) => {
    mockViewer.state.loaded = false
    mockViewer.state.error = kind
    const { getByRole, queryByText } = renderViewer()

    const alert = getByRole('alert')
    expect(alert).toHaveTextContent(message)
    expect(queryByText('Loading...')).not.toBeInTheDocument()

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(mockViewer.state.retry).toHaveBeenCalledTimes(1)
  })

  it('keeps the open document and shows a page error as a top strip', () => {
    const page = makePage()
    mockViewer.state.pageElements = [page]
    mockViewer.state.error = 'network'
    const { container, getByRole, getByLabelText } = renderViewer()

    const alert = getByRole('alert')
    expect(alert).toHaveTextContent('Could not load the PDF file. Check your connection and retry.')
    expect(alert).toHaveClass('top-0')
    expect(getByLabelText('Previous page').parentElement?.textContent).toBe('1 / 10')
    expect(getScroller(container)).toContainElement(page)

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(mockViewer.state.retry).toHaveBeenCalledTimes(1)
  })

  it('asks for the PDF password and submits the entered value', () => {
    const submit = vi.fn()
    mockViewer.state.loaded = false
    mockViewer.state.password = { wrong: false, submit }
    const { getByLabelText, getByRole, queryByText } = renderViewer()

    expect(screen.getByText('This PDF is password protected.')).toBeInTheDocument()
    expect(queryByText('Wrong password. Try again.')).not.toBeInTheDocument()
    const input = getByLabelText('Password')
    expect(input).toHaveAttribute('type', 'password')
    expect(input).toHaveAttribute('autocomplete', 'off')

    fireEvent.change(input, { target: { value: 'secret' } })
    fireEvent.click(getByRole('button', { name: 'Open' }))
    expect(submit).toHaveBeenCalledWith('secret')
    expect(input).toHaveValue('')

    updateViewer({ password: { wrong: true, submit } })
    expect(screen.getByText('Wrong password. Try again.')).toBeInTheDocument()
    fireEvent.change(input, { target: { value: 'again' } })
    fireEvent.submit(input.closest('form') as HTMLFormElement)
    expect(submit).toHaveBeenLastCalledWith('again')
  })

  it('shows the error and password copy in Chinese', () => {
    mockViewer.state.loaded = false
    mockViewer.state.error = 'missing'
    mockViewer.state.password = { wrong: true, submit: vi.fn() }
    render(
      <I18nextProvider i18n={createLocaleI18n('zh')}>
        <SidebarPdfViewer pdfUrl="https://example.com/test.pdf" jumpRequest={null} />
      </I18nextProvider>,
    )

    expect(screen.getByText('找不到这个 PDF，文件可能已被替换或删除。')).toBeInTheDocument()
    expect(screen.getByText('这个 PDF 有密码保护。')).toBeInTheDocument()
    expect(screen.getByText('密码不对，请重试。')).toBeInTheDocument()
    expect(screen.getByLabelText('密码')).toHaveAttribute('type', 'password')
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '打开' })).toBeInTheDocument()
  })
})
