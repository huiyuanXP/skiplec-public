import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { DiagramView } from './DiagramView'
import { Whiteboard } from './Whiteboard'

// Use the same ESM entry as Vite. Node otherwise resolves the package's UMD build.
vi.mock('@panzoom/panzoom', () => vi.importActual('@panzoom/panzoom/dist/panzoom.es.js'))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      Object.entries(options ?? {}).reduce((text, [name, value]) => text.replace(`{{${name}}}`, String(value)), key),
  }),
}))

const board = `<svg viewBox="0 0 600 300">
  <rect id="r1" data-step="1" width="10" height="10"/>
  <rect id="r2" data-step="2" width="10" height="10"/>
  <g id="s1" data-say="1"><text>first</text></g><g id="s2" data-say="2"><text>second</text></g>
</svg>`

const diagram = (svg: string) => ({ title: 'TLB path', alt: 'The CPU asks the TLB', svg })

beforeAll(() => {
  // jsdom has no top layer or native modal lifecycle.
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true
  }
  HTMLDialogElement.prototype.close = function () {
    this.open = false
  }
})

describe('DiagramView', () => {
  it('uses the drawing language for ambiguous labels and the label language for distinct ones', () => {
    const svg = '<svg><text>骨と海のかんけい</text><text>这是中文</text><text>結論</text></svg>'
    render(<DiagramView diagram={diagram(svg)} />)
    const labels = within(screen.getByRole('img'))
    expect(labels.getByText('骨と海のかんけい').closest('[lang]')).toHaveAttribute('lang', 'ja')
    expect(labels.getByText('这是中文').closest('[lang]')).toHaveAttribute('lang', 'zh-CN')
    expect(labels.getByText('結論').closest('[lang]')).toHaveAttribute('lang', 'ja')
  })

  it('shows readable labels on a compact diagram and keeps the original correction text when requested', () => {
    const svg =
      '<svg viewBox="0 0 720 300"><rect width="400" height="200"/><text font-weight="600">TLB</text><text font-weight="600">Memory</text></svg>'
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe() {
          this.callback(
            [{ contentRect: new DOMRect(0, 0, 360, 150) } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          )
        }
        disconnect() {}
      },
    )
    const measure = vi.spyOn(SVGElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: SVGElement,
    ) {
      return this.localName === 'svg'
        ? new DOMRect(0, 0, 360, 150)
        : new DOMRect(this.textContent === 'TLB' ? 50 : 250, 50, 25, 8)
    })
    try {
      const onExplore = vi.fn()
      const { rerender } = render(<DiagramView diagram={diagram(svg)} onExplore={onExplore} />)
      expect(screen.getByRole('button', { name: 'Explore TLB' })).toHaveTextContent(/^TLB$/)
      expect(screen.getByRole('button', { name: 'Explore Memory' })).toHaveTextContent(/^Memory$/)
      expect(screen.getByRole('img')).toHaveAttribute('data-pins')
      measure.mockImplementation(function (this: SVGElement) {
        return this.localName === 'svg' ? new DOMRect(0, 0, 198, 125) : new DOMRect(12, 65, 25, 8)
      })
      const dense = diagram(
        '<svg viewBox="0 0 720 460"><rect width="200" height="300"/><text>TLB</text><text>Memory</text><text>Cache</text><text>Page table</text><text>CPU</text></svg>',
      )
      rerender(<DiagramView diagram={dense} onExplore={onExplore} />)
      expect(screen.getAllByRole('button', { name: /Diagram point/ })).toHaveLength(5)
      rerender(<DiagramView diagram={diagram(svg)} onExplore={onExplore} preserveLabels />)
      expect(screen.getByRole('img')).not.toHaveAttribute('data-pins')
    } finally {
      measure.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('keeps pins clear of text that stays visible in the drawing', () => {
    const svg =
      '<svg viewBox="0 0 600 300"><rect width="400" height="200"/><text>Cache</text><text>1/2, 2/4, 3/6</text></svg>'
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe() {
          this.callback(
            [{ contentRect: new DOMRect(0, 0, 360, 180) } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          )
        }
        disconnect() {}
      },
    )
    const measure = vi.spyOn(SVGElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: SVGElement,
    ) {
      if (this.localName === 'svg') return new DOMRect(0, 0, 360, 180)
      if (this.localName === 'rect') return new DOMRect(0, 0, 200, 100)
      return this.textContent === 'Cache' ? new DOMRect(200, 40, 40, 12) : new DOMRect(190, 48, 160, 12)
    })
    try {
      render(<DiagramView diagram={diagram(svg)} onExplore={vi.fn()} />)
      expect(screen.getByRole('button', { name: 'Explore Cache' })).toHaveStyle({ top: '36px' })
    } finally {
      measure.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('keeps concept-map text visible without pins at a narrow width', () => {
    const svg =
      '<svg viewBox="0 0 280 150" data-layout="concept-map"><rect width="120" height="52"/><text>Cache</text><text>Memory</text></svg>'
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe() {
          this.callback(
            [{ contentRect: new DOMRect(0, 0, 280, 150) } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          )
        }
        disconnect() {}
      },
    )
    const measure = vi.spyOn(SVGElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: SVGElement,
    ) {
      if (this.localName === 'svg') return new DOMRect(0, 0, 280, 150)
      if (this.localName === 'rect') return new DOMRect(10, 10, 120, 52)
      return new DOMRect(20, 30, 40, 8)
    })
    try {
      render(<DiagramView diagram={diagram(svg)} onExplore={vi.fn()} />)
      const image = screen.getByRole('img')
      expect(image).not.toHaveAttribute('data-pins')
      expect(image.querySelectorAll('[data-vs-pinned]')).toHaveLength(0)
      expect(image.querySelectorAll('text')).toHaveLength(2)
      expect(screen.getByRole('button', { name: 'Explore Cache' })).toBeInTheDocument()
    } finally {
      measure.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('keeps a saved label visible when its numbered pin cannot be placed', () => {
    const svg =
      '<svg viewBox="0 0 24 24"><rect width="12" height="12"/><text>Cache</text><text>Memory</text></svg>'
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe() {
          this.callback(
            [{ contentRect: new DOMRect(0, 0, 24, 24) } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          )
        }
        disconnect() {}
      },
    )
    const measure = vi.spyOn(SVGElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: SVGElement,
    ) {
      if (this.localName === 'svg') return new DOMRect(0, 0, 24, 24)
      if (this.localName === 'rect') return new DOMRect(0, 0, 12, 12)
      return new DOMRect(4, 8, 8, 8)
    })
    try {
      render(<DiagramView diagram={diagram(svg)} onExplore={vi.fn()} />)
      const image = screen.getByRole('img')
      expect(image).toHaveAttribute('data-pins')
      const labels = image.querySelectorAll('text')
      expect(labels).toHaveLength(2)
      expect(labels[0]).toHaveAttribute('data-vs-pinned')
      expect(labels[1]).not.toHaveAttribute('data-vs-pinned')
    } finally {
      measure.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('turns saved diagram concepts into keyboard and click targets, retaining the full picture', () => {
    const onExplore = vi.fn()
    const svg =
      '<svg viewBox="0 0 720 480"><rect width="200" height="160"/><text style="font-weight:600">Swarm：多个智能体</text><text>分工执行</text><text font-weight="700">Memory</text></svg>'
    render(<DiagramView diagram={diagram(svg)} onExplore={onExplore} />)
    fireEvent.click(screen.getByRole('button', { name: 'Explore Swarm' }))
    expect(onExplore).toHaveBeenLastCalledWith('Swarm')
    fireEvent.click(screen.getByRole('img').querySelectorAll('text')[2])
    expect(onExplore).toHaveBeenLastCalledWith('Memory')
    fireEvent.click(screen.getByRole('button', { name: 'Enlarge diagram' }))
    const dialog = within(screen.getByRole('dialog'))
    const enlargedLabel = dialog.getByRole('img').querySelector('text')
    if (!enlargedLabel) throw new Error('Expected a visible concept')
    // jsdom lacks PointerEvent, so supply mouse coordinates on the pointer events.
    fireEvent(enlargedLabel, new MouseEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 8 }))
    fireEvent(enlargedLabel, new MouseEvent('pointermove', { bubbles: true, clientX: 90, clientY: 8 }))
    fireEvent.click(enlargedLabel)
    expect(onExplore).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('dialog')).toBeVisible()
    fireEvent.pointerDown(enlargedLabel)
    fireEvent.click(enlargedLabel)
    expect(onExplore).toHaveBeenLastCalledWith('Swarm')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps a full label that equals the current step as one concept', () => {
    const onExplore = vi.fn()
    const svg = '<svg viewBox="0 0 600 120"><rect width="200" height="60"/><text>映射 f: A→B</text></svg>'
    render(<DiagramView diagram={diagram(svg)} currentTerm="映射 f: A→B" onExplore={onExplore} />)

    const buttons = screen.getAllByRole('button', { name: /^Explore / })
    expect(buttons).toHaveLength(1)
    const button = buttons[0]
    if (!button) throw new Error('Expected one concept button')
    fireEvent.click(button)
    expect(onExplore).toHaveBeenCalledWith('映射 f: A→B')
  })

  it('keeps every visible label together with earlier headings and labels beyond twelve', () => {
    const onExplore = vi.fn()
    const labels = Array.from({ length: 16 }, (_, index) =>
      `<text${index === 0 ? ' font-weight="700"' : ''}>Concept ${index + 1}</text>`,
    ).join('')
    const svg = `<svg viewBox="0 0 600 400"><rect width="200" height="200"/>${labels}</svg>`
    render(<DiagramView diagram={diagram(svg)} onExplore={onExplore} />)
    for (let index = 1; index <= 16; index += 1) {
      expect(screen.getByRole('button', { name: `Explore Concept ${index}` })).toBeInTheDocument()
    }
    expect(screen.getByRole('img').querySelectorAll('text[data-vs-topic]')).toHaveLength(16)
  })

  it('excludes metadata, hidden text and scripts from the available concepts', () => {
    const onExplore = vi.fn()
    const svg =
      '<svg viewBox="0 0 600 100"><defs><text>secret</text></defs><g opacity="0"><text>hidden</text></g><script>code</script><text onclick="evil()">Cache</text></svg>'
    render(<DiagramView diagram={diagram(svg)} onExplore={onExplore} />)
    expect(screen.queryByRole('button', { name: /secret|hidden|code/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Explore Cache' }))
    expect(onExplore).toHaveBeenCalledWith('Cache')
    expect(screen.getByRole('img').querySelector('[onclick], script')).toBeNull()
  })

  it('keeps a diagram without text explorable from its own subject', () => {
    const onExplore = vi.fn()
    render(
      <DiagramView
        diagram={diagram('<svg viewBox="0 0 90 50"><circle cx="20" cy="20" r="10"/></svg>')}
        onExplore={onExplore}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Ask about this diagram' }))
    expect(onExplore).toHaveBeenCalledWith('TLB path')
  })

  it('walks through a saved single drawing without asking the model until the learner opens a concept', () => {
    const svg =
      '<svg viewBox="0 0 500 220"><text x="8" y="35">Cache: A local copy</text><text x="90" y="90">Memory: The backing store</text></svg>'
    const explore = vi.fn()
    render(<DiagramView diagram={diagram(svg)} onExplore={explore} guided />)
    expect(screen.getByText('A local copy')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Next concept' }))
    expect(screen.getByText('The backing store')).toBeVisible()
    expect(explore).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Study this concept' }))
    expect(explore).toHaveBeenCalledWith('Memory')
    fireEvent.click(screen.getByRole('button', { name: 'Previous concept' }))
    expect(screen.getByText('A local copy')).toBeVisible()
  })

  it('opens an isolated, sanitized drawing with zoom controls and restores focus on close', () => {
    const svg =
      '<svg viewBox="0 0 600 300"><defs><marker id="tip"/></defs><line marker-end="url(#tip)" onclick="evil()"/><script>evil()</script></svg>'
    render(<DiagramView diagram={diagram(svg)} />)
    const trigger = screen.getByRole('button', { name: 'Enlarge diagram' })
    const previewId = screen.getByRole('img').querySelector('marker')?.id
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'TLB path' })
    const reader = within(dialog)
    const drawing = reader.getByRole('img', { name: 'The CPU asks the TLB' })
    const id = drawing.querySelector('marker')?.id
    expect(id).not.toEqual(previewId)
    expect(drawing.querySelector('line')).toHaveAttribute('marker-end', `url(#${id})`)
    expect(drawing.querySelector('script,[onclick]')).toBeNull()
    expect(reader.getByRole('button', { name: 'Zoom in' })).toBeEnabled()
    expect(reader.getByRole('button', { name: 'Zoom out' })).toBeDisabled()
    expect(reader.getByRole('button', { name: 'Fit diagram' })).toBeInTheDocument()
    fireEvent.click(reader.getByRole('button', { name: 'Close' }))
    expect(dialog).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('fits cropped labels and separates colliding text while keeping distinct labels in the drawing', async () => {
    const original = Object.getOwnPropertyDescriptor(SVGElement.prototype, 'getBBox')
    Object.defineProperty(SVGElement.prototype, 'getBBox', {
      configurable: true,
      value(this: SVGElement) {
        if (this.tagName === 'svg') return new DOMRect(0, 0, 116, 104)
        return new DOMRect(Number(this.getAttribute('x')), Number(this.getAttribute('y')) - 10, 30, 12)
      },
    })
    try {
      const svg =
        '<svg viewBox="0 0 100 100"><text x="5" y="30">Cache</text><text x="8" y="30">Memory</text><text x="85" y="30">CPU</text></svg>'
      render(<DiagramView diagram={diagram(svg)} />)
      const image = screen.getByRole('img')
      const captions = await screen.findByRole('list', { name: 'Diagram labels' })
      expect(captions).toHaveTextContent('Cache')
      expect(captions).toHaveTextContent('Memory')
      expect(image).toHaveTextContent('[1]')
      expect(image).toHaveTextContent('CPU')
      expect(image).not.toHaveTextContent('Memory')
      const bounds = image.querySelector('svg')?.getAttribute('viewBox')?.split(' ').map(Number) ?? []
      expect(bounds[0] + bounds[2]).toBeGreaterThanOrEqual(116)
      expect(bounds[1] + bounds[3]).toBeGreaterThanOrEqual(104)
    } finally {
      if (original) Object.defineProperty(SVGElement.prototype, 'getBBox', original)
      else Reflect.deleteProperty(SVGElement.prototype, 'getBBox')
    }
  })

  it('mounts a sanitized drawing with its alt text and caption', () => {
    render(<DiagramView diagram={diagram('<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>')} />)

    expect(screen.getByRole('img', { name: 'The CPU asks the TLB' }).querySelector('rect')).not.toBeNull()
    expect(screen.getByText('TLB path')).toBeInTheDocument()
  })

  it('never mounts scripts, handlers or foreign content from a hostile drawing', () => {
    const hostile =
      '<svg viewBox="0 0 10 10" onload="window.__pwned=1"><script>window.__pwned=2</script><a href="javascript:window.__pwned=3"><text onclick="window.__pwned=4">x</text></a><foreignObject><img src=x onerror="window.__pwned=5"></foreignObject><image href="https://evil.example/t.png"/><rect onmouseover="window.__pwned=6" width="5" height="5"/></svg>'
    const { container } = render(<DiagramView diagram={diagram(hostile)} />)

    expect(container.querySelector('script, a, foreignObject, image, img')).toBeNull()
    expect(container.innerHTML).not.toMatch(/on(load|click|error|mouseover)=/i)
    expect(container.innerHTML).not.toContain('evil.example')
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined()
  })

  it('tells the reader when the drawing cannot be shown', () => {
    render(<DiagramView diagram={diagram('<div>not a drawing</div>')} />)

    expect(screen.getByRole('alert')).toHaveTextContent('The diagram could not be shown.')
    expect(screen.queryByRole('button', { name: 'Enlarge diagram' })).not.toBeInTheDocument()
  })

  it('gives two diagrams on one page separate ids', () => {
    const svg = '<svg viewBox="0 0 10 10"><defs><marker id="m"/></defs><line marker-end="url(#m)"/></svg>'
    const { container } = render(
      <>
        <DiagramView diagram={diagram(svg)} />
        <DiagramView diagram={diagram(svg)} />
      </>,
    )

    const ids = Array.from(container.querySelectorAll('marker')).map((marker) => marker.id)
    expect(new Set(ids).size).toBe(2)
  })
})

describe('Whiteboard', () => {
  const steps = [{ say: 'The CPU asks.' }, { say: 'The TLB answers.' }]

  it('opens the current explanation of a legacy whiteboard without exposing later pages', () => {
    const onExplore = vi.fn()
    render(<Whiteboard diagram={diagram(board)} steps={steps} onExplore={onExplore} />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask about this step' }))
    expect(onExplore).toHaveBeenCalledWith('The CPU asks.')
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    fireEvent.click(screen.getByRole('button', { name: 'Ask about this step' }))
    expect(onExplore).toHaveBeenLastCalledWith('The TLB answers.')
  })

  it('presents the current step in readable text, with no future concepts or invisible click targets', () => {
    const onExplore = vi.fn()
    const svg =
      '<svg viewBox="0 0 600 300"><g data-step="1-1"><text>CPU</text></g><g data-step="2"><text>TLB</text></g><g data-say="2"><text>Translation</text></g></svg>'
    const lesson = [
      { term: 'CPU', say: 'The CPU asks.' },
      { term: 'TLB', say: 'The TLB answers.' },
    ]
    render(<Whiteboard diagram={diagram(svg)} steps={lesson} onExplore={onExplore} />)
    expect(screen.getByText(lesson[0].say)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Explore TLB' })).not.toBeInTheDocument()
    expect(screen.queryByTitle(lesson[1].say)).not.toBeInTheDocument()
    const [first, last] = screen.getByRole('img').querySelectorAll('text')
    fireEvent.click(last)
    expect(onExplore).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Explore CPU' }))
    expect(onExplore).toHaveBeenCalledWith('CPU')
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(screen.getByText(lesson[1].say)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Explore CPU' })).toBeNull()
    fireEvent.click(first)
    expect(onExplore).toHaveBeenCalledTimes(1)
    fireEvent.click(last)
    expect(onExplore).toHaveBeenLastCalledWith('TLB')
  })

  it('shares the selected step between the panel and the reader, keeping Escape inside the reader', () => {
    render(<Whiteboard diagram={diagram(board)} steps={steps} />)
    const trigger = screen.getByRole('button', { name: 'Enlarge diagram' })
    fireEvent.click(screen.getByRole('button', { name: 'Go to page 2' }))
    expect(screen.getByRole('button', { name: 'Go to page 2' })).toHaveAttribute('aria-current', 'step')
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog')
    const reader = within(dialog)
    expect(reader.getByText('Page 2 of 2')).toBeInTheDocument()
    fireEvent.keyDown(dialog, { key: 'ArrowLeft' })
    expect(reader.getByText('Page 1 of 2')).toBeInTheDocument()
    expect(reader.getByRole('img').querySelector('[data-step="2"]')).toHaveStyle({ opacity: '0' })
    fireEvent.click(reader.getByRole('button', { name: 'Next page' }))
    expect(reader.getByRole('img').querySelector('[data-step="2"]')).toHaveStyle({ opacity: '1' })
    expect(reader.getByRole('button', { name: 'Go to page 2' })).toHaveFocus()
    fireEvent.keyDown(reader.getByRole('button', { name: 'Go to page 2' }), { key: 'ArrowLeft' })
    expect(reader.getByRole('button', { name: 'Go to page 1' })).toHaveFocus()
    fireEvent.keyDown(reader.getByRole('button', { name: 'Go to page 1' }), { key: 'ArrowRight' })
    fireEvent.click(reader.getByRole('button', { name: 'Go to page 1' }))
    const drawerEscape = vi.fn()
    document.addEventListener('keydown', drawerEscape)
    fireEvent.keyDown(dialog, { key: 'Escape' })
    document.removeEventListener('keydown', drawerEscape)
    expect(drawerEscape).not.toHaveBeenCalled()
    expect(dialog).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument()
  })

  it('keeps every step reachable and resets a regenerated drawing', () => {
    const pages = Array.from({ length: 12 }, (_, i) => ({ say: `Explanation ${i + 1}` }))
    const { rerender } = render(
      <Whiteboard diagram={diagram('<svg viewBox="0 0 10 10"><rect/></svg>')} steps={pages} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Go to page 12' }))
    expect(screen.getByText('Explanation 12')).toBeInTheDocument()
    rerender(<Whiteboard diagram={diagram(board)} steps={steps} />)
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument()
  })

  it('starts on page 1 and turns pages, fading earlier narration', () => {
    const { container } = render(<Whiteboard diagram={diagram(board)} steps={steps} />)
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled()
    const rects = () => Array.from(container.querySelectorAll<SVGElement>('rect'))
    const says = () => Array.from(container.querySelectorAll<SVGElement>('g[data-say]'))
    expect(rects()[1].style.opacity).toBe('0')
    expect(says()[1].style.opacity).toBe('0')

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))

    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled()
    expect(rects()[1].style.opacity).toBe('1')
    expect(Number(says()[0].style.opacity)).toBeLessThan(1)
  })

  it('turns pages with the arrow keys', () => {
    render(<Whiteboard diagram={diagram(board)} steps={steps} />)

    fireEvent.keyDown(screen.getByTestId('vibe-diagram'), { key: 'ArrowRight' })
    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument()
    fireEvent.keyDown(screen.getByTestId('vibe-diagram'), { key: 'ArrowLeft' })
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument()
  })

  it('shows the page sentence itself when the drawing does not narrate', () => {
    render(
      <Whiteboard
        diagram={diagram('<svg viewBox="0 0 10 10"><rect data-step="2" width="5" height="5"/></svg>')}
        steps={steps}
      />,
    )

    expect(screen.getByText('The CPU asks.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(screen.getByText('The TLB answers.')).toBeInTheDocument()
  })

  it('leaves the narration to a drawing that carries it', () => {
    render(<Whiteboard diagram={diagram(board)} steps={steps} />)

    expect(screen.queryByText('The CPU asks.')).not.toBeInTheDocument()
  })
})
