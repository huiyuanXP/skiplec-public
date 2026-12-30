import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useState } from 'react'
import '../../test/pointerEvent'
import { dragClickGuardLifted } from '../../test/dragClickGuard'
import { FileText, MessageCircle, Network, NotebookText, Sparkles, Video } from 'lucide-react'
import { Workbench } from './Workbench'
import type { PanelDefinition } from './panelTypes'
import { PanelHeader } from './PanelHeader'
import { useWorkbenchLayout } from './useWorkbenchLayout'
import { NotificationContainer, NotificationProvider } from '../NotificationSystem'
import {
  defaultLayout as rawDefaultLayout,
  NOTES_LAYOUT_STORAGE_KEY,
  layoutReducer as rawLayoutReducer,
  parseStoredLayout as rawParseStoredLayout,
  serializeLayout,
  type LayoutAction,
} from './workbenchLayout'
import { TEST_PANEL_METAS } from '../../test/workbenchFixture'

const defaultLayout = (placeholders?: readonly string[]) => rawDefaultLayout(TEST_PANEL_METAS, placeholders)
const parseStoredLayout = (raw: string | null) => rawParseStoredLayout(raw, TEST_PANEL_METAS)

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, name) => params[name] ?? '') : key,
  }),
}))

function Counter({ name }: { name: string }) {
  const [count, setCount] = useState(0)
  return (
    <button onClick={() => setCount(count + 1)} data-testid={`counter-${name}`}>
      {name} {count}
    </button>
  )
}

const definitions = (overrides: Partial<Record<string, Partial<PanelDefinition>>> = {}): PanelDefinition[] => [
  { id: 'notes', label: 'Notes', icon: NotebookText, render: () => <div>notes content</div>, ...overrides.notes },
  { id: 'pdf', label: 'PDF', icon: FileText, render: () => <div>pdf content</div>, ...overrides.pdf },
  { id: 'video', label: 'Video', icon: Video, render: () => <div>video content</div>, ...overrides.video },
  { id: 'map', label: 'MindMap', icon: Network, render: () => <div>map content</div>, ...overrides.map },
  { id: 'vibe', label: 'Vibe Study', icon: Sparkles, render: () => <div>vibe content</div>, ...overrides.vibe },
  {
    id: 'chat',
    label: 'Chat',
    icon: MessageCircle,
    render: () => <Counter name="chat" />,
    keepAlive: true,
    ...overrides.chat,
  },
]

const seen: LayoutAction[] = []

const splitRatios = (): number[] => seen.flatMap((action) => (action.type === 'setSplitRatio' ? [action.ratio] : []))

function Harness({
  panels = definitions(),
  storageKey = NOTES_LAYOUT_STORAGE_KEY,
  hidden = [],
  inlineTop = false,
}: {
  storageKey?: string
  panels?: PanelDefinition[]
  hidden?: readonly string[]
  inlineTop?: boolean
}) {
  const { layout, dispatch } = useWorkbenchLayout(storageKey, TEST_PANEL_METAS, hidden)
  return (
    <NotificationProvider>
      <Workbench
        layout={layout}
        panels={panels}
        panelMeta={TEST_PANEL_METAS}
        onAction={(action) => {
          seen.push(action)
          dispatch(action)
        }}
      >
        {inlineTop ? (rail) => <div data-testid="title-row">{rail}</div> : <div>note body</div>}
      </Workbench>
      <NotificationContainer />
    </NotificationProvider>
  )
}

const rail = (name: string) => screen.getByRole('toolbar', { name })
const icon = (name: string) => screen.getByRole('button', { name })

describe('Workbench', () => {
  beforeEach(() => {
    // Most scenarios start from a layout whose panels all have content (Vibe Study opens first).
    window.localStorage.setItem(NOTES_LAYOUT_STORAGE_KEY, serializeLayout(defaultLayout([])))
    seen.length = 0
  })
  afterEach(() => {
    vi.restoreAllMocks()
    window.innerWidth = 1024
  })

  it('shows notes on the left and vibe study on the right, with every icon on its rail', () => {
    render(<Harness />)
    expect(
      within(rail('Left panels'))
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Collapse left panel', 'Notes', 'PDF', 'Video'])
    expect(within(rail('Right panels')).getByRole('button', { name: 'Vibe Study' })).toBeInTheDocument()
    expect(within(rail('Right panels')).getByRole('button', { name: 'Chat' })).toBeInTheDocument()
    expect(screen.getByText('notes content')).toBeVisible()
    expect(screen.getByText('vibe content')).toBeVisible()
    expect(screen.queryByText('pdf content')).not.toBeInTheDocument()
    expect(screen.queryByTestId('counter-chat')).not.toBeInTheDocument()
    expect(screen.getByText('note body')).toBeInTheDocument()
  })

  it('keeps the center mounted across the mobile breakpoint and restores desktop panels', () => {
    const mounted = vi.fn()
    function Reader() {
      useEffect(() => {
        mounted()
      }, [])
      return <main>Reading</main>
    }
    const renderChat = vi.fn(() => <Counter name="chat" />)
    const panels = definitions({ chat: { render: renderChat } })
    const layout = rawLayoutReducer(defaultLayout([]), { type: 'activate', panel: 'chat' }, TEST_PANEL_METAS)
    const frame = (compact: boolean) => (
      <NotificationProvider>
        <Workbench compact={compact} layout={layout} panels={panels} panelMeta={TEST_PANEL_METAS} onAction={vi.fn()}>
          {(topRail) => (
            <>
              {topRail}
              <Reader />
            </>
          )}
        </Workbench>
      </NotificationProvider>
    )
    const { rerender } = render(frame(false))
    const center = screen.getByRole('main')
    expect(rail('Top panels')).toBeVisible()
    expect(screen.getByTestId('counter-chat')).toBeVisible()
    renderChat.mockClear()

    rerender(frame(true))
    expect(screen.getByRole('main')).toBe(center)
    expect(screen.queryAllByRole('toolbar')).toHaveLength(0)
    expect(screen.queryAllByRole('separator')).toHaveLength(0)
    expect(document.querySelector('[data-slot], [data-panel]')).toBeNull()
    expect(renderChat).not.toHaveBeenCalled()

    rerender(frame(false))
    expect(screen.getByRole('main')).toBe(center)
    expect(mounted).toHaveBeenCalledTimes(1)
    expect(rail('Top panels')).toBeVisible()
    expect(screen.getByText('notes content')).toBeVisible()
    expect(icon('Chat')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('counter-chat')).toBeVisible()
  })

  it('opens Vibe Study by default, with the Chat icon beside it', async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    render(<Harness />)
    expect(screen.getByText('vibe content')).toBeVisible()
    expect(screen.queryByTestId('counter-chat')).not.toBeInTheDocument()
    await user.click(icon('Chat'))
    expect(screen.getByTestId('counter-chat')).toBeVisible()
  })

  it('switches the right slot to Chat in one click and collapses it on the next', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(icon('Chat'))
    expect(screen.getByTestId('counter-chat')).toBeVisible()
    expect(screen.queryByText('vibe content')).not.toBeInTheDocument()
    expect(icon('Chat')).toHaveAttribute('aria-pressed', 'true')

    await user.click(icon('Chat'))
    expect(screen.getByTestId('counter-chat')).not.toBeVisible()
    expect(icon('Chat')).toHaveAttribute('aria-pressed', 'false')
  })

  it('shows two panels at once on Shift+click', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.keyboard('{Shift>}')
    await user.click(icon('Chat'))
    await user.keyboard('{/Shift}')
    expect(screen.getByText('vibe content')).toBeVisible()
    expect(screen.getByTestId('counter-chat')).toBeVisible()
  })

  it('keeps a keep-alive panel mounted, with its state, while another panel is shown', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(icon('Chat'))
    await user.click(screen.getByTestId('counter-chat'))
    expect(screen.getByTestId('counter-chat')).toHaveTextContent('chat 1')
    await user.click(icon('Vibe Study'))
    expect(screen.getByTestId('counter-chat')).not.toBeVisible()
    await user.click(icon('Chat'))
    expect(screen.getByTestId('counter-chat')).toHaveTextContent('chat 1')
  })

  it('collapses a side to icons only and reopens it from the rail without a floating entry', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    expect(screen.queryByTestId('floating-entry')).not.toBeInTheDocument()
    await user.click(icon('Collapse right panel'))
    expect(screen.queryByText('vibe content')).not.toBeInTheDocument()
    expect(within(rail('Right panels')).getByRole('button', { name: 'Chat' })).toBeInTheDocument()
    expect(screen.queryByTestId('floating-entry')).not.toBeInTheDocument()

    await user.click(icon('Expand right panel'))
    expect(screen.getByText('vibe content')).toBeVisible()
    expect(screen.queryByTestId('floating-entry')).not.toBeInTheDocument()
  })

  it('keeps an active conversation alive across left, top and right docking', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(icon('Chat'))
    await user.click(screen.getByTestId('counter-chat'))

    for (const code of ['KeyL', 'KeyT', 'KeyR']) {
      fireEvent.keyDown(icon('Chat'), { code, altKey: true, shiftKey: true })
      expect(screen.getByTestId('counter-chat')).toHaveTextContent('chat 1')
      expect(screen.getByTestId('counter-chat')).toBeVisible()
    }
  })

  it('restores nested scrollers after docking and when a reset panel becomes visible again', () => {
    const panels = definitions({
      chat: {
        render: () => (
          <div data-testid="outer">
            <div data-testid="inner" />
          </div>
        ),
      },
    })
    render(<Harness panels={panels} />)
    fireEvent.click(icon('Chat'))
    const outer = screen.getByTestId('outer')
    const inner = screen.getByTestId('inner')
    fireEvent.scroll(outer, { target: { scrollTop: 123, scrollLeft: 34 } })
    fireEvent.scroll(inner, { target: { scrollTop: 78, scrollLeft: 56 } })

    // Simulate the silent reset that reparenting causes in a browser.
    outer.scrollTop = outer.scrollLeft = inner.scrollTop = inner.scrollLeft = 0
    fireEvent.keyDown(icon('Chat'), { code: 'KeyL', altKey: true, shiftKey: true })
    expect([outer.scrollTop, outer.scrollLeft, inner.scrollTop, inner.scrollLeft]).toEqual([123, 34, 78, 56])

    fireEvent.scroll(inner, { target: { scrollTop: 90, scrollLeft: 0 } })
    inner.scrollTop = 0
    fireEvent.click(icon('Reset layout'))
    expect(outer).not.toBeVisible()
    expect(inner.scrollTop).toBe(0)
    fireEvent.click(icon('Chat'))
    expect(outer).toBeVisible()
    expect([outer.scrollTop, outer.scrollLeft, inner.scrollTop, inner.scrollLeft]).toEqual([123, 34, 90, 0])
  })

  it('moves an icon to another rail with the keyboard alternative to dragging', async () => {
    render(<Harness />)
    const chat = icon('Chat')
    chat.focus()
    fireEvent.keyDown(chat, { code: 'KeyL', altKey: true, shiftKey: true })
    expect(within(rail('Left panels')).getByRole('button', { name: 'Chat' })).toBeInTheDocument()
    expect(within(rail('Right panels')).queryByRole('button', { name: 'Chat' })).not.toBeInTheDocument()
    expect(screen.getByTestId('counter-chat')).toBeVisible()
    expect(icon('Chat')).toHaveFocus()
    expect(seen).toContainEqual({ type: 'move', panel: 'chat', to: 'left' })
  })

  it('docks an icon in the top strip and reorders icons with Alt+Shift+Arrow', () => {
    render(<Harness />)
    expect(within(rail('Top panels')).getByRole('button', { name: 'MindMap' })).toBeInTheDocument()
    fireEvent.keyDown(icon('Chat'), { code: 'KeyT', altKey: true, shiftKey: true })
    expect(
      within(rail('Top panels'))
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toContain('Chat')

    fireEvent.keyDown(icon('PDF'), { code: 'ArrowUp', altKey: true, shiftKey: true })
    const order = within(rail('Left panels'))
      .getAllByRole('button')
      .map((b) => b.getAttribute('aria-label'))
    expect(order.indexOf('PDF')).toBeLessThan(order.indexOf('Notes'))
  })

  it('ignores the move shortcuts without both modifiers', () => {
    render(<Harness />)
    fireEvent.keyDown(icon('Chat'), { code: 'KeyL', altKey: true })
    expect(within(rail('Right panels')).getByRole('button', { name: 'Chat' })).toBeInTheDocument()
  })

  it('keeps a disabled panel icon visible, dimmed and unclickable, still with its drag', async () => {
    const user = userEvent.setup()
    render(<Harness panels={definitions({ pdf: { disabled: true, disabledReason: 'No PDF available' } })} />)
    await user.click(icon('PDF'))
    expect(screen.queryByText('pdf content')).not.toBeInTheDocument()
    expect(screen.getByText('notes content')).toBeVisible()
    expect(icon('PDF')).toHaveClass('opacity-35')
    expect(icon('PDF')).toHaveAccessibleDescription('No PDF available')

    fireEvent.keyDown(icon('PDF'), { code: 'KeyR', altKey: true, shiftKey: true })
    expect(within(rail('Right panels')).getByRole('button', { name: 'PDF' })).toBeInTheDocument()
  })

  it('persists the layout locally and restores it on the next visit', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<Harness />)
    await user.click(icon('Chat'))
    unmount()
    expect(parseStoredLayout(window.localStorage.getItem(NOTES_LAYOUT_STORAGE_KEY)).slots.right.view).toEqual({
      kind: 'one',
      panel: 'chat',
    })

    render(<Harness />)
    expect(screen.getByTestId('counter-chat')).toBeVisible()
  })

  it('saves and restores the layout of each page independently', () => {
    const otherKey = 'test.paper.layout'
    window.localStorage.removeItem(otherKey)
    const notes = render(<Harness />)
    fireEvent.keyDown(icon('PDF'), { code: 'KeyR', altKey: true, shiftKey: true })
    notes.unmount()

    const paper = render(<Harness storageKey={otherKey} />)
    expect(within(rail('Left panels')).getByRole('button', { name: 'PDF' })).toBeVisible()
    fireEvent.keyDown(icon('PDF'), { code: 'KeyT', altKey: true, shiftKey: true })
    paper.unmount()

    const reopened = render(<Harness />)
    expect(within(rail('Right panels')).getByRole('button', { name: 'PDF' })).toBeVisible()
    reopened.unmount()
    render(<Harness storageKey={otherKey} />)
    expect(within(rail('Top panels')).getByRole('button', { name: 'PDF' })).toBeVisible()
    window.localStorage.removeItem(otherKey)
  })

  it('recovers from a corrupted stored layout', () => {
    window.localStorage.setItem(NOTES_LAYOUT_STORAGE_KEY, '{"version":1,"slots":{"left":{"panels":["ghost"]}}}')
    render(<Harness />)
    expect(within(rail('Left panels')).getByRole('button', { name: 'Notes' })).toBeInTheDocument()
    expect(within(rail('Right panels')).getByRole('button', { name: 'Chat' })).toBeInTheDocument()
  })

  it('names the next click or drag on the icon tooltip', () => {
    render(<Harness />)
    expect(icon('Chat')).toHaveAccessibleDescription('Drag to the other side, or stack on another panel')
    expect(icon('Vibe Study')).toHaveAccessibleDescription('Click again to collapse')
  })

  it('splits a slot from the keyboard with Shift+Enter on the icon', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    icon('Chat').focus()
    await user.keyboard('{Shift>}{Enter}{/Shift}')
    expect(screen.getByText('vibe content')).toBeVisible()
    expect(screen.getByTestId('counter-chat')).toBeVisible()
    expect(screen.getByRole('separator', { name: /Resize the split between Vibe Study and Chat/ })).toBeInTheDocument()
  })

  it('stacks PDF and Video in the left slot from a Shift+click split', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(icon('PDF'))
    await user.keyboard('{Shift>}')
    await user.click(icon('Video'))
    await user.keyboard('{/Shift}')
    expect(screen.getByText('pdf content')).toBeVisible()
    expect(screen.getByText('video content')).toBeVisible()
    const divider = screen.getByRole('separator', { name: /Resize the split between PDF and Video/ })
    expect(divider).toHaveAttribute('aria-orientation', 'horizontal')
    expect(divider).toHaveAttribute('aria-controls', 'workbench-panel-pdf')
  })

  it('resets to the default layout', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    fireEvent.keyDown(icon('Chat'), { code: 'KeyL', altKey: true, shiftKey: true })
    await user.click(icon('Reset layout'))
    expect(within(rail('Right panels')).getByRole('button', { name: 'Chat' })).toBeInTheDocument()
    expect(screen.getByText('vibe content')).toBeVisible()
    expect(screen.queryByTestId('counter-chat')).not.toBeVisible()
  })

  it('offers to undo a layout reset from the notification', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    fireEvent.keyDown(icon('Chat'), { code: 'KeyL', altKey: true, shiftKey: true })
    expect(within(rail('Left panels')).getByRole('button', { name: 'Chat' })).toBeInTheDocument()

    await user.click(icon('Reset layout'))
    expect(within(rail('Right panels')).getByRole('button', { name: 'Chat' })).toBeInTheDocument()
    expect(screen.queryByTestId('counter-chat')).not.toBeVisible()
    expect(screen.queryByText('chat content')).not.toBeInTheDocument()

    await user.click(await screen.findByRole('button', { name: 'Undo' }))
    expect(within(rail('Left panels')).getByRole('button', { name: 'Chat' })).toBeInTheDocument()
    expect(screen.getByTestId('counter-chat')).toBeVisible()
  })

  it('undo restores the saved split while the current note has no PDF', () => {
    const ui = render(<Harness />)
    fireEvent.click(icon('PDF'), { shiftKey: true })
    const saved = window.localStorage.getItem(NOTES_LAYOUT_STORAGE_KEY)
    expect(parseStoredLayout(saved).slots.left.view.kind).toBe('split')
    ui.rerender(<Harness hidden={['pdf']} panels={definitions({ pdf: { disabled: true } })} />)
    expect(screen.queryByText('pdf content')).not.toBeInTheDocument()

    fireEvent.click(icon('Reset layout'))
    fireEvent.click(icon('Undo'))
    expect(screen.queryByText('pdf content')).not.toBeInTheDocument()
    expect(window.localStorage.getItem(NOTES_LAYOUT_STORAGE_KEY)).toBe(saved)
    ui.unmount()
    render(<Harness />)
    expect(screen.getByText('notes content')).toBeVisible()
    expect(screen.getByText('pdf content')).toBeVisible()
  })

  it('dismisses reset undo after another move', () => {
    render(<Harness />)
    fireEvent.keyDown(icon('Video'), { code: 'KeyR', altKey: true, shiftKey: true })
    fireEvent.click(icon('Reset layout'))
    expect(icon('Undo')).toBeVisible()
    fireEvent.keyDown(icon('Chat'), { code: 'KeyT', altKey: true, shiftKey: true })
    expect(within(rail('Top panels')).getByRole('button', { name: 'Chat' })).toBeVisible()
    expect(screen.queryByText('Layout reset')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  it('expands the top split from the note title row and keeps its ratio after reload', () => {
    window.innerWidth = 1600
    const ui = render(<Harness inlineTop />)
    fireEvent.keyDown(icon('Chat'), { code: 'KeyT', altKey: true, shiftKey: true })
    fireEvent.click(icon('MindMap'), { shiftKey: true })
    const divider = () => screen.getByRole('separator', { name: /Resize the split between MindMap and Chat/ })
    fireEvent.keyDown(divider(), { key: 'ArrowRight' })
    expect(divider()).toHaveAttribute('aria-valuenow', '52')
    fireEvent.click(icon('Collapse top panel'))
    const row = within(screen.getByTestId('title-row'))
    fireEvent.click(row.getByRole('button', { name: 'Expand top panel' }))
    expect(divider()).toHaveAttribute('aria-valuenow', '52')
    ui.unmount()
    render(<Harness inlineTop />)
    expect(screen.getByText('map content')).toBeVisible()
    expect(screen.getByTestId('counter-chat')).toBeVisible()
    expect(divider()).toHaveAttribute('aria-valuenow', '52')
  })

  it('collapses a split slot to icons and restores both panels on expand', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.keyboard('{Shift>}')
    await user.click(icon('Chat'))
    await user.keyboard('{/Shift}')
    expect(screen.getByText('vibe content')).toBeVisible()
    expect(screen.getByTestId('counter-chat')).toBeVisible()

    await user.click(icon('Collapse right panel'))
    expect(screen.queryByText('vibe content')).not.toBeInTheDocument()
    expect(screen.getByTestId('counter-chat')).not.toBeVisible()
    expect(screen.queryByTestId('floating-entry')).not.toBeInTheDocument()

    await user.click(icon('Expand right panel'))
    expect(screen.getByText('vibe content')).toBeVisible()
    expect(screen.getByTestId('counter-chat')).toBeVisible()
  })

  describe('split divider', () => {
    const dividerName = /Resize the split between Vibe Study and Chat/

    it('draws a horizontal divider between Vibe Study and Chat', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      await user.keyboard('{Shift>}')
      await user.click(icon('Chat'))
      await user.keyboard('{/Shift}')

      expect(screen.getByText('vibe content')).toBeVisible()
      expect(screen.getByTestId('counter-chat')).toBeVisible()
      const divider = screen.getByRole('separator', { name: dividerName })
      expect(divider).toHaveAttribute('aria-orientation', 'horizontal')
      expect(divider).toHaveAttribute('aria-valuenow', '50')
      // The divider names the panel whose room it changes.
      expect(divider).toHaveAttribute('aria-controls', 'workbench-panel-vibe')
      // jsdom is 768px tall, and Vibe Study and Chat each keep at least 200px: 26% to 74%.
      expect(divider).toHaveAttribute('aria-valuemin', '26')
      expect(divider).toHaveAttribute('aria-valuemax', '74')
    })

    it('moves the focused divider with the arrow keys, Home/End and Enter', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      await user.keyboard('{Shift>}')
      await user.click(icon('Chat'))
      await user.keyboard('{/Shift}')

      const divider = screen.getByRole('separator', { name: dividerName })
      const latestRatio = () => {
        const ratios = splitRatios()
        return ratios[ratios.length - 1]
      }

      divider.focus()
      expect(divider).toHaveFocus()

      await user.keyboard('{ArrowDown}')
      expect(divider).toHaveAttribute('aria-valuenow', '52')
      expect(latestRatio()).toBeCloseTo(0.52, 5)

      await user.keyboard('{ArrowDown}')
      expect(divider).toHaveAttribute('aria-valuenow', '54')
      expect(latestRatio()).toBeCloseTo(0.54, 5)

      await user.keyboard('{ArrowUp}')
      expect(divider).toHaveAttribute('aria-valuenow', '52')
      expect(latestRatio()).toBeCloseTo(0.52, 5)

      await user.keyboard('{Home}')
      expect(divider).toHaveAttribute('aria-valuenow', '26')
      expect(latestRatio()).toBeCloseTo(0.2604, 4)

      await user.keyboard('{End}')
      expect(divider).toHaveAttribute('aria-valuenow', '74')
      expect(latestRatio()).toBeCloseTo(0.7396, 4)

      await user.keyboard('{Enter}')
      expect(divider).toHaveAttribute('aria-valuenow', '50')
      expect(latestRatio()).toBeCloseTo(0.5, 5)
    })

    it('sets the split ratio by dragging the divider along the slot height', async () => {
      const user = userEvent.setup()
      // The right slot is 800px tall and starts at the top, so the pointer's height is its share.
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        const height = this.matches('[data-slot="right"]') ? 800 : 0
        return {
          left: 0,
          top: 0,
          width: 0,
          height,
          right: 0,
          bottom: height,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect
      })
      render(<Harness />)
      await user.keyboard('{Shift>}')
      await user.click(icon('Chat'))
      await user.keyboard('{/Shift}')

      const divider = screen.getByRole('separator', { name: dividerName })

      // 480px down an 800px slot is a 0.6 share for Vibe Study.
      fireEvent.pointerDown(divider, { button: 0, isPrimary: true, pointerId: 1, clientY: 400 })
      fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, clientY: 480 })
      fireEvent.pointerUp(window, { pointerId: 1, isPrimary: true, clientY: 480 })

      let ratios = splitRatios()
      expect(ratios).toHaveLength(1)
      expect(ratios[0]).toBeCloseTo(0.6, 2)

      // Past the limit Chat keeps its 200px: the share stops where the divider says it stops.
      const max = Number(divider.getAttribute('aria-valuemax')) / 100
      fireEvent.pointerDown(divider, { button: 0, isPrimary: true, pointerId: 1, clientY: 480 })
      fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, clientY: 790 })
      fireEvent.pointerUp(window, { pointerId: 1, isPrimary: true, clientY: 790 })

      ratios = splitRatios()
      expect(ratios).toHaveLength(2)
      expect(ratios[1]).toBeCloseTo(max, 5)
    })

    it('puts the top slot panels side by side with a vertical divider', async () => {
      const user = userEvent.setup()
      // The top slot spans 800px between the rails, so its panels keep their minimums inside it.
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        const width = this.matches('[data-slot="top"]') ? 800 : 0
        return {
          left: 0,
          top: 0,
          width,
          height: 0,
          right: width,
          bottom: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect
      })
      render(<Harness />)
      await user.click(icon('Expand top panel'))
      fireEvent.keyDown(icon('Chat'), { code: 'KeyT', altKey: true, shiftKey: true })
      await user.keyboard('{Shift>}')
      await user.click(icon('MindMap'))
      await user.keyboard('{/Shift}')

      const divider = screen.getByRole('separator', { name: /Resize the split between MindMap and Chat/ })
      expect(divider).toHaveAttribute('aria-orientation', 'vertical')
      expect(divider).toHaveAttribute('aria-valuenow', '50')

      divider.focus()
      await user.keyboard('{ArrowRight}')
      expect(divider).toHaveAttribute('aria-valuenow', '52')
      expect(splitRatios().at(-1)).toBeCloseTo(0.52, 5)

      await user.keyboard('{ArrowLeft}')
      await user.keyboard('{ArrowLeft}')
      expect(divider).toHaveAttribute('aria-valuenow', '48')
      // The arrow keys along a horizontal divider leave the vertical one alone.
      await user.keyboard('{ArrowUp}')
      expect(divider).toHaveAttribute('aria-valuenow', '48')
    })

    it('returns the split to 50/50 on a double click', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      await user.keyboard('{Shift>}')
      await user.click(icon('Chat'))
      await user.keyboard('{/Shift}')

      const divider = screen.getByRole('separator', { name: dividerName })
      divider.focus()
      await user.keyboard('{End}')
      expect(divider).toHaveAttribute('aria-valuenow', '74')

      fireEvent.doubleClick(divider)
      expect(divider).toHaveAttribute('aria-valuenow', '50')
      expect(splitRatios().at(-1)).toBeCloseTo(0.5, 5)
    })

    it('keeps the Chat counter alive across a split, Chat alone, a split again and a collapse', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      await user.keyboard('{Shift>}')
      await user.click(icon('Chat'))
      await user.keyboard('{/Shift}')
      await user.click(screen.getByTestId('counter-chat'))
      expect(screen.getByTestId('counter-chat')).toHaveTextContent('chat 1')

      // Chat alone: Vibe Study leaves the screen and the counter keeps its count.
      await user.click(icon('Chat'))
      expect(screen.queryByText('vibe content')).not.toBeInTheDocument()
      expect(screen.getByTestId('counter-chat')).toHaveTextContent('chat 1')
      expect(screen.getByTestId('counter-chat')).toBeVisible()

      // Back to a split: still the same counter.
      await user.keyboard('{Shift>}')
      await user.click(icon('Vibe Study'))
      await user.keyboard('{/Shift}')
      expect(screen.getByText('vibe content')).toBeVisible()
      expect(screen.getByTestId('counter-chat')).toHaveTextContent('chat 1')
      expect(screen.getByTestId('counter-chat')).toBeVisible()

      // Collapse and expand the split slot: the counter survives.
      await user.click(icon('Collapse right panel'))
      expect(screen.getByTestId('counter-chat')).not.toBeVisible()
      await user.click(icon('Expand right panel'))
      expect(screen.getByText('vibe content')).toBeVisible()
      expect(screen.getByTestId('counter-chat')).toHaveTextContent('chat 1')
      expect(screen.getByTestId('counter-chat')).toBeVisible()
    })

    it('keeps the divider off screen while the split slot is collapsed', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      await user.keyboard('{Shift>}')
      await user.click(icon('Chat'))
      await user.keyboard('{/Shift}')
      expect(screen.getByRole('separator', { name: dividerName })).toBeInTheDocument()

      await user.click(icon('Collapse right panel'))
      expect(screen.queryByRole('separator', { name: dividerName })).not.toBeInTheDocument()

      await user.click(icon('Expand right panel'))
      expect(screen.getByRole('separator', { name: dividerName })).toBeInTheDocument()
    })
  })

  describe('rail keyboard navigation', () => {
    const tabStops = (name: string) =>
      within(rail(name))
        .getAllByRole('button')
        .filter((button) => button.getAttribute('tabindex') === '0')
        .map((button) => button.getAttribute('aria-label'))

    it('offers one tab stop per rail that follows the focused icon', () => {
      render(<Harness />)
      expect(tabStops('Left panels')).toContain('Notes')
      expect(within(rail('Left panels')).getByRole('button', { name: 'PDF' })).toHaveAttribute('tabindex', '-1')
      fireEvent.focus(icon('PDF'))
      expect(icon('PDF')).toHaveAttribute('tabindex', '0')
      expect(icon('Notes')).toHaveAttribute('tabindex', '-1')
    })

    it('moves focus between icons with the arrow keys along the rail, and Home/End', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      icon('Notes').focus()
      await user.keyboard('{ArrowDown}')
      expect(icon('PDF')).toHaveFocus()
      await user.keyboard('{ArrowDown}')
      expect(icon('Video')).toHaveFocus()
      await user.keyboard('{ArrowDown}')
      expect(icon('Video')).toHaveFocus()
      await user.keyboard('{ArrowUp}')
      expect(icon('PDF')).toHaveFocus()
      await user.keyboard('{ArrowUp}')
      expect(icon('Notes')).toHaveFocus()
      await user.keyboard('{End}')
      expect(icon('Video')).toHaveFocus()
      await user.keyboard('{Home}')
      expect(icon('Notes')).toHaveFocus()
      expect(icon('Notes')).toHaveAttribute('tabindex', '0')
    })

    it('uses Left/Right on the horizontal top strip', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      fireEvent.keyDown(icon('Chat'), { code: 'KeyT', altKey: true, shiftKey: true })
      const order = within(rail('Top panels'))
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label'))
        .filter((name) => name === 'MindMap' || name === 'Chat')
      expect(order).toEqual(['MindMap', 'Chat'])
      icon('MindMap').focus()
      await user.keyboard('{ArrowRight}')
      expect(icon('Chat')).toHaveFocus()
      await user.keyboard('{ArrowLeft}')
      expect(icon('MindMap')).toHaveFocus()
    })

    it('leaves Alt+Shift+Arrow to the reorder shortcut', () => {
      render(<Harness />)
      icon('PDF').focus()
      fireEvent.keyDown(icon('PDF'), { key: 'ArrowUp', code: 'ArrowUp', altKey: true, shiftKey: true })
      const order = within(rail('Left panels'))
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label'))
      expect(order.indexOf('PDF')).toBeLessThan(order.indexOf('Notes'))
    })
  })

  it('gives the PDF reader the room the note column does not need, and the note list its default', async () => {
    window.innerWidth = 1440
    const user = userEvent.setup()
    render(<Harness />)
    const leftSlot = () => document.querySelector<HTMLElement>('[data-slot="left"]')
    expect(leftSlot()?.style.width).toBe('300px')
    await user.click(icon('PDF'))
    // 1440 - two 44px rails - 360px right slot - 560px note column.
    expect(leftSlot()?.style.width).toBe('432px')
    await user.click(icon('Notes'))
    expect(leftSlot()?.style.width).toBe('300px')
  })

  it('resizes from the width on screen when the slot has no stored size', () => {
    window.innerWidth = 1920
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const width = this.matches('[data-slot="left"]') ? 500 : 0
      return { left: 0, top: 0, width, height: 0, right: width, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })
    render(<Harness />)
    const handle = screen.getByRole('separator', { name: 'Resize sidebar' })
    fireEvent.pointerDown(handle, { button: 0, isPrimary: true, pointerId: 1, clientX: 500 })
    fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, clientX: 560 })
    fireEvent.pointerUp(window, { pointerId: 1, isPrimary: true, clientX: 560 })
    expect(seen).toContainEqual({ type: 'resize', slot: 'left', size: 560 })
  })

  it('stops a drag from squeezing the note column below its minimum width', () => {
    window.innerWidth = 1440
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const width = this.matches('[data-slot="left"]') ? 300 : 0
      return { left: 0, top: 0, width, height: 0, right: width, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })
    render(<Harness />)
    fireEvent.pointerDown(screen.getByRole('separator', { name: 'Resize sidebar' }), {
      button: 0,
      isPrimary: true,
      pointerId: 1,
      clientX: 300,
    })
    fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, clientX: 1200 })
    fireEvent.pointerUp(window, { pointerId: 1, isPrimary: true, clientX: 1200 })
    // 1440 - 88 (rails) - 560 (note) - 360 (right slot) leaves 432px for the left slot.
    expect(seen).toContainEqual({ type: 'resize', slot: 'left', size: 432 })
  })

  it('expands the top strip to show the MindMap slot', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    expect(screen.queryByText('map content')).not.toBeInTheDocument()
    await user.click(icon('Expand top panel'))
    expect(screen.getByText('map content')).toBeVisible()
  })
})

describe('Workbench dragging', () => {
  beforeEach(() => {
    window.localStorage.clear()
    seen.length = 0
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await dragClickGuardLifted()
  })

  const box = (left: number, top: number, width: number, height: number) =>
    ({
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect

  /** jsdom has no layout: give the rails and icons the geometry dnd-kit measures. */
  function placeRects(rects: Record<string, DOMRect>) {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      for (const [selector, rect] of Object.entries(rects)) if (this.matches(selector)) return rect
      return box(0, 0, 0, 0)
    })
  }

  const press = (element: Element, x: number, y: number) =>
    fireEvent.pointerDown(element, { button: 0, isPrimary: true, pointerId: 1, clientX: x, clientY: y })
  const moveTo = (x: number, y: number) =>
    fireEvent.pointerMove(document, { pointerId: 1, isPrimary: true, clientX: x, clientY: y })
  const release = (x: number, y: number) =>
    fireEvent.pointerUp(document, { pointerId: 1, isPrimary: true, clientX: x, clientY: y })

  const railOrder = (name: string) =>
    within(rail(name))
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-label'))

  it('drops an icon from one rail onto the other rail', () => {
    placeRects({
      '[data-slot-rail="left"]': box(0, 0, 44, 600),
      '[data-slot-rail="right"]': box(900, 0, 44, 600),
      '[data-panel-icon="chat"]': box(906, 120, 32, 32),
    })
    render(<Harness />)
    press(icon('Chat'), 920, 130)
    moveTo(600, 140)
    moveTo(20, 300)
    release(20, 300)

    expect(within(rail('Left panels')).getByRole('button', { name: 'Chat' })).toBeInTheDocument()
  })

  it.each([
    [78, 79, ['notes', 'chat', 'pdf', 'video']],
    [86, 79, ['notes', 'chat', 'pdf', 'video']],
    [108, 115, ['notes', 'pdf', 'chat', 'video']],
  ] as const)('inserts at the preview line when released at y=%i on the rail', (y, line, order) => {
    placeRects({
      '[data-slot-rail="left"]': box(0, 0, 44, 600),
      '[data-slot-rail="right"]': box(900, 0, 44, 600),
      '[data-panel-icon="chat"]': box(906, 120, 32, 32),
      '[data-panel-icon="notes"]': box(6, 44, 32, 32),
      '[data-panel-icon="pdf"]': box(6, 80, 32, 32),
      '[data-panel-icon="video"]': box(6, 116, 32, 32),
    })
    render(<Harness />)
    press(icon('Chat'), 920, 130)
    moveTo(600, 140)
    moveTo(20, y)
    expect(rail('Left panels').querySelector('[data-drop-line]')).toHaveStyle({ top: `${line}px` })
    release(20, y)
    const stored = parseStoredLayout(window.localStorage.getItem(NOTES_LAYOUT_STORAGE_KEY))
    expect(stored.slots.left.panels).toEqual(order)
  })

  it('moves an icon to the end of its own rail when dropped on the empty part of that rail', () => {
    placeRects({
      '[data-slot-rail="right"]': box(900, 0, 44, 600),
      '[data-panel-icon="vibe"]': box(906, 50, 32, 32),
      '[data-panel-icon="chat"]': box(906, 90, 32, 32),
    })
    render(<Harness />)
    const before = railOrder('Right panels')
    expect(before.indexOf('Vibe Study')).toBeLessThan(before.indexOf('Chat'))

    press(icon('Vibe Study'), 920, 60)
    moveTo(920, 200)
    moveTo(920, 400)
    release(920, 400)

    const after = railOrder('Right panels')
    expect(after.indexOf('Chat')).toBeLessThan(after.indexOf('Vibe Study'))
  })

  it('does not treat the click that ends a drag as a click on the icon', () => {
    placeRects({
      '[data-slot-rail="right"]': box(900, 0, 44, 600),
      '[data-panel-icon="vibe"]': box(906, 90, 32, 32),
    })
    render(<Harness />)
    expect(screen.getByText('vibe content')).toBeVisible()

    press(icon('Vibe Study'), 920, 100)
    moveTo(920, 200)
    moveTo(920, 100)
    release(920, 100)
    fireEvent.click(icon('Vibe Study'))

    expect(screen.getByText('vibe content')).toBeVisible()
    expect(icon('Vibe Study')).toHaveAttribute('aria-pressed', 'true')
  })

  it('drops an icon onto another rail while a hidden PDF panel is replaced on screen', () => {
    let saved = defaultLayout([])
    saved = rawLayoutReducer(saved, { type: 'activate', panel: 'pdf' }, TEST_PANEL_METAS)
    window.localStorage.setItem(NOTES_LAYOUT_STORAGE_KEY, serializeLayout(saved))
    placeRects({
      '[data-slot-rail="left"]': box(0, 0, 44, 600),
      '[data-slot-rail="right"]': box(900, 0, 44, 600),
      '[data-panel-icon="chat"]': box(906, 120, 32, 32),
    })
    render(<Harness hidden={['pdf']} />)
    // The hidden PDF gives way to the next panel in the slot, Video.
    expect(screen.getByText('video content')).toBeVisible()

    press(icon('Chat'), 920, 130)
    moveTo(600, 140)
    moveTo(20, 300)
    release(20, 300)

    expect(within(rail('Left panels')).getByRole('button', { name: 'Chat' })).toBeInTheDocument()
    const stored = parseStoredLayout(window.localStorage.getItem(NOTES_LAYOUT_STORAGE_KEY))
    expect(stored.slots.left.panels).toContain('chat')
    expect(stored.slots.left.view).toEqual({ kind: 'one', panel: 'chat' })
  })

  it('splits a slot by dropping an icon on the lower half of its panel', () => {
    placeRects({
      '[data-slot-rail="left"]': box(0, 0, 44, 600),
      '[data-slot-rail="right"]': box(900, 0, 44, 600),
      '[data-panel-icon="chat"]': box(906, 120, 32, 32),
      '[data-panel="vibe"] [data-drop-half="first"]': box(650, 0, 250, 400),
      '[data-panel="vibe"] [data-drop-half="second"]': box(650, 400, 250, 200),
    })
    render(<Harness />)
    expect(screen.getByText('vibe content')).toBeVisible()
    expect(screen.queryByTestId('counter-chat')).not.toBeInTheDocument()

    press(icon('Chat'), 920, 130)
    moveTo(600, 140)
    moveTo(750, 500)
    release(750, 500)

    expect(screen.getByText('vibe content')).toBeVisible()
    expect(screen.getByTestId('counter-chat')).toBeVisible()
    const divider = screen.getByRole('separator', { name: /Resize the split between Vibe Study and Chat/ })
    expect(divider).toBeInTheDocument()
  })

  it('drags a panel by its automatic title to the other icon rail', () => {
    placeRects({
      '[data-slot-rail="left"]': box(0, 0, 44, 600),
      '[data-slot-rail="right"]': box(900, 0, 44, 600),
      '[data-panel-icon="vibe"]': box(906, 50, 32, 32),
      '[data-panel-icon="chat"]': box(906, 120, 32, 32),
      '[data-panel="notes"]': box(0, 0, 300, 600),
    })
    render(<Harness />)
    const handle = document.querySelector<HTMLElement>('[data-panel="notes"] [data-panel-handle]')
    expect(handle).not.toBeNull()

    press(handle as HTMLElement, 20, 20)
    moveTo(600, 140)
    moveTo(920, 300)
    expect(document.querySelector('[data-slot-rail="right"] [data-drop-line]')).toBeInTheDocument()
    release(920, 300)

    expect(within(rail('Right panels')).getByRole('button', { name: 'Notes' })).toBeInTheDocument()
    expect(seen).toContainEqual({ type: 'move', panel: 'notes', to: 'right', index: 2 })
  })

  it('drags a panel by its automatic title onto the lower half of another panel', () => {
    placeRects({
      '[data-slot-rail="left"]': box(0, 0, 44, 600),
      '[data-slot-rail="right"]': box(900, 0, 44, 600),
      '[data-panel="notes"]': box(0, 0, 300, 600),
      '[data-panel="vibe"]': box(650, 0, 250, 600),
      '[data-panel="vibe"] [data-drop-half="first"]': box(650, 0, 250, 300),
      '[data-panel="vibe"] [data-drop-half="second"]': box(650, 300, 250, 300),
    })
    render(<Harness />)
    const handle = document.querySelector<HTMLElement>('[data-panel="notes"] [data-panel-handle]')
    expect(handle).not.toBeNull()

    press(handle as HTMLElement, 20, 20)
    moveTo(600, 140)
    moveTo(750, 480)
    expect(document.querySelector('[data-panel="vibe"] [data-drop-half="second"]')).toHaveClass(
      'bg-foreground/[0.07]',
    )
    release(750, 480)

    expect(screen.getByText('notes content')).toBeVisible()
    expect(screen.getByText('vibe content')).toBeVisible()
    expect(seen).toContainEqual({ type: 'split', panel: 'notes', target: 'vibe', half: 'second' })
    expect(
      screen.getByRole('separator', { name: /Resize the split between Vibe Study and Notes/ }),
    ).toBeInTheDocument()
  })

  it('leaves the layout alone when a panel title is dropped on its own panel', () => {
    placeRects({
      '[data-slot-rail="left"]': box(0, 0, 44, 600),
      '[data-slot-rail="right"]': box(900, 0, 44, 600),
      '[data-panel="notes"]': box(0, 0, 300, 600),
    })
    render(<Harness />)
    const handle = document.querySelector<HTMLElement>('[data-panel="notes"] [data-panel-handle]')

    press(handle as HTMLElement, 20, 20)
    moveTo(120, 140)
    moveTo(150, 400)
    release(150, 400)

    expect(seen).toEqual([])
    expect(screen.getByText('notes content')).toBeVisible()
  })

  it('lets a disabled panel icon move to another rail but not stack on a panel', () => {
    placeRects({
      '[data-slot-rail="left"]': box(0, 0, 44, 600),
      '[data-slot-rail="right"]': box(900, 0, 44, 600),
      '[data-panel-icon="pdf"]': box(6, 100, 32, 32),
      '[data-panel="vibe"] [data-drop-half="first"]': box(650, 0, 250, 300),
      '[data-panel="vibe"] [data-drop-half="second"]': box(650, 300, 250, 300),
    })
    render(<Harness panels={definitions({ pdf: { disabled: true, disabledReason: 'No PDF available' } })} />)

    press(icon('PDF'), 20, 110)
    moveTo(600, 140)
    moveTo(750, 480)
    release(750, 480)
    expect(seen).toEqual([])

    press(icon('PDF'), 20, 110)
    moveTo(600, 140)
    moveTo(920, 300)
    release(920, 300)
    expect(within(rail('Right panels')).getByRole('button', { name: 'PDF' })).toBeInTheDocument()
  })

  it('drags a live panel by the PanelHeader inside its portal to the other rail', async () => {
    const user = userEvent.setup()
    const panels = definitions({
      chat: {
        ownHeader: true,
        render: () => (
          <>
            <PanelHeader>
              <span>Chat title</span>
            </PanelHeader>
            <Counter name="chat" />
          </>
        ),
      },
    })
    placeRects({
      '[data-slot-rail="left"]': box(0, 0, 44, 600),
      '[data-slot-rail="right"]': box(900, 0, 44, 600),
      '[data-panel-icon="chat"]': box(906, 120, 32, 32),
      '[data-panel="chat"]': box(650, 0, 250, 600),
    })
    render(<Harness panels={panels} />)
    await user.click(icon('Chat'))
    const handle = document.querySelector<HTMLElement>('[data-panel="chat"] [data-panel-handle]')
    expect(handle).not.toBeNull()

    press(handle as HTMLElement, 700, 20)
    moveTo(600, 140)
    moveTo(20, 300)
    release(20, 300)

    expect(within(rail('Left panels')).getByRole('button', { name: 'Chat' })).toBeInTheDocument()
    expect(screen.getByTestId('counter-chat')).toBeVisible()
  })

  it('keeps clicks on controls inside a panel title and does not drag from them', async () => {
    const click = vi.fn()
    const panels = definitions({
      notes: {
        ownHeader: true,
        render: () => (
          <>
            <PanelHeader>
              <button type="button" onClick={click}>
                Title action
              </button>
            </PanelHeader>
            <div>notes content</div>
          </>
        ),
      },
    })
    placeRects({
      '[data-slot-rail="left"]': box(0, 0, 44, 600),
      '[data-slot-rail="right"]': box(900, 0, 44, 600),
      '[data-panel="notes"]': box(0, 0, 300, 600),
    })
    render(<Harness panels={panels} />)
    const button = screen.getByRole('button', { name: 'Title action' })

    press(button, 20, 20)
    moveTo(600, 140)
    moveTo(920, 300)
    release(920, 300)
    expect(seen).toEqual([])
    expect(within(rail('Left panels')).getByRole('button', { name: 'Notes' })).toBeInTheDocument()

    await dragClickGuardLifted()
    fireEvent.click(button)
    expect(click).toHaveBeenCalledTimes(1)
  })

  it('does not start a panel drag before the pointer moves 6px', () => {
    placeRects({
      '[data-slot-rail="left"]': box(0, 0, 44, 600),
      '[data-slot-rail="right"]': box(900, 0, 44, 600),
      '[data-panel="notes"]': box(0, 0, 300, 600),
    })
    render(<Harness />)
    const handle = document.querySelector<HTMLElement>('[data-panel="notes"] [data-panel-handle]')

    press(handle as HTMLElement, 20, 20)
    moveTo(23, 22)
    release(23, 22)
    expect(seen).toEqual([])
    expect(within(rail('Left panels')).getByRole('button', { name: 'Notes' })).toBeInTheDocument()
  })
})

describe('Workbench panel titles', () => {
  beforeEach(() => window.localStorage.clear())

  it('adds an automatic title only to panels without their own and skips it for a lone top panel', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const notesHeader = document.querySelector<HTMLElement>('[data-panel="notes"] [data-panel-handle]')
    expect(notesHeader).toHaveTextContent('Notes')

    await user.click(icon('Expand top panel'))
    expect(document.querySelector('[data-panel="map"] [data-panel-handle]')).toBeNull()
  })

  it('keeps a panel that renders its own PanelHeader to one title row', () => {
    const panels = definitions({
      notes: {
        ownHeader: true,
        render: () => (
          <>
            <PanelHeader>
              <span>Custom notes title</span>
            </PanelHeader>
            <div>notes content</div>
          </>
        ),
      },
    })
    render(<Harness panels={panels} />)
    const section = document.querySelector<HTMLElement>('[data-panel="notes"]')
    expect(section?.querySelectorAll('[data-panel-handle]')).toHaveLength(1)
    expect(within(section as HTMLElement).getByText('Custom notes title')).toBeVisible()
    expect(within(section as HTMLElement).queryByText('Notes')).not.toBeInTheDocument()
  })
})

describe('Workbench drag cleanup', () => {
  beforeEach(() => {
    window.localStorage.setItem(NOTES_LAYOUT_STORAGE_KEY, serializeLayout(defaultLayout([])))
    seen.length = 0
  })
  afterEach(() => vi.restoreAllMocks())

  it('releases the pointer when the workbench unmounts during a split drag', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<Harness />)
    await user.keyboard('{Shift>}')
    await user.click(icon('Chat'))
    await user.keyboard('{/Shift}')
    fireEvent.pointerDown(screen.getByRole('separator', { name: /Resize the split between Vibe Study and Chat/ }), {
      button: 0,
      isPrimary: true,
      pointerId: 1,
      clientY: 400,
    })
    expect(document.body.style.cursor).toBe('row-resize')

    unmount()
    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')

    // The pointer that outlives the workbench reaches no drag.
    fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, clientY: 600 })
    fireEvent.pointerUp(window, { pointerId: 1, isPrimary: true, clientY: 600 })
    expect(splitRatios()).toEqual([])
  })

  it('releases the pointer when the workbench unmounts during a slot drag', () => {
    const { unmount } = render(<Harness />)
    fireEvent.pointerDown(screen.getByRole('separator', { name: 'Resize sidebar' }), {
      button: 0,
      isPrimary: true,
      pointerId: 1,
      clientX: 300,
    })
    expect(document.body.style.cursor).toBe('col-resize')

    unmount()
    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')

    fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, clientX: 560 })
    fireEvent.pointerUp(window, { pointerId: 1, isPrimary: true, clientX: 560 })
    expect(seen.filter((action) => action.type === 'resize')).toEqual([])
  })
})

describe('workbench dividers', () => {
  const setStoredLayout = (layout: ReturnType<typeof rawLayoutReducer>) => {
    window.localStorage.setItem(NOTES_LAYOUT_STORAGE_KEY, serializeLayout(layout))
  }
  const storedLayout = () => parseStoredLayout(window.localStorage.getItem(NOTES_LAYOUT_STORAGE_KEY))
  const leftSlot = () => document.querySelector<HTMLElement>('[data-slot="left"]')

  beforeEach(() => {
    window.localStorage.setItem(NOTES_LAYOUT_STORAGE_KEY, serializeLayout(defaultLayout([])))
    seen.length = 0
  })
  afterEach(() => {
    window.innerWidth = 1024
    vi.restoreAllMocks()
  })

  it('collapses a slot below half its minimum and keeps its saved width for expanding', async () => {
    window.innerWidth = 1440
    setStoredLayout(rawLayoutReducer(defaultLayout([]), { type: 'resize', slot: 'left', size: 333 }, TEST_PANEL_METAS))
    const user = userEvent.setup()
    render(<Harness />)
    expect(leftSlot()?.style.width).toBe('333px')

    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })
    fireEvent.pointerDown(divider, { button: 0, isPrimary: true, pointerId: 1, clientX: 333 })
    fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, clientX: 0 })
    expect(leftSlot()?.style.width).toBe('0px')
    fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, clientX: 200 })
    expect(leftSlot()?.style.width).toBe('220px')
    fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, clientX: 0 })
    expect(leftSlot()?.style.width).toBe('0px')

    fireEvent.pointerUp(window, { pointerId: 1, isPrimary: true, clientX: 0 })
    await waitFor(() => expect(storedLayout().slots.left).toMatchObject({ collapsed: true, size: 333 }))
    expect(screen.queryByRole('separator', { name: 'Resize sidebar' })).not.toBeInTheDocument()

    await user.click(icon('Expand left panel'))
    expect(leftSlot()?.style.width).toBe('333px')
    expect(screen.getByText('notes content')).toBeVisible()
  })

  it('restores the default width on a double click', async () => {
    window.innerWidth = 1440
    setStoredLayout(rawLayoutReducer(defaultLayout([]), { type: 'resize', slot: 'left', size: 333 }, TEST_PANEL_METAS))
    render(<Harness />)
    expect(leftSlot()?.style.width).toBe('333px')

    fireEvent.doubleClick(screen.getByRole('separator', { name: 'Resize sidebar' }))
    await waitFor(() => expect(leftSlot()?.style.width).toBe('300px'))
    expect(storedLayout().slots.left.size).toBeNull()
  })

  it('resizes with the arrow keys, Home/End and Enter to collapse', async () => {
    window.innerWidth = 1920
    render(<Harness />)
    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })
    divider.focus()

    fireEvent.keyDown(divider, { key: 'ArrowRight' })
    await waitFor(() => expect(leftSlot()?.style.width).toBe('316px'))
    expect(divider).toHaveAttribute('aria-valuenow', '316')

    fireEvent.keyDown(divider, { key: 'ArrowLeft' })
    await waitFor(() => expect(leftSlot()?.style.width).toBe('300px'))

    fireEvent.keyDown(divider, { key: 'Home' })
    await waitFor(() => expect(leftSlot()?.style.width).toBe('220px'))

    fireEvent.keyDown(divider, { key: 'End' })
    await waitFor(() => expect(leftSlot()?.style.width).toBe('912px'))

    fireEvent.keyDown(divider, { key: 'Enter' })
    await waitFor(() =>
      expect(within(rail('Left panels')).getByRole('button', { name: 'Expand left panel' })).toBeInTheDocument(),
    )
    expect(screen.queryByRole('separator', { name: 'Resize sidebar' })).not.toBeInTheDocument()
  })

  it('keeps the previewed size when a pointer drag is cancelled', async () => {
    window.innerWidth = 1440
    render(<Harness />)
    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })
    fireEvent.pointerDown(divider, { button: 0, isPrimary: true, pointerId: 1, clientX: 300 })
    fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, clientX: 360 })
    expect(leftSlot()?.style.width).toBe('360px')

    fireEvent.pointerCancel(window, { pointerId: 1, isPrimary: true })
    await waitFor(() => expect(storedLayout().slots.left.size).toBe(360))
    expect(leftSlot()?.style.width).toBe('360px')

    fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, clientX: 420 })
    expect(storedLayout().slots.left.size).toBe(360)
  })
})
