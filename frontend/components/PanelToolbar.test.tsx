import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PanelToolbar } from './PanelToolbar'
import type { ReadingActionCommands, ReadingActionId, ReadingPanel } from '../lib/actions/types'
import { DEFAULT_TOOLBAR_PREFERENCES, type ToolbarPreferences } from '../lib/toolbarPreferences'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

interface Widths {
  container: number
  full: number
  icons: number
  collapsed: number
  palette: number
}

function rect(width: number): DOMRect {
  return {
    x: 0,
    y: 0,
    width,
    height: 32,
    top: 0,
    left: 0,
    right: width,
    bottom: 32,
    toJSON: () => ({}),
  } as DOMRect
}

function installWidths(widths: Widths): () => void {
  const original = HTMLElement.prototype.getBoundingClientRect
  let observerCallback: ((entries: Array<{ contentRect: { width: number } }>) => void) | null = null
  const originalResizeObserver = globalThis.ResizeObserver
  class MockResizeObserver {
    constructor(callback: (entries: Array<{ contentRect: { width: number } }>) => void) {
      observerCallback = callback
    }
    observe() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, writable: true, value: MockResizeObserver })
  ;(globalThis as { __setToolbarWidth?: (width: number) => void }).__setToolbarWidth = (width: number) => {
    widths.container = width
    observerCallback?.([{ contentRect: { width } }])
  }
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    const measure = this.dataset.measure
    if (measure === 'full') return rect(widths.full)
    if (measure === 'icons') return rect(widths.icons)
    if (measure === 'collapsed') return rect(widths.collapsed)
    if (measure === 'palette') return rect(widths.palette)
    if (this.dataset.testid === 'panel-toolbar-root') return rect(widths.container)
    return original.call(this)
  }
  return () => {
    HTMLElement.prototype.getBoundingClientRect = original
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: originalResizeObserver,
    })
  }
}

function commands(): ReadingActionCommands {
  return { select: vi.fn(), highlight: vi.fn(), eraseHighlight: vi.fn() }
}

function renderToolbar(
  overrides: Partial<{
    panel: ReadingPanel
    activeTool: ReadingActionId
    preferences: ToolbarPreferences
    capabilities: ReadonlySet<ReadingActionId>
    target: 'text' | 'block' | 'figure' | 'table' | 'image' | null
  }> = {},
) {
  const onToolChange = vi.fn()
  const onHighlightChoiceChange = vi.fn()
  const renderWith = (next: typeof overrides) => (
    <PanelToolbar
      ariaLabel="Note tools"
      panel={next.panel ?? 'note'}
      activeTool={next.activeTool ?? 'select'}
      onToolChange={onToolChange}
      highlightChoice="yellow"
      onHighlightChoiceChange={onHighlightChoiceChange}
      commands={commands()}
      capabilities={
        next.capabilities ??
        new Set<ReadingActionId>(['select', 'highlight', 'erase-highlight', 'save-knowledge', 'ask-vibe'])
      }
      preferences={next.preferences ?? DEFAULT_TOOLBAR_PREFERENCES}
      target={next.target ?? null}
    />
  )
  const utils = render(renderWith(overrides))
  return {
    ...utils,
    onToolChange,
    onHighlightChoiceChange,
    rerenderWith: (next: typeof overrides) => utils.rerender(renderWith(next)),
  }
}

describe('PanelToolbar', () => {
  let restoreWidths: (() => void) | null = null
  beforeEach(() => {
    restoreWidths = installWidths({ container: 800, full: 420, icons: 220, collapsed: 150, palette: 190 })
  })
  afterEach(() => {
    restoreWidths?.()
    restoreWidths = null
  })

  it('shows flat tool buttons with short names, shortcuts and roving keyboard focus', async () => {
    const user = userEvent.setup()
    const { onToolChange } = renderToolbar()
    const toolbar = screen.getByRole('toolbar', { name: 'Note tools' })
    expect(within(toolbar).queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()
    const highlight = within(toolbar).getByRole('button', { name: 'Highlight' })
    const knowledge = within(toolbar).getByRole('button', { name: 'Knowledge' })
    expect(highlight).toHaveAttribute('aria-pressed', 'false')
    expect(highlight).toHaveClass('rounded-md')
    expect(toolbar).not.toHaveClass('bg-foreground/[0.06]')
    expect(highlight).toHaveAttribute('data-tooltip-shortcut', 'H')
    expect(knowledge).toHaveTextContent('Knowledge')
    expect(
      within(toolbar)
        .getAllByRole('button')
        .filter((button) => button.getAttribute('tabindex') === '0'),
    ).toHaveLength(1)

    highlight.focus()
    await user.keyboard('{ArrowRight}')
    expect(knowledge).toHaveFocus()
    await user.keyboard('{End}')
    expect(within(toolbar).getByRole('button', { name: 'Vibe Study' })).toHaveFocus()
    await user.keyboard('{Home}')
    expect(highlight).toHaveFocus()

    await user.click(highlight)
    expect(onToolChange).toHaveBeenCalledWith('highlight')
  })

  it('treats clicking the active tool again as a return to the plain selection state', async () => {
    const user = userEvent.setup()
    const { onToolChange } = renderToolbar({ activeTool: 'highlight' })
    const highlight = screen.getByRole('button', { name: 'Highlight' })
    expect(highlight).toHaveAttribute('aria-pressed', 'true')
    await user.click(highlight)
    expect(onToolChange).toHaveBeenCalledWith('select')
  })

  it('hides Select from the toolbar and overflow menu when saved preferences name it', async () => {
    restoreWidths?.()
    restoreWidths = installWidths({ container: 140, full: 420, icons: 220, collapsed: 130, palette: 0 })
    const preferences = { ...DEFAULT_TOOLBAR_PREFERENCES, top: ['select', 'highlight'] as const }
    renderToolbar({ capabilities: new Set<ReadingActionId>(['select', 'highlight']), preferences })
    const toolbar = screen.getByRole('toolbar', { name: 'Note tools' })
    expect(within(toolbar).queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()
    expect(within(toolbar).queryByRole('button', { name: 'More tools' })).not.toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Highlight' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()
  })

  it('shows the five-color palette and eraser only while highlight is active', async () => {
    const user = userEvent.setup()
    const { rerender, onHighlightChoiceChange } = renderToolbar({ activeTool: 'select' })
    expect(screen.queryByRole('group', { name: 'Highlight colors' })).not.toBeInTheDocument()

    rerender(
      <PanelToolbar
        ariaLabel="Note tools"
        panel="note"
        activeTool="highlight"
        onToolChange={vi.fn()}
        highlightChoice="yellow"
        onHighlightChoiceChange={onHighlightChoiceChange}
        commands={commands()}
        capabilities={new Set<ReadingActionId>(['select', 'highlight', 'erase-highlight'])}
        preferences={DEFAULT_TOOLBAR_PREFERENCES}
      />,
    )
    const palette = screen.getByRole('group', { name: 'Highlight colors' })
    expect(palette.className).toContain('bg-transparent')
    expect(palette.className).not.toContain('bg-foreground')
    const yellow = within(palette).getByRole('button', { name: 'Yellow highlight' })
    expect(yellow).toHaveAttribute('aria-pressed', 'true')
    await user.click(within(palette).getByRole('button', { name: 'Green highlight' }))
    expect(onHighlightChoiceChange).toHaveBeenCalledWith('green')
    await user.click(within(palette).getByRole('button', { name: 'Eraser' }))
    expect(onHighlightChoiceChange).toHaveBeenCalledWith('eraser')
    expect(within(palette).getByRole('button', { name: 'Eraser' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('keeps full labels when the measured width fits at 1024px', () => {
    renderToolbar()
    expect(screen.queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Highlight' })).toHaveTextContent('Highlight')
    expect(screen.queryByRole('button', { name: 'More tools' })).not.toBeInTheDocument()
  })

  it('switches to icon-only buttons with tooltips before folding secondary tools into More', async () => {
    restoreWidths?.()
    restoreWidths = installWidths({ container: 260 + 10, full: 420, icons: 220, collapsed: 150, palette: 0 })
    renderToolbar()
    const toolbar = screen.getByRole('toolbar', { name: 'Note tools' })
    const highlight = within(toolbar).getByRole('button', { name: 'Highlight' })
    expect(highlight).not.toHaveTextContent('Highlight')
    expect(highlight).toHaveAttribute('aria-label', 'Highlight')
    expect(highlight).toHaveAttribute('data-tooltip', '')
    expect(screen.queryByRole('button', { name: 'More tools' })).not.toBeInTheDocument()
  })

  it('folds secondary tools into an accessible More menu when icons still overflow', async () => {
    restoreWidths?.()
    restoreWidths = installWidths({ container: 140, full: 420, icons: 220, collapsed: 130, palette: 0 })
    const user = userEvent.setup()
    const { onToolChange } = renderToolbar()
    const toolbar = screen.getByRole('toolbar', { name: 'Note tools' })
    expect(within(toolbar).queryByRole('button', { name: 'Knowledge' })).not.toBeInTheDocument()
    const more = within(toolbar).getByRole('button', { name: 'More tools' })
    expect(more).toHaveAttribute('aria-expanded', 'false')
    expect(
      within(toolbar)
        .getAllByRole('button')
        .filter((button) => button.getAttribute('tabindex') === '0'),
    ).toHaveLength(1)

    await user.click(more)
    const menu = screen.getByRole('menu', { name: 'More tools' })
    const items = within(menu).getAllByRole('menuitemradio')
    expect(items[0]).toHaveFocus()
    expect(items[0]).toHaveTextContent('Knowledge')
    expect(items[0]).toHaveAttribute('aria-checked', 'false')
    await user.keyboard('{ArrowDown}')
    expect(items[1]).toHaveFocus()
    await user.keyboard('{End}')
    expect(items[items.length - 1]).toHaveFocus()
    await user.keyboard('{Home}')
    expect(items[0]).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu', { name: 'More tools' })).not.toBeInTheDocument()
    expect(more).toHaveFocus()

    await user.click(more)
    await user.click(
      within(screen.getByRole('menu', { name: 'More tools' })).getByRole('menuitemradio', { name: /Knowledge/ }),
    )
    expect(onToolChange).toHaveBeenCalledWith('save-knowledge')
  })

  it('collapses into the More menu when even icon-only actions do not fit', () => {
    restoreWidths?.()
    restoreWidths = installWidths({ container: 90, full: 420, icons: 220, collapsed: 150, palette: 0 })
    renderToolbar()
    const toolbar = screen.getByRole('toolbar', { name: 'Note tools' })
    expect(within(toolbar).queryByRole('button', { name: 'Knowledge' })).not.toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'More tools' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Highlight' })).not.toHaveTextContent('Highlight')
  })

  it('manages palette focus with one roving tab stop and arrow keys', async () => {
    const user = userEvent.setup()
    renderToolbar({ activeTool: 'highlight' })
    const palette = screen.getByRole('group', { name: 'Highlight colors' })
    expect(palette.className).toContain('bg-transparent')
    expect(palette.className).not.toContain('bg-foreground')
    const yellow = within(palette).getByRole('button', { name: 'Yellow highlight' })
    expect(
      within(palette)
        .getAllByRole('button')
        .filter((button) => button.getAttribute('tabindex') === '0'),
    ).toHaveLength(1)
    yellow.focus()
    await user.keyboard('{ArrowRight}')
    expect(within(palette).getByRole('button', { name: 'Green highlight' })).toHaveFocus()
    await user.keyboard('{End}')
    expect(within(palette).getByRole('button', { name: 'Eraser' })).toHaveFocus()
  })

  it('hides the highlight palette and eraser according to hidden and top preferences', () => {
    const capabilities = new Set<ReadingActionId>(['select', 'highlight', 'erase-highlight'])
    const { rerenderWith } = renderToolbar({ activeTool: 'highlight', capabilities })
    expect(screen.getByRole('group', { name: 'Highlight colors' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Eraser' })).toBeInTheDocument()

    rerenderWith({
      activeTool: 'highlight',
      capabilities,
      preferences: { ...DEFAULT_TOOLBAR_PREFERENCES, hidden: ['erase-highlight'] },
    })
    expect(screen.getByRole('group', { name: 'Highlight colors' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Eraser' })).not.toBeInTheDocument()

    rerenderWith({ activeTool: 'highlight', capabilities, preferences: { ...DEFAULT_TOOLBAR_PREFERENCES, top: [] } })
    expect(screen.queryByRole('group', { name: 'Highlight colors' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Eraser' })).not.toBeInTheDocument()

    rerenderWith({
      activeTool: 'highlight',
      capabilities,
      preferences: { ...DEFAULT_TOOLBAR_PREFERENCES, hidden: ['highlight'] },
    })
    expect(screen.queryByRole('group', { name: 'Highlight colors' })).not.toBeInTheDocument()
  })

  it('keeps the active secondary tool visible when other secondary tools move into More', async () => {
    restoreWidths?.()
    restoreWidths = installWidths({ container: 150, full: 420, icons: 220, collapsed: 150, palette: 0 })
    renderToolbar({ activeTool: 'save-knowledge' })
    const toolbar = screen.getByRole('toolbar', { name: 'Note tools' })
    expect(within(toolbar).getByRole('button', { name: 'Knowledge' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'More tools' })).toBeInTheDocument()
  })

  it('executes command actions without making them sticky tools', async () => {
    const onSelect = vi.fn()
    render(
      <PanelToolbar
        ariaLabel="Paper tools"
        panel="paper"
        activeTool="select"
        onToolChange={vi.fn()}
        highlightChoice="yellow"
        onHighlightChoiceChange={vi.fn()}
        commands={{ select: onSelect }}
        capabilities={new Set<ReadingActionId>(['select', 'highlight', 'translate-selection'])}
        preferences={DEFAULT_TOOLBAR_PREFERENCES}
      />,
    )
    const toolbar = screen.getByRole('toolbar', { name: 'Paper tools' })
    expect(within(toolbar).queryByRole('button', { name: 'Translate' })).not.toBeInTheDocument()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('omits shortcut declarations when shortcuts are disabled for the surface', () => {
    const first = renderToolbar()
    expect(screen.getByRole('button', { name: 'Highlight' })).toHaveAttribute('data-tooltip-shortcut', 'H')
    first.unmount()
    render(
      <PanelToolbar
        ariaLabel="Note tools"
        panel="note"
        activeTool="select"
        onToolChange={vi.fn()}
        highlightChoice="yellow"
        onHighlightChoiceChange={vi.fn()}
        commands={commands()}
        capabilities={new Set<ReadingActionId>(['select', 'highlight'])}
        preferences={DEFAULT_TOOLBAR_PREFERENCES}
        shortcutsEnabled={false}
      />,
    )
    const button = screen.getByRole('button', { name: 'Highlight' })
    expect(button).not.toHaveAttribute('data-tooltip-shortcut')
    expect(button).not.toHaveAttribute('aria-keyshortcuts')
  })

  it('keeps fixed title-row actions out of the shared tool group', () => {
    const capabilities = new Set<ReadingActionId>(['select', 'highlight', 'translate-selection'])
    const note = renderToolbar({ capabilities })
    expect(within(screen.getByRole('toolbar')).queryByRole('button', { name: 'Translate' })).not.toBeInTheDocument()
    note.unmount()

    const paper = renderToolbar({ panel: 'paper', capabilities })
    const toolbar = screen.getByRole('toolbar')
    expect(within(toolbar).queryByRole('button', { name: 'Translate' })).not.toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Highlight' })).toBeInTheDocument()
    paper.unmount()
  })

  it('hides actions absent from capabilities or preferences', () => {
    renderToolbar({
      capabilities: new Set<ReadingActionId>(['select', 'highlight']),
      preferences: { ...DEFAULT_TOOLBAR_PREFERENCES, top: ['select', 'highlight'], hidden: ['highlight'] },
    })
    const toolbar = screen.getByRole('toolbar', { name: 'Note tools' })
    expect(within(toolbar).queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()
    expect(within(toolbar).queryByRole('button', { name: 'Highlight' })).not.toBeInTheDocument()
  })
})
