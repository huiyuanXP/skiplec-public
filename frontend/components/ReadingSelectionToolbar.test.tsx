import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReadingSelectionToolbar } from './ReadingSelectionToolbar'
import { WorkspaceExitProvider, useRegisterWorkspaceExit } from '../contexts/WorkspaceExitContext'
import type { ReadingSelectionState } from '../hooks/useReadingSelection'
import type { ReadingActionCommands, ReadingActionId } from '../lib/actions/types'
import { DEFAULT_TOOLBAR_PREFERENCES, type ToolbarPreferences } from '../lib/toolbarPreferences'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const selection: ReadingSelectionState = {
  text: 'selected words',
  rect: { x: 100, y: 100, top: 100, left: 100, right: 220, bottom: 120, width: 120, height: 20 },
  range: document.createRange(),
  surface: document.body,
  ownerDocument: document,
  focusTarget: null,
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

function installWidths(widths: { full: number; icons: number; collapsed: number }): () => void {
  const original = HTMLElement.prototype.getBoundingClientRect
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    const measure = this.dataset.measure
    if (measure === 'full') return rect(widths.full)
    if (measure === 'icons') return rect(widths.icons)
    if (measure === 'collapsed') return rect(widths.collapsed)
    return original.call(this)
  }
  return () => {
    HTMLElement.prototype.getBoundingClientRect = original
  }
}

function mockViewportSizes(
  sizeOf: (element: HTMLElement) => { width: number; height: number } | null,
  viewport: { width: number; height: number },
): () => void {
  const previousWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
  const previousHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
  const previousClientWidth = Object.getOwnPropertyDescriptor(document.documentElement, 'clientWidth')
  const previousClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'clientHeight')
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return sizeOf(this)?.width ?? 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return sizeOf(this)?.height ?? 0
    },
  })
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: viewport.width })
  Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: viewport.height })
  return () => {
    if (previousWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', previousWidth)
    else Reflect.deleteProperty(HTMLElement.prototype, 'offsetWidth')
    if (previousHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', previousHeight)
    else Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight')
    if (previousClientWidth) Object.defineProperty(document.documentElement, 'clientWidth', previousClientWidth)
    else Reflect.deleteProperty(document.documentElement, 'clientWidth')
    if (previousClientHeight) Object.defineProperty(document.documentElement, 'clientHeight', previousClientHeight)
    else Reflect.deleteProperty(document.documentElement, 'clientHeight')
  }
}

function allCommands(): ReadingActionCommands {
  return {
    highlight: vi.fn(),
    eraseHighlight: vi.fn(),
    translateSelection: vi.fn(),
    annotate: vi.fn(),
    addToChat: vi.fn(),
    askVibe: vi.fn(),
    saveKnowledge: vi.fn(),
    format: vi.fn(),
    copy: vi.fn(),
  }
}

function renderToolbar(
  overrides: Partial<{
    capabilities: ReadonlySet<ReadingActionId>
    commands: ReadingActionCommands
    preferences: ToolbarPreferences
    onDismiss: () => void
    picked: ReadingSelectionState | null
    panel: 'note' | 'paper'
  }> = {},
) {
  const commands = overrides.commands ?? allCommands()
  const onDismiss = overrides.onDismiss ?? vi.fn()
  const renderWith = (next: typeof overrides) => (
    <MemoryRouter initialEntries={['/html-notes']}>
      <ReadingSelectionToolbar
        selection={next.picked === undefined ? selection : next.picked}
        panel={next.panel ?? 'note'}
        capabilities={
          next.capabilities ??
          new Set<ReadingActionId>([
            'highlight',
            'erase-highlight',
            'translate-selection',
            'annotate',
            'add-to-chat',
            'ask-vibe',
            'save-knowledge',
            'format',
            'copy',
          ])
        }
        commands={commands}
        preferences={next.preferences ?? DEFAULT_TOOLBAR_PREFERENCES}
        highlightColor="yellow"
        onDismiss={onDismiss}
      />
    </MemoryRouter>
  )
  const utils = render(renderWith(overrides))
  return { ...utils, commands, onDismiss, rerenderWith: (next: typeof overrides) => utils.rerender(renderWith(next)) }
}

describe('ReadingSelectionToolbar', () => {
  let restoreWidths: (() => void) | null = null
  const originalInnerWidth = window.innerWidth

  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    restoreWidths = installWidths({ full: 500, icons: 300, collapsed: 220 })
  })
  afterEach(() => {
    restoreWidths?.()
    restoreWidths = null
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: originalInnerWidth })
  })

  it('renders nothing without a selection', () => {
    renderToolbar({ picked: null })
    expect(screen.queryByTestId('reading-selection-toolbar')).not.toBeInTheDocument()
  })

  it('renders palette, action names, shortcuts and executes commands', async () => {
    const user = userEvent.setup()
    const { commands } = renderToolbar()
    const toolbar = screen.getByRole('toolbar', { name: 'Selection toolbar' })
    const palette = within(toolbar).getByRole('group', { name: 'Highlight colors' })
    expect(within(palette).getByRole('button', { name: 'Yellow highlight' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(toolbar).getByRole('button', { name: 'Ask Vibe' })).toHaveAttribute('data-tooltip-shortcut', 'S')
    expect(within(toolbar).getByRole('button', { name: 'Add to Chat' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Save as knowledge point' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Format' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Copy' })).toBeInTheDocument()

    await user.click(within(palette).getByRole('button', { name: 'Highlight' }))
    expect(commands.highlight).toHaveBeenLastCalledWith('yellow')
    await user.click(within(palette).getByRole('button', { name: 'Green highlight' }))
    expect(commands.highlight).toHaveBeenLastCalledWith('green')
    await user.click(within(palette).getByRole('button', { name: 'Eraser' }))
    expect(commands.eraseHighlight).toHaveBeenCalled()
    await user.click(within(toolbar).getByRole('button', { name: 'Ask Vibe' }))
    expect(commands.askVibe).toHaveBeenCalled()
    await user.click(within(toolbar).getByRole('button', { name: 'Add to Chat' }))
    expect(commands.addToChat).toHaveBeenCalled()
    await user.click(within(toolbar).getByRole('button', { name: 'Save as knowledge point' }))
    expect(commands.saveKnowledge).toHaveBeenCalled()
    await user.click(within(toolbar).getByRole('button', { name: 'Format' }))
    expect(commands.format).toHaveBeenCalled()
    await user.click(within(toolbar).getByRole('button', { name: 'Copy' }))
    expect(commands.copy).toHaveBeenCalled()
  })

  it('omits shortcut declarations when shortcuts are disabled for the surface', () => {
    const { unmount } = renderToolbar()
    expect(screen.getByRole('button', { name: 'Ask Vibe' })).toHaveAttribute('data-tooltip-shortcut', 'S')
    unmount()
    render(
      <ReadingSelectionToolbar
        selection={selection}
        panel="note"
        capabilities={
          new Set<ReadingActionId>([
            'highlight',
            'erase-highlight',
            'ask-vibe',
            'add-to-chat',
            'save-knowledge',
            'format',
            'copy',
          ])
        }
        commands={allCommands()}
        preferences={DEFAULT_TOOLBAR_PREFERENCES}
        onDismiss={vi.fn()}
        shortcutsEnabled={false}
      />,
    )
    const button = within(screen.getByRole('toolbar', { name: 'Selection toolbar' })).getByRole('button', {
      name: 'Ask Vibe',
    })
    expect(button).not.toHaveAttribute('data-tooltip-shortcut')
    expect(button).not.toHaveAttribute('aria-keyshortcuts')
  })

  it('filters by panel placement, capabilities, preferences and hidden actions', () => {
    renderToolbar({
      panel: 'paper',
      capabilities: new Set<ReadingActionId>(['highlight', 'translate-selection', 'annotate', 'add-to-chat']),
      preferences: { ...DEFAULT_TOOLBAR_PREFERENCES, hidden: ['annotate'] },
    })
    const toolbar = screen.getByRole('toolbar', { name: 'Selection toolbar' })
    expect(within(toolbar).getByRole('button', { name: 'Translate passage' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Add to Chat' })).toBeInTheDocument()
    expect(within(toolbar).queryByRole('button', { name: 'Annotate' })).not.toBeInTheDocument()
    expect(within(toolbar).queryByRole('button', { name: 'Ask Vibe' })).not.toBeInTheDocument()
    expect(within(toolbar).queryByRole('button', { name: 'Save as knowledge point' })).not.toBeInTheDocument()
  })

  it('offers passage translation only in the paper panel and hides it by preference', async () => {
    const user = userEvent.setup()
    const note = renderToolbar({ panel: 'note' })
    expect(screen.queryByRole('button', { name: 'Translate passage' })).not.toBeInTheDocument()
    note.unmount()

    const { commands, rerenderWith } = renderToolbar({ panel: 'paper' })
    await user.click(screen.getByRole('button', { name: 'Translate passage' }))
    expect(commands.translateSelection).toHaveBeenCalledTimes(1)

    rerenderWith({ panel: 'paper', preferences: { ...DEFAULT_TOOLBAR_PREFERENCES, hidden: ['translate-selection'] } })
    expect(screen.queryByRole('button', { name: 'Translate passage' })).not.toBeInTheDocument()
  })

  it('follows hidden, pin and order preferences for the palette, eraser and actions', () => {
    const capabilities = new Set<ReadingActionId>([
      'highlight',
      'erase-highlight',
      'ask-vibe',
      'add-to-chat',
      'save-knowledge',
      'format',
      'copy',
    ])
    const { rerenderWith } = renderToolbar({ capabilities })
    expect(screen.getByRole('group', { name: 'Highlight colors' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Eraser' })).toBeInTheDocument()

    rerenderWith({ capabilities, preferences: { ...DEFAULT_TOOLBAR_PREFERENCES, hidden: ['erase-highlight'] } })
    expect(screen.getByRole('group', { name: 'Highlight colors' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Eraser' })).not.toBeInTheDocument()

    rerenderWith({
      capabilities,
      preferences: { ...DEFAULT_TOOLBAR_PREFERENCES, floating: ['ask-vibe', 'highlight', 'add-to-chat'] },
    })
    const reorderedPalette = screen.getByRole('group', { name: 'Highlight colors' })
    const askVibe = screen.getByRole('button', { name: 'Ask Vibe' })
    expect(askVibe.compareDocumentPosition(reorderedPalette) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Copy' })).not.toBeInTheDocument()

    rerenderWith({
      capabilities,
      preferences: { ...DEFAULT_TOOLBAR_PREFERENCES, floating: ['ask-vibe', 'add-to-chat'] },
    })
    expect(screen.queryByRole('group', { name: 'Highlight colors' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Eraser' })).not.toBeInTheDocument()

    rerenderWith({ capabilities, preferences: { ...DEFAULT_TOOLBAR_PREFERENCES, hidden: ['highlight'] } })
    expect(screen.queryByRole('group', { name: 'Highlight colors' })).not.toBeInTheDocument()
  })

  it('dismisses on an outside pointer press and clears on Escape with focus returned', async () => {
    const onDismiss = vi.fn()
    const focusTarget = document.createElement('button')
    focusTarget.textContent = 'owner'
    document.body.appendChild(focusTarget)
    renderToolbar({
      onDismiss,
      picked: { ...selection, focusTarget },
    })
    fireEvent.pointerDown(document.body)
    expect(onDismiss).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(focusTarget).toHaveFocus()
    expect(onDismiss).toHaveBeenCalledTimes(2)
    focusTarget.remove()
  })

  it('opens from the keyboard and keeps one roving tab stop across palette and actions', async () => {
    const user = userEvent.setup()
    renderToolbar()
    const toolbar = screen.getByRole('toolbar', { name: 'Selection toolbar' })
    expect(
      within(toolbar).getAllByRole('button').filter((button) => button.getAttribute('tabindex') === '0'),
    ).toHaveLength(1)
    fireEvent.keyDown(document.body, { key: 'F10', shiftKey: true })
    const trigger = within(toolbar).getByRole('button', { name: 'Highlight' })
    expect(trigger).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(within(toolbar).getByRole('button', { name: 'Yellow highlight' })).toHaveFocus()
    await user.keyboard('{End}')
    expect(within(toolbar).getByRole('button', { name: 'More toolbar actions' })).toHaveFocus()
  })

  it('collapses secondary actions into the More menu when measured space is narrow', async () => {
    restoreWidths?.()
    restoreWidths = installWidths({ full: 500, icons: 300, collapsed: 220 })
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 240 })
    const user = userEvent.setup()
    const { commands } = renderToolbar()
    const toolbar = screen.getByRole('toolbar', { name: 'Selection toolbar' })
    expect(within(toolbar).queryByRole('button', { name: 'Copy' })).not.toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Ask Vibe' })).not.toHaveTextContent('Ask Vibe')
    const more = within(toolbar).getByRole('button', { name: 'More toolbar actions' })
    await user.click(more)
    const menu = screen.getByRole('menu', { name: 'More toolbar actions' })
    const menuItems = within(menu).getAllByRole('menuitem')
    expect(menuItems[0]).toHaveTextContent('Customize toolbar…')
    expect(menuItems[0]).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(menuItems[1]).toHaveFocus()
    await user.keyboard('{End}')
    expect(menuItems[menuItems.length - 1]).toHaveFocus()
    await user.keyboard('{Home}')
    expect(menuItems[0]).toHaveFocus()
    const copyItem = within(menu).getByRole('menuitem', { name: /Copy/ })
    await user.click(copyItem)
    expect(commands.copy).toHaveBeenCalled()
    expect(screen.queryByRole('menu', { name: 'More toolbar actions' })).not.toBeInTheDocument()
  })

  it('keeps the selection while the More menu opens and runs the action on it', async () => {
    restoreWidths?.()
    restoreWidths = installWidths({ full: 500, icons: 300, collapsed: 220 })
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 240 })
    const user = userEvent.setup()
    const onDismiss = vi.fn()
    const commands = allCommands()
    renderToolbar({ capabilities: new Set<ReadingActionId>(['highlight', 'copy']), commands, onDismiss })
    const toolbar = screen.getByRole('toolbar', { name: 'Selection toolbar' })
    await user.click(within(toolbar).getByRole('button', { name: 'More toolbar actions' }))
    const copyItem = screen.getByRole('menuitem', { name: /Copy/ })
    expect(fireEvent.mouseDown(copyItem)).toBe(false)
    await user.click(copyItem)
    expect(commands.copy).toHaveBeenCalledTimes(1)
    expect(onDismiss).not.toHaveBeenCalled()
    expect(screen.getByRole('toolbar', { name: 'Selection toolbar' })).toBeInTheDocument()
    expect(screen.queryByRole('menu', { name: 'More toolbar actions' })).not.toBeInTheDocument()
  })

  it('closes only the More menu on Escape and keeps the selection until the next Escape', async () => {
    restoreWidths?.()
    restoreWidths = installWidths({ full: 500, icons: 300, collapsed: 220 })
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 240 })
    const user = userEvent.setup()
    const onDismiss = vi.fn()
    renderToolbar({ capabilities: new Set<ReadingActionId>(['highlight', 'copy']), onDismiss })
    const toolbar = screen.getByRole('toolbar', { name: 'Selection toolbar' })
    const more = within(toolbar).getByRole('button', { name: 'More toolbar actions' })
    await user.click(more)
    expect(screen.getByRole('menu', { name: 'More toolbar actions' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu', { name: 'More toolbar actions' })).not.toBeInTheDocument()
    expect(screen.getByRole('toolbar', { name: 'Selection toolbar' })).toBeInTheDocument()
    expect(onDismiss).not.toHaveBeenCalled()
    expect(more).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(onDismiss).toHaveBeenCalledWith('escape')
  })

  it('uses icon-only action buttons before folding actions in a narrower bar', () => {
    restoreWidths?.()
    restoreWidths = installWidths({ full: 500, icons: 300, collapsed: 220 })
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 360 })
    renderToolbar()
    const toolbar = screen.getByRole('toolbar', { name: 'Selection toolbar' })
    const askVibe = within(toolbar).getByRole('button', { name: 'Ask Vibe' })
    expect(askVibe).not.toHaveTextContent('Ask Vibe')
    expect(askVibe).toHaveAttribute('data-tooltip', '')
    expect(within(toolbar).getByRole('button', { name: 'More toolbar actions' })).toBeInTheDocument()
  })

  it('keeps the More menu inside a narrow viewport', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    const previousRect = HTMLElement.prototype.getBoundingClientRect
    const restoreSizes = mockViewportSizes(
      (element) => {
        if (element.getAttribute('role') === 'menu') return { width: 216, height: 120 }
        if (element.getAttribute('aria-label') === 'More toolbar actions') return { width: 32, height: 32 }
        return null
      },
      { width: 390, height: 900 },
    )
    HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
      if (this.getAttribute('role') === 'menu') return new DOMRect(0, 0, 216, 120)
      if (this.getAttribute('aria-label') === 'More toolbar actions') return new DOMRect(20, 100, 32, 32)
      return previousRect.call(this)
    }
    try {
      const user = userEvent.setup()
      renderToolbar({ capabilities: new Set<ReadingActionId>() })
      await user.click(screen.getByRole('button', { name: 'More toolbar actions' }))
      const menu = screen.getByRole('menu', { name: 'More toolbar actions' })
      await waitFor(() => {
        const left = Number.parseFloat(menu.style.left)
        expect(left).toBeGreaterThanOrEqual(8)
        expect(left + 216).toBeLessThanOrEqual(390 - 8)
      })
    } finally {
      HTMLElement.prototype.getBoundingClientRect = previousRect
      restoreSizes()
    }
  })

  it('repositions the floating toolbar when preferences restore a wider bar across tabs', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    const previousRect = HTMLElement.prototype.getBoundingClientRect
    let toolbarWidth = 40
    const restoreSizes = mockViewportSizes(
      (element) =>
        element.dataset.testid === 'reading-selection-toolbar' ? { width: toolbarWidth, height: 40 } : null,
      { width: 390, height: 900 },
    )
    const originalObserver = globalThis.ResizeObserver
    const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = []
    class MockResizeObserver implements ResizeObserver {
      private readonly callback: ResizeObserverCallback
      private readonly targets = new Set<Element>()

      constructor(callback: ResizeObserverCallback) {
        this.callback = callback
        observers.push({ callback, targets: this.targets })
      }

      observe(target: Element): void {
        this.targets.add(target)
      }

      unobserve(target: Element): void {
        this.targets.delete(target)
      }

      disconnect(): void {
        this.targets.clear()
      }
    }
    Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, writable: true, value: MockResizeObserver })
    HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
      if (this.dataset.testid === 'reading-selection-toolbar') return new DOMRect(0, 0, toolbarWidth, 40)
      return previousRect.call(this)
    }
    try {
      const narrowSelection: ReadingSelectionState = {
        ...selection,
        rect: { ...selection.rect, left: 300, x: 300, right: 320, width: 20 },
      }
      const closedFloating: ToolbarPreferences = {
        ...DEFAULT_TOOLBAR_PREFERENCES,
        floating: [],
      }
      const { rerenderWith } = renderToolbar({
        picked: narrowSelection,
        preferences: closedFloating,
        capabilities: new Set<ReadingActionId>(),
      })
      const toolbar = screen.getByTestId('reading-selection-toolbar')
      await waitFor(() => expect(toolbar.style.left).toBe('290px'))

      toolbarWidth = 280
      rerenderWith({
        picked: narrowSelection,
        preferences: DEFAULT_TOOLBAR_PREFERENCES,
        capabilities: new Set<ReadingActionId>(['highlight', 'ask-vibe', 'add-to-chat', 'format', 'copy']),
      })
      const panel = screen.getByTestId('reading-selection-toolbar')
      act(() => {
        for (const observer of observers) {
          if (!observer.targets.has(panel)) continue
          observer.callback(
            [{ target: panel, contentRect: new DOMRect(0, 0, toolbarWidth, 40) } as ResizeObserverEntry],
            {} as ResizeObserver,
          )
        }
      })
      await waitFor(() => expect(panel.style.left).toBe('98px'))
    } finally {
      HTMLElement.prototype.getBoundingClientRect = previousRect
      restoreSizes()
      Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: originalObserver,
      })
    }
  })

  it('keeps the More menu available with toolbar customization when no actions are enabled', async () => {
    const user = userEvent.setup()
    renderToolbar({ capabilities: new Set<ReadingActionId>() })
    const toolbar = screen.getByRole('toolbar', { name: 'Selection toolbar' })
    const more = within(toolbar).getByRole('button', { name: 'More toolbar actions' })
    await user.click(more)
    const menu = screen.getByRole('menu', { name: 'More toolbar actions' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Customize toolbar…'])
  })

  it('opens the reading and toolbar settings section from the More menu', async () => {
    function LocationProbe(): JSX.Element {
      const location = useLocation()
      return <div data-testid="location">{location.pathname + location.search + location.hash}</div>
    }
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/html-notes']}>
        <ReadingSelectionToolbar
          selection={selection}
          panel="note"
          capabilities={
            new Set<ReadingActionId>(['highlight', 'ask-vibe', 'add-to-chat', 'save-knowledge', 'format', 'copy'])
          }
          commands={allCommands()}
          preferences={DEFAULT_TOOLBAR_PREFERENCES}
          onDismiss={vi.fn()}
        />
        <Routes>
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>,
    )
    const toolbar = screen.getByRole('toolbar', { name: 'Selection toolbar' })
    await user.click(within(toolbar).getByRole('button', { name: 'More toolbar actions' }))
    const customize = screen.getByRole('menuitem', { name: 'Customize toolbar…' })
    expect(customize).toHaveFocus()
    await user.click(customize)
    expect(screen.getByTestId('location')).toHaveTextContent('/setting?section=reading#toolbars')
  })

  it('waits for the page save guard before leaving for the settings section', async () => {
    function LocationProbe(): JSX.Element {
      const location = useLocation()
      return <div data-testid="location">{location.pathname + location.search + location.hash}</div>
    }
    let pending: (() => void) | null = null
    const guard = vi.fn((action: () => void) => {
      pending = action
    })
    function RegisterExit() {
      useRegisterWorkspaceExit(guard)
      return null
    }
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/html-notes']}>
        <WorkspaceExitProvider>
          <RegisterExit />
          <ReadingSelectionToolbar
            selection={selection}
            panel="note"
            capabilities={
              new Set<ReadingActionId>(['highlight', 'ask-vibe', 'add-to-chat', 'save-knowledge', 'format', 'copy'])
            }
            commands={allCommands()}
            preferences={DEFAULT_TOOLBAR_PREFERENCES}
            onDismiss={vi.fn()}
          />
          <Routes>
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </WorkspaceExitProvider>
      </MemoryRouter>,
    )
    const toolbar = screen.getByRole('toolbar', { name: 'Selection toolbar' })
    await user.click(within(toolbar).getByRole('button', { name: 'More toolbar actions' }))
    await user.click(screen.getByRole('menuitem', { name: 'Customize toolbar…' }))
    expect(guard).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('location')).toHaveTextContent('/html-notes')
    act(() => {
      pending?.()
    })
    expect(screen.getByTestId('location')).toHaveTextContent('/setting?section=reading#toolbars')
  })
})
