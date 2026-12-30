import { createRef, useRef, type ReactNode, type RefObject } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NoteHighlight, NoteHighlightAnchorUpdate } from '../../services/api/types'
import { NoteHighlightLayer, type NoteHighlightLayerHandle } from './NoteHighlightLayer'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
const { captureError } = vi.hoisted(() => ({ captureError: vi.fn() }))
vi.mock('../../lib/errors', () => ({ captureError }))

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
const RECT = new DOMRect(10, 10, 80, 20)

function highlight(overrides: Partial<NoteHighlight> = {}): NoteHighlight {
  return {
    id: 'h1',
    color: 'yellow',
    quote: 'Hello',
    start: 0,
    prefix: '',
    suffix: '',
    created_at: '2026-12-19T00:00:00Z',
    ...overrides,
  }
}

function Harness({
  editable,
  highlights,
  layerRef,
  onRecolor = vi.fn(),
  onDelete = vi.fn(),
  onAnchorChange = vi.fn(),
  onUnlocatableChange = vi.fn(),
  children,
}: {
  editable: boolean
  highlights: NoteHighlight[]
  layerRef?: RefObject<NoteHighlightLayerHandle>
  onRecolor?: (highlightId: string, color: NoteHighlight['color']) => Promise<void>
  onDelete?: (highlightId: string) => Promise<void>
  onAnchorChange?: (updates: NoteHighlightAnchorUpdate[]) => Promise<void> | void
  onUnlocatableChange?: (highlightIds: string[]) => void
  children?: ReactNode
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  return (
    <div ref={scrollerRef}>
      <div ref={rootRef} className={editable ? 'tiptap' : undefined} tabIndex={editable ? 0 : undefined}>
        {children ?? (
          <>
            <p>Hello world</p>
            <p>Second line</p>
          </>
        )}
      </div>
      <NoteHighlightLayer
        ref={layerRef}
        scrollerRef={scrollerRef}
        rootRef={rootRef}
        taskId="task-1"
        editable={editable}
        highlights={highlights}
        onRecolor={onRecolor}
        onDelete={onDelete}
        onAnchorChange={onAnchorChange}
        onUnlocatableChange={onUnlocatableChange}
      />
    </div>
  )
}

function clickText(text: HTMLElement, init: MouseEventInit = {}) {
  fireEvent.mouseDown(text, { clientX: 20, clientY: 20, ...init })
  fireEvent.click(text, { clientX: 20, clientY: 20, ...init })
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  registry.clear()
  vi.stubGlobal('CSS', { highlights: registry })
  vi.stubGlobal('Highlight', TestHighlight)
  Range.prototype.getClientRects = () => [RECT] as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => RECT
})

afterEach(() => {
  registry.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('NoteHighlightLayer', () => {
  it.each([false, true])('paints highlights with CSS Custom Highlight names (editable=%s)', async (editable) => {
    render(
      <Harness
        editable={editable}
        highlights={[highlight(), highlight({ id: 'h2', color: 'purple', quote: 'Second', start: 12 })]}
      />,
    )

    expect(registry.get('note-highlight-yellow')?.ranges.map((range) => range.toString())).toEqual(['Hello'])
    expect(registry.get('note-highlight-yellow')?.priority).toBe(-1)
    expect(registry.get('note-highlight-purple')?.ranges.map((range) => range.toString())).toEqual(['Second'])
    expect([...registry.keys()].sort()).toEqual(['note-highlight-purple', 'note-highlight-yellow'])
  })

  it('resolves eraser hits from the live painted range after inserting text before a duplicated quote', async () => {
    const layerRef = createRef<NoteHighlightLayerHandle>()
    render(
      <Harness editable={false} layerRef={layerRef} highlights={[highlight({ quote: 'Hello', start: 12 })]}>
        <p>Hello world Hello again</p>
      </Harness>,
    )
    expect(registry.get('note-highlight-yellow')?.ranges[0].toString()).toBe('Hello')

    const text = screen.getByText('Hello world Hello again').firstChild as Text
    await act(async () => {
      text.insertData(0, '0123456789 ')
    })
    const secondHello = text.data.lastIndexOf('Hello')
    const selection = document.createRange()
    selection.setStart(text, secondHello)
    selection.setEnd(text, secondHello + 'Hello'.length)
    expect(layerRef.current?.overlappingHighlightIds([selection])).toEqual(['h1'])
    const unrelated = document.createRange()
    unrelated.setStart(text, 0)
    unrelated.setEnd(text, 1)
    expect(layerRef.current?.overlappingHighlightIds([unrelated])).toEqual([])
    expect(layerRef.current?.overlappingHighlightIds([unrelated, selection])).toEqual(['h1'])
    selection.collapse(true)
    expect(layerRef.current?.overlappingHighlightIds([selection])).toEqual([])
  })

  it('reuses a live range spanning blocks after inserting text before a duplicated quote', async () => {
    render(
      <Harness editable={false} highlights={[highlight({ quote: 'First\nSecond', start: 13 })]}>
        <p>First</p>
        <p>Second</p>
        <p>First</p>
        <p>Second</p>
      </Harness>,
    )
    const targetText = screen.getAllByText('First')[1].firstChild as Text
    const painted = registry.get('note-highlight-yellow')?.ranges[0]
    expect(painted?.toString()).toBe('FirstSecond')
    expect(painted?.startContainer).toBe(targetText)

    const firstText = screen.getAllByText('First')[0].firstChild as Text
    await act(async () => {
      firstText.insertData(0, '0123456789abcd')
      await vi.advanceTimersByTimeAsync(500)
    })
    const range = registry.get('note-highlight-yellow')?.ranges[0]
    expect(range?.toString()).toBe('FirstSecond')
    expect(range?.startContainer).toBe(targetText)
    expect(range?.startOffset).toBe(0)
  })

  it('reuses the live range when a highlight is recolored after inserting text before a duplicated quote', async () => {
    const renderHighlight = (color: NoteHighlight['color']) => (
      <Harness editable={false} highlights={[highlight({ color, quote: 'Hello', start: 12 })]}>
        <p>Hello world Hello again</p>
      </Harness>
    )
    const { rerender } = render(renderHighlight('yellow'))
    const text = screen.getByText('Hello world Hello again').firstChild as Text
    await act(async () => {
      text.insertData(0, '0123456789abcd')
    })

    await act(async () => {
      rerender(renderHighlight('green'))
    })
    const painted = registry.get('note-highlight-green')?.ranges[0]
    expect(registry.has('note-highlight-yellow')).toBe(false)
    expect(painted?.toString()).toBe('Hello')
    expect(painted?.startOffset).toBe(text.data.lastIndexOf('Hello'))
  })

  it.each([
    [false, 500],
    [true, 1600],
  ])('relocates a highlight after text is inserted before it (editable=%s)', async (editable, delay) => {
    render(<Harness editable={editable} highlights={[highlight({ quote: 'world', start: 6 })]} />)
    expect(registry.get('note-highlight-yellow')?.ranges[0].toString()).toBe('world')

    const text = screen.getByText('Hello world').firstChild as Text
    await act(async () => {
      text.data = 'Inserted Hello world'
      await vi.advanceTimersByTimeAsync(delay)
    })

    const range = registry.get('note-highlight-yellow')?.ranges[0]
    expect(range?.toString()).toBe('world')
    expect(range?.startOffset).toBe(15)
  })

  it('paints nothing for a missing quote and keeps the stored data untouched', () => {
    const onDelete = vi.fn()
    render(
      <Harness
        editable={false}
        highlights={[highlight(), highlight({ id: 'h2', color: 'blue', quote: 'Not in the note', start: 4 })]}
        onDelete={onDelete}
      />,
    )

    expect(registry.get('note-highlight-yellow')?.ranges.map((range) => range.toString())).toEqual(['Hello'])
    expect(registry.has('note-highlight-blue')).toBe(false)
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('opens the popover for a note highlight and gives knowledge terms and study anchors priority', async () => {
    const onRecolor = vi.fn(async () => undefined)
    const onDelete = vi.fn(async () => undefined)
    render(
      <Harness
        editable={false}
        highlights={[highlight({ quote: 'Hello world', start: 0 })]}
        onRecolor={onRecolor}
        onDelete={onDelete}
      />,
    )
    const paragraph = screen.getByText('Hello world')
    const range = document.createRange()
    range.setStart(paragraph.firstChild as Text, 0)
    range.setEnd(paragraph.firstChild as Text, 5)

    registry.set('knowledge-term', new TestHighlight(range))
    clickText(paragraph)
    expect(screen.queryByRole('dialog', { name: 'Note highlight' })).not.toBeInTheDocument()

    registry.delete('knowledge-term')
    registry.set('study-anchor-abc', new TestHighlight(range))
    clickText(paragraph)
    expect(screen.queryByRole('dialog', { name: 'Note highlight' })).not.toBeInTheDocument()

    registry.delete('study-anchor-abc')
    clickText(paragraph)
    expect(await screen.findByRole('dialog', { name: 'Note highlight' })).toBeInTheDocument()
  })

  it('supports keyboard navigation in the popover, shows write errors and deletes', async () => {
    const onRecolor = vi.fn(async () => {
      throw new Error('Failed to update highlight')
    })
    const onDelete = vi.fn(async () => undefined)
    render(
      <Harness
        editable={false}
        highlights={[highlight({ quote: 'Hello world', start: 0 })]}
        onRecolor={onRecolor}
        onDelete={onDelete}
      />,
    )
    const paragraph = screen.getByText('Hello world')
    clickText(paragraph)

    const dialog = await screen.findByRole('dialog', { name: 'Note highlight' })
    const yellow = within(dialog).getByRole('button', { name: 'Yellow highlight' })
    const green = within(dialog).getByRole('button', { name: 'Green highlight' })
    expect(yellow).toHaveAttribute('aria-pressed', 'true')
    expect(registry.get('knowledge-term')).toBeUndefined()
    await waitFor(() => expect(document.activeElement).toBe(yellow))

    fireEvent.keyDown(yellow, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(green)

    fireEvent.click(green)
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('Failed to update highlight'))
    expect(onRecolor).toHaveBeenCalledWith('h1', 'green')
    expect(dialog).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove highlight' }))
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith('h1'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('keeps focus and ignores repeat picks while a recolor is pending', async () => {
    let rejectRecolor!: (failure: unknown) => void
    const onRecolor = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRecolor = reject
        }),
    )
    render(
      <Harness editable={false} highlights={[highlight({ quote: 'Hello world', start: 0 })]} onRecolor={onRecolor} />,
    )
    clickText(screen.getByText('Hello world'))

    const dialog = await screen.findByRole('dialog', { name: 'Note highlight' })
    const green = within(dialog).getByRole('button', { name: 'Green highlight' })
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Yellow highlight' })),
    )
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(green)

    fireEvent.click(green)
    expect(onRecolor).toHaveBeenCalledTimes(1)
    expect(green).toHaveAttribute('aria-disabled', 'true')
    expect(green).not.toBeDisabled()
    expect(document.activeElement).toBe(green)
    fireEvent.click(green)
    expect(onRecolor).toHaveBeenCalledTimes(1)

    await act(async () => {
      rejectRecolor(new Error('Failed to update highlight'))
      await Promise.resolve()
    })
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('Failed to update highlight'))
    expect(document.activeElement).toBe(green)
  })

  it('replaces an overlapping painted color when the list swaps to the new highlight', async () => {
    const old = highlight({ id: 'old', color: 'yellow', quote: 'Hello', start: 0 })
    const replacement = highlight({ id: 'new', color: 'blue', quote: 'Hello', start: 0 })
    const renderHighlight = (item: NoteHighlight) => <Harness editable={false} highlights={[item]} />
    const { rerender } = render(renderHighlight(old))
    expect(registry.get('note-highlight-yellow')?.ranges.map((range) => range.toString())).toEqual(['Hello'])

    rerender(renderHighlight(replacement))

    expect(registry.has('note-highlight-yellow')).toBe(false)
    expect(registry.get('note-highlight-blue')?.ranges.map((range) => range.toString())).toEqual(['Hello'])
  })

  it('uses stored context over a closer stale start when a duplicated quote reloads', async () => {
    const onAnchorChange = vi.fn()
    render(
      <Harness
        editable={false}
        onAnchorChange={onAnchorChange}
        highlights={[
          highlight({
            quote: 'target',
            start: 14,
            prefix: 'alpha two ',
            suffix: ' tail',
          }),
        ]}
      >
        <p>alpha one target tail</p>
        <p>alpha two target tail</p>
      </Harness>,
    )

    const painted = registry.get('note-highlight-yellow')?.ranges[0]
    expect(painted?.toString()).toBe('target')
    expect(painted?.startContainer).toBe(screen.getAllByText('alpha two target tail')[0].firstChild)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(onAnchorChange).toHaveBeenCalledWith([
      { id: 'h1', start: 32, prefix: 'alpha one target tail\nalpha two ', suffix: ' tail' },
    ])
  })

  it('writes back the relocated start after an edit shifts the live range', async () => {
    const onAnchorChange = vi.fn()
    render(
      <Harness
        editable={false}
        onAnchorChange={onAnchorChange}
        highlights={[highlight({ quote: 'world', start: 6 })]}
      />,
    )
    const text = screen.getByText('Hello world').firstChild as Text
    await act(async () => {
      text.data = 'Inserted Hello world'
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(registry.get('note-highlight-yellow')?.ranges[0].startOffset).toBe(15)
    expect(onAnchorChange).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(onAnchorChange).toHaveBeenCalledWith([
      { id: 'h1', start: 15, prefix: 'Inserted Hello ', suffix: '\nSecond line' },
    ])
  })

  it('skips an in-flight start and sends the next batch after the response', async () => {
    let resolveFirst!: () => void
    const onAnchorChange = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockResolvedValue(undefined)
    const stale = () => highlight({ quote: 'world', start: 12 })
    const { rerender } = render(<Harness editable={false} onAnchorChange={onAnchorChange} highlights={[stale()]} />)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(onAnchorChange).toHaveBeenCalledTimes(1)
    expect(onAnchorChange.mock.calls[0][0]).toEqual([{ id: 'h1', start: 6, prefix: 'Hello ', suffix: '\nSecond line' }])

    rerender(<Harness editable={false} onAnchorChange={onAnchorChange} highlights={[stale()]} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(onAnchorChange).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFirst()
      await Promise.resolve()
      await Promise.resolve()
    })
    rerender(
      <Harness
        editable={false}
        onAnchorChange={onAnchorChange}
        highlights={[highlight({ quote: 'world', start: 11 })]}
      />,
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(onAnchorChange).toHaveBeenCalledTimes(2)
  })

  it('batches 20 relocated anchors into one request while it is in flight', async () => {
    const onAnchorChange = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 1500)
        }),
    )
    const words = Array.from({ length: 20 }, (_, index) => `w${String(index).padStart(2, '0')}`)
    const highlights = words.map((word, index) =>
      highlight({
        id: `h${index}`,
        color: index % 2 ? 'blue' : 'yellow',
        quote: word,
        start: 500 + index,
      }),
    )
    render(
      <Harness editable={false} onAnchorChange={onAnchorChange} highlights={highlights}>
        <p>{words.join(' ')}</p>
      </Harness>,
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })

    expect(onAnchorChange).toHaveBeenCalledTimes(1)
    expect(onAnchorChange.mock.calls[0][0]).toHaveLength(20)
  })

  it('logs a failed anchor batch and retries it once after backoff', async () => {
    const onAnchorChange = vi.fn().mockRejectedValue(new Error('503'))
    render(
      <Harness
        editable={false}
        onAnchorChange={onAnchorChange}
        highlights={[highlight({ quote: 'world', start: 12 })]}
      />,
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(onAnchorChange).toHaveBeenCalledTimes(1)
    expect(captureError).toHaveBeenCalledWith(expect.any(Error), 'note-highlight-anchor')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(onAnchorChange).toHaveBeenCalledTimes(2)
    expect(captureError).toHaveBeenCalledTimes(2)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(onAnchorChange).toHaveBeenCalledTimes(2)
  })

  it('reports highlights whose quotes cannot be located', () => {
    const onUnlocatableChange = vi.fn()
    render(
      <Harness
        editable={false}
        onUnlocatableChange={onUnlocatableChange}
        highlights={[highlight(), highlight({ id: 'h2', color: 'blue', quote: 'Not in the note', start: 4 })]}
      />,
    )

    expect(onUnlocatableChange).toHaveBeenLastCalledWith(['h2'])
  })

  it('opens the popover on modifier-click in editing mode while plain clicks only place the cursor', async () => {
    render(<Harness editable highlights={[highlight({ quote: 'Hello world', start: 0 })]} />)
    const paragraph = screen.getByText('Hello world')

    clickText(paragraph)
    expect(screen.queryByRole('dialog', { name: 'Note highlight' })).not.toBeInTheDocument()

    clickText(paragraph, { ctrlKey: true })
    expect(await screen.findByRole('dialog', { name: 'Note highlight' })).toBeInTheDocument()
  })

  it.each(['escape', 'close-button', 'outside'] as const)(
    'restores focus after closing the popover via %s',
    async (method) => {
      render(<Harness editable={false} highlights={[highlight({ quote: 'Hello world', start: 0 })]} />)
      const root = screen.getByText('Hello world').closest('div') as HTMLElement
      const focusTarget = document.createElement('button')
      focusTarget.textContent = 'Focus target'
      root.prepend(focusTarget)
      focusTarget.focus()
      expect(document.activeElement).toBe(focusTarget)

      clickText(screen.getByText('Hello world'))
      const dialog = await screen.findByRole('dialog', { name: 'Note highlight' })
      await waitFor(() =>
        expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Yellow highlight' })),
      )
      if (method === 'escape') {
        fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
      } else if (method === 'close-button') {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
      } else {
        fireEvent.pointerDown(document.body)
      }
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(document.activeElement).toBe(focusTarget)
    },
  )
})
