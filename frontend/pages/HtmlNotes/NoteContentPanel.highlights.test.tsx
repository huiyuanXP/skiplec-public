import { testChineseErrors, translateWithKeyLabels } from '@/test/localeI18n'
import { createRef } from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/core'
import type { TiptapEditorRef } from '../../components/TiptapEditor'
import type { NoteHighlight } from '../../services/api/types'
import { NotificationContainer, NotificationProvider } from '../../components/NotificationSystem'
import { NoteContentPanel } from './NoteContentPanel'
import { renderSlotTree } from '../../test/slotHarness'
import '../../test/pointerEvent'

vi.mock('@panzoom/panzoom', () => ({ default: vi.fn(() => ({ destroy: vi.fn(), zoomWithWheel: vi.fn() })) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translateWithKeyLabels }) }))

const { api } = vi.hoisted(() => ({
  api: {
    listNoteHighlights: vi.fn(),
    createNoteHighlight: vi.fn(),
    updateNoteHighlight: vi.fn(),
    updateNoteHighlightAnchors: vi.fn(),
    deleteNoteHighlights: vi.fn(),
    undoNoteHighlights: vi.fn(),
    matchKnowledgeText: vi.fn(),
    createKnowledgePoint: vi.fn(),
    listCourses: vi.fn(async () => []),
  },
}))
vi.mock('../../services/api', async () => {
  const client = await vi.importActual<typeof import('../../services/api/client')>('../../services/api/client')
  return {
    API_BASE_URL: '/api',
    ApiError: client.ApiError,
    authFetch: client.authFetch,
    getAuthHeaders: client.getAuthHeaders,
    apiService: api,
  }
})
vi.mock('../../components/AuthImage', () => ({
  AuthImage: ({ onAuthError: _onAuthError, ...props }: Record<string, unknown>) => <img {...props} />,
}))
vi.mock('./GeneratingNotePanel', () => ({ GeneratingNotePanel: () => null }))
vi.mock('../../components/MarkdownRenderer', () => {
  const longStart = 'a'.repeat(1100)
  const longEnd = 'e'.repeat(1000)
  return {
    MarkdownRenderer: ({ content }: { content: string }) =>
      content === 'table' ? (
        <div>
          <table>
            <tbody>
              <tr>
                <td data-cell="r1a">R1A</td>
                <td data-cell="r1b">R1B</td>
                <td data-cell="span" rowSpan={2}>
                  SPANC
                </td>
              </tr>
              <tr>
                <td data-cell="r2a">R2A</td>
                <td data-cell="r2b">R2B</td>
              </tr>
            </tbody>
          </table>
        </div>
      ) : content === 'clipped-table' ? (
        <div style={{ overflowX: 'auto' }}>
          <table>
            <tbody>
              <tr>
                <td rowSpan={2}>
                  <strong>head</strong>tail
                  <br />
                  lower
                </td>
                <td>two</td>
                <td>three</td>
                <td rowSpan={2}>
                  upper
                  <br />
                  <strong>start</strong>end
                </td>
              </tr>
              <tr>
                <td>four</td>
                <td>five</td>
              </tr>
            </tbody>
          </table>
        </div>
      ) : content === 'long-table' ? (
        <div>
          <table>
            <tbody>
              <tr>
                <td>R1A</td>
                <td>R1B</td>
                <td data-cell="long-end" rowSpan={2}>
                  {longEnd}
                </td>
              </tr>
              <tr>
                <td data-cell="long-start">{longStart}</td>
                <td data-cell="long-mid">mid</td>
              </tr>
            </tbody>
          </table>
        </div>
      ) : (
        <div>
          <p>Entropy counts microstates.</p>
          <p>Last paragraph.</p>
        </div>
      ),
  }
})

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
const RECT = new DOMRect(10, 10, 120, 20)
const NOTE = ['# Lecture', '', 'Entropy counts microstates.', '', 'Last paragraph.'].join('\n')

function highlight(overrides: Partial<NoteHighlight> = {}): NoteHighlight {
  return {
    id: 'h1',
    color: 'yellow',
    quote: 'Entropy counts',
    start: 0,
    prefix: '',
    suffix: ' microstates.\nLast paragraph.',
    created_at: '2026-12-19T00:00:00Z',
    ...overrides,
  }
}

function createResponse(created: NoteHighlight, highlights: NoteHighlight[] = [created], replacedIds: string[] = []) {
  return { highlight: created, highlights, replaced_ids: replacedIds, undo_group_id: 'add' }
}

async function undoFromToast(title: string, quote: string, groupId: string, restored: NoteHighlight[]) {
  api.undoNoteHighlights.mockResolvedValueOnce({ highlights: restored, undone: true })
  const heading = await screen.findByRole('heading', { name: title })
  expect(heading.parentElement).toHaveTextContent(quote)
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
  await waitFor(() => expect(api.undoNoteHighlights).toHaveBeenLastCalledWith('task-1', groupId))
}

function renderNote({
  taskId = 'task-1',
  editable = true,
  content = NOTE,
  onNoteContentDataChange = vi.fn(),
  toolbarHost,
}: {
  taskId?: string
  editable?: boolean
  content?: string
  onNoteContentDataChange?: ReturnType<typeof vi.fn>
  toolbarHost?: HTMLElement | null
} = {}) {
  const editorRef = createRef<TiptapEditorRef>()
  const props = {
    selectedNote: {
      id: `${taskId}-note.md`,
      title: 'Test',
      htmlContent: '',
      chats: [],
      createdAt: new Date(),
      hasRecording: false,
      hasSlides: false,
      hasSubtitle: false,
      isExpanded: true,
      taskId,
      fileName: 'note.md',
      noteType: 'markdown' as const,
    },
    selectedNoteId: `${taskId}-note.md`,
    selectedGeneratingNote: undefined,
    selectedGeneratingNoteId: null,
    noteContentData: { task_id: taskId, format: 'markdown', content, version: 7, updated_at: null },
    loadingNoteContent: false,
    noteContentError: null,
    isNoteEditEnabled: editable,
    imageDescriptions: { slides: null, frames: null },
    retrySelection: null,
    defaultModel: '',
    provider: 'openai',
    iframeRef: { current: null },
    tiptapEditorRef: editorRef,
    onRetryModelSelect: vi.fn(),
    onRetryStage: vi.fn(),
    onFailedImagesUpdate: vi.fn(),
    onSkipFailedAndGenerate: vi.fn(),
    onEditorTextSelect: vi.fn(),
    onNoteContentDataChange,
    onClearMarkdownCache: vi.fn(),
    onAddToChat: vi.fn(),
    onRetryLoadNoteContent: vi.fn(),
    pdfEntries: [],
    mineruBlocks: [],
    onMineruBlockHover: vi.fn(),
    onMineruBlockClick: vi.fn(),
    toolbarHost,
  }
  const utils = renderSlotTree((slotProps) => (
    <NotificationProvider>
      <NoteContentPanel
        {...props}
        renderSlot={slotProps.renderSlot}
        openPanel={vi.fn()}
        isPanelVisible={() => false}
        setUrlNode={vi.fn()}
        mobilePanel={null}
      />
      <NotificationContainer />
    </NotificationProvider>
  ))
  return { ...utils, editorRef, onNoteContentDataChange }
}

function proseEditor(container: HTMLElement): Editor {
  return (container.querySelector('.tiptap') as unknown as { editor: Editor }).editor
}

function selectEditorText(editor: Editor, text: string): void {
  let from = -1
  editor.state.doc.descendants((node, pos) => {
    if (from < 0 && node.isText && node.text?.includes(text)) from = pos + (node.text?.indexOf(text) ?? 0)
    return from < 0
  })
  act(() => {
    editor.commands.setTextSelection({ from, to: from + text.length })
  })
  const root = editor.view.dom
  fireEvent.pointerDown(root, { button: 0 })
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode()
  while (node && !node.textContent?.includes(text)) node = walker.nextNode()
  if (node?.textContent) {
    const start = node.textContent.indexOf(text)
    const range = document.createRange()
    range.setStart(node, start)
    range.setEnd(node, start + text.length)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    fireEvent.pointerUp(root, { button: 0 })
    fireEvent.mouseUp(root)
  }
}

function selectDom(element: Element, text: string): void {
  const node = element.firstChild as Text
  const start = node.data.indexOf(text)
  const range = document.createRange()
  range.setStart(node, start)
  range.setEnd(node, start + text.length)
  window.getSelection()?.removeAllRanges()
  window.getSelection()?.addRange(range)
  fireEvent(document, new Event('selectionchange'))
}

/** Escape as the browser delivers it to a focused editor; ProseMirror reads `keyCode`. */
function escapeFrom(element: Element): void {
  fireEvent.keyDown(element, { key: 'Escape', keyCode: 27 })
}

/** A press that stays put and ends with `text` selected, as a double click leaves it. */
function pressSelect(element: Element, text: string): void {
  fireEvent.pointerDown(element, { button: 0 })
  selectDom(element, text)
  fireEvent.pointerUp(element, { button: 0 })
  fireEvent.mouseUp(element)
}

const AREA = new DOMRect(0, 0, 1000, 1000)

/**
 * jsdom lays nothing out: every element under the note's scroller fills one large box, and the caret
 * found at a pointer position is the one registered for its x coordinate.
 */
function layOut(body: HTMLElement) {
  const surface = body.closest<HTMLElement>('div.overflow-auto') as HTMLElement
  for (const element of [surface, ...surface.querySelectorAll<HTMLElement>('*')]) {
    element.getBoundingClientRect = () => AREA
  }
  Object.defineProperty(surface, 'clientWidth', { configurable: true, value: AREA.width })
  Object.defineProperty(surface, 'clientHeight', { configurable: true, value: AREA.height })
  const carets = new Map<number, { offsetNode: Node; offset: number }>()
  Object.defineProperty(document, 'caretPositionFromPoint', {
    configurable: true,
    value: (x: number) => carets.get(x) ?? null,
  })
  return {
    /** Puts the caret `offset` characters into `element`'s text at x, and returns that point. */
    at(x: number, element: Element, offset: number) {
      const node = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode() as Text
      carets.set(x, { offsetNode: node, offset })
      // The primary button is held until a release says otherwise.
      return { clientX: x, clientY: 10, buttons: 1 }
    },
  }
}

function layOutClippedTable(left: boolean) {
  const table = screen.getByRole('table') as HTMLTableElement
  const box = table.parentElement as HTMLElement
  const layout = layOut(box)
  box.getBoundingClientRect = () => new DOMRect(100, 140, 200, 74)
  Object.defineProperties(box, { clientWidth: { value: 200 }, scrollWidth: { value: 380 } })
  const [first, second] = table.rows
  first.getBoundingClientRect = () => new DOMRect(10, 140, 380, 37)
  second.getBoundingClientRect = () => new DOMRect(10, 177, 380, 37)
  first.cells[0].getBoundingClientRect = () => new DOMRect(10, 140, 100, 74)
  first.cells[3].getBoundingClientRect = () => new DOMRect(290, 140, 100, 74)
  first.cells[1].getBoundingClientRect = () => new DOMRect(110, 140, 90, 37)
  first.cells[2].getBoundingClientRect = () => new DOMRect(200, 140, 90, 37)
  second.cells[0].getBoundingClientRect = () => new DOMRect(110, 177, 90, 37)
  second.cells[1].getBoundingClientRect = () => new DOMRect(200, 177, 90, 37)
  const glyphs: Record<string, [number, number, number]> = {
    head: [30, 150, 30],
    tail: [60, 150, 32],
    lower: [30, 187, 40],
    two: [126, 150, 30],
    three: [234, 150, 40],
    four: [126, 187, 32],
    five: [234, 187, 32],
    upper: [306, 150, 40],
    start: [306, 187, 40],
    end: [346, 187, 24],
  }
  Range.prototype.getClientRects = function () {
    const [x, y, width] = glyphs[this.startContainer.textContent ?? ''] ?? [0, 0, 0]
    return [new DOMRect(x, y, width, 18)] as unknown as DOMRectList
  }
  const clientY = left ? 159 : 196
  const from = left ? layout.at(55, first.cells[0], 0) : layout.at(345, first.cells[3], 0)
  const to = left ? layout.at(273, first.cells[2], 'three'.length) : layout.at(127, second.cells[0], 0)
  return { box, from: { ...from, clientY }, to: { ...to, clientY } }
}

const painted = () => registry.get('note-tool-selection')?.ranges.map(String)

function press(target: Element, from: { clientX: number; clientY: number }) {
  fireEvent.pointerDown(target, { button: 0, ...from })
}

async function selectReadingText(text: string): Promise<HTMLElement> {
  const paragraph = screen.getByText('Entropy counts microstates.')
  const node = paragraph.firstChild as Text
  const start = node.data.indexOf(text)
  const range = document.createRange()
  range.setStart(node, start)
  range.setEnd(node, start + text.length)
  const selection = window.getSelection()
  if (!selection) throw new Error('window selection is unavailable')
  selection.removeAllRanges()
  selection.addRange(range)
  await act(async () => {
    fireEvent.mouseUp(paragraph)
  })
  return paragraph
}

function clickAt(element: HTMLElement, x = 20, y = 20) {
  fireEvent.mouseDown(element, { clientX: x, clientY: y })
  fireEvent.click(element, { clientX: x, clientY: y })
}

beforeEach(() => {
  vi.clearAllMocks()
  registry.clear()
  window.getSelection()?.removeAllRanges()
  vi.stubEnv('VITE_ENABLE_NOTE_EDIT', 'true')
  vi.stubGlobal('fetch', vi.fn())
  vi.stubGlobal('CSS', { highlights: registry })
  vi.stubGlobal('Highlight', TestHighlight)
  Range.prototype.getClientRects = () => [RECT] as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => RECT
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
      observe() {
        this.callback([{ isIntersecting: true }])
      }
      disconnect() {}
    },
  )
  api.listNoteHighlights.mockResolvedValue({ highlights: [] })
  api.matchKnowledgeText.mockResolvedValue({ point_count: 0, matches: [] })
})

afterEach(() => {
  registry.clear()
  window.getSelection()?.removeAllRanges()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('Note highlights in the note content panel', () => {
  it('creates a highlight from the editing selection toolbar without changing the note body', async () => {
    const created = highlight({ start: 8 })
    api.createNoteHighlight.mockResolvedValue(createResponse(created))
    const { container, editorRef, onNoteContentDataChange } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    const editor = proseEditor(container)
    const original = editor.getHTML()

    selectEditorText(editor, 'Entropy counts')
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    const colors = within(toolbar).getByRole('group', { name: 'Highlight colors' })
    expect(within(colors).getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual([
      'Highlight',
      'Yellow highlight',
      'Green highlight',
      'Blue highlight',
      'Pink highlight',
      'Purple highlight',
      'Eraser',
    ])
    fireEvent.click(within(colors).getByRole('button', { name: 'Yellow highlight' }))

    await waitFor(() =>
      expect(api.createNoteHighlight).toHaveBeenCalledWith(
        'task-1',
        expect.objectContaining({
          color: 'yellow',
          quote: 'Entropy counts',
          start: 8,
          prefix: 'Lecture\n',
        }),
      ),
    )
    await waitFor(() =>
      expect(registry.get('note-highlight-yellow')?.ranges.map((range) => range.toString())).toEqual([
        'Entropy counts',
      ]),
    )
    expect(editor.getHTML()).toBe(original)
    expect(onNoteContentDataChange).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Selection toolbar' })).not.toBeInTheDocument())
    vi.stubGlobal('scrollBy', vi.fn())
    editor.view.dom.focus()
    await act(async () => {
      fireEvent.keyDown(editor.view.dom, { key: 'z', ctrlKey: true })
    })
    expect(api.undoNoteHighlights).not.toHaveBeenCalled()
    await undoFromToast('Highlight added', 'Entropy counts', 'add', [])
    await waitFor(() => expect(registry.has('note-highlight-yellow')).toBe(false))
  })

  it('reports a failed highlight write in the editing toolbar and keeps the note and highlights unchanged', async () => {
    api.createNoteHighlight.mockRejectedValue(new Error('Storage unavailable'))
    const { container, editorRef, onNoteContentDataChange } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    const editor = proseEditor(container)
    const original = editor.getHTML()

    selectEditorText(editor, 'Entropy counts')
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Green highlight' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Storage unavailable')
    expect(api.createNoteHighlight).toHaveBeenCalledTimes(1)
    expect(registry.has('note-highlight-green')).toBe(false)
    expect(editor.getHTML()).toBe(original)
    expect(onNoteContentDataChange).not.toHaveBeenCalled()
  })

  it('shows Ask and Highlight in the reading selection toolbar and saves a highlight', async () => {
    const created = highlight({ color: 'blue' })
    api.createNoteHighlight.mockResolvedValue(createResponse(created))
    const userEventApi = userEvent.setup()
    const { onNoteContentDataChange } = renderNote({ editable: false })
    const paragraph = await selectReadingText('Entropy counts')

    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    expect(await within(toolbar).findByRole('button', { name: 'Ask Vibe' })).toBeInTheDocument()
    await userEventApi.click(within(toolbar).getByRole('button', { name: 'Blue highlight' }))

    await waitFor(() =>
      expect(api.createNoteHighlight).toHaveBeenCalledWith(
        'task-1',
        expect.objectContaining({
          color: 'blue',
          quote: 'Entropy counts',
          start: 0,
          prefix: '',
          suffix: ' microstates.\nLast paragraph.',
        }),
      ),
    )
    await waitFor(() =>
      expect(registry.get('note-highlight-blue')?.ranges.map((range) => range.toString())).toEqual(['Entropy counts']),
    )
    expect(paragraph.textContent).toBe('Entropy counts microstates.')
    expect(onNoteContentDataChange).not.toHaveBeenCalled()
  })

  it('reserves Ctrl+Z before the reading highlight save finishes and retries a failed undo', async () => {
    let finish!: (result: ReturnType<typeof createResponse>) => void
    api.createNoteHighlight.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    api.undoNoteHighlights
      .mockRejectedValueOnce(new Error('Network error'))
      .mockResolvedValueOnce({ highlights: [], undone: true })
    renderNote({ editable: false })
    await selectReadingText('Entropy counts')
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Yellow highlight' }))
    expect(api.createNoteHighlight).toHaveBeenCalledTimes(1)
    expect(fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true })).toBe(false)
    expect(api.undoNoteHighlights).not.toHaveBeenCalled()
    await act(async () => finish(createResponse(highlight())))
    expect(await screen.findByText(/Failed to undo the highlight change/)).toBeInTheDocument()
    expect(registry.has('note-highlight-yellow')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(registry.has('note-highlight-yellow')).toBe(false))
    expect(api.undoNoteHighlights.mock.calls).toEqual([
      ['task-1', 'add'],
      ['task-1', 'add'],
    ])
  })

  it('reports a failed highlight write in the reading selection toolbar', async () => {
    api.createNoteHighlight.mockRejectedValue(new Error('Storage unavailable'))
    renderNote({ editable: false })
    await selectReadingText('Entropy counts')
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Pink highlight' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Storage unavailable')
    expect(registry.has('note-highlight-pink')).toBe(false)
    expect(screen.getByText('Entropy counts microstates.')).toBeInTheDocument()
  })

  it('recolors and deletes an existing highlight from its popover', async () => {
    const stored = highlight()
    const green = { ...stored, color: 'green' }
    api.updateNoteHighlight.mockResolvedValue({ highlight: green, highlights: [green], undo_group_id: 'color' })
    api.listNoteHighlights.mockResolvedValue({ highlights: [stored] })
    api.deleteNoteHighlights.mockResolvedValue({ highlights: [], undo_group_id: 'remove' })
    const { onNoteContentDataChange } = renderNote({ editable: false })

    const paragraph = screen.getByText('Entropy counts microstates.')
    await waitFor(() =>
      expect(registry.get('note-highlight-yellow')?.ranges.map((range) => range.toString())).toEqual([
        'Entropy counts',
      ]),
    )

    clickAt(paragraph)
    const dialog = await screen.findByRole('dialog', { name: 'Note highlight' })
    const yellow = within(dialog).getByRole('button', { name: 'Yellow highlight' })
    expect(yellow).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Green highlight' }))
    await waitFor(() => expect(api.updateNoteHighlight).toHaveBeenCalledWith('task-1', 'h1', { color: 'green' }))
    await waitFor(() => {
      expect(registry.has('note-highlight-yellow')).toBe(false)
      expect(registry.get('note-highlight-green')?.ranges.map((range) => range.toString())).toEqual(['Entropy counts'])
    })
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Green highlight' })).toHaveAttribute('aria-pressed', 'true'),
    )

    await undoFromToast('Highlight recolored', stored.quote, 'color', [stored])
    await waitFor(() => expect(registry.has('note-highlight-yellow')).toBe(true))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove highlight' }))
    await waitFor(() => expect(api.deleteNoteHighlights).toHaveBeenCalledWith('task-1', ['h1']))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(registry.size).toBe(0))
    expect(onNoteContentDataChange).not.toHaveBeenCalled()
    await undoFromToast('Highlight removed', stored.quote, 'remove', [stored])
    await waitFor(() => expect(registry.has('note-highlight-yellow')).toBe(true))
  })

  it('erases a highlight from an editing selection that touches only part of it', async () => {
    const stored = highlight({ start: 8 })
    api.listNoteHighlights.mockResolvedValue({ highlights: [stored] })
    api.deleteNoteHighlights.mockResolvedValue({ highlights: [], undo_group_id: 'remove' })
    const { container, editorRef, onNoteContentDataChange } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    const editor = proseEditor(container)
    const original = editor.getHTML()
    await waitFor(() =>
      expect(registry.get('note-highlight-yellow')?.ranges.map((range) => range.toString())).toEqual([
        'Entropy counts',
      ]),
    )

    selectEditorText(editor, 'counts')
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    const eraser = within(toolbar).getByRole('button', { name: 'Eraser' })
    expect(eraser.querySelector('svg')).toBeInTheDocument()
    fireEvent.click(eraser)

    await waitFor(() => expect(api.deleteNoteHighlights).toHaveBeenCalledWith('task-1', ['h1']))
    await waitFor(() => expect(registry.size).toBe(0))
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Selection toolbar' })).not.toBeInTheDocument())
    expect(editor.getHTML()).toBe(original)
    expect(onNoteContentDataChange).not.toHaveBeenCalled()
  })

  it('erases overlapping highlights from a reading selection and removes only those highlights', async () => {
    const alpha = highlight({ quote: 'Entropy counts', start: 0 })
    const beta = highlight({ id: 'h2', color: 'blue', quote: 'Last paragraph', start: 30 })
    api.listNoteHighlights.mockResolvedValue({ highlights: [alpha, beta] })
    api.deleteNoteHighlights.mockResolvedValue({ highlights: [beta], undo_group_id: 'remove' })
    const { onNoteContentDataChange } = renderNote({ editable: false })
    await waitFor(() =>
      expect(registry.get('note-highlight-yellow')?.ranges.map((range) => range.toString())).toEqual([
        'Entropy counts',
      ]),
    )

    await selectReadingText('counts')
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Eraser' }))

    await waitFor(() => expect(api.deleteNoteHighlights).toHaveBeenCalledWith('task-1', ['h1']))
    await waitFor(() => expect(registry.has('note-highlight-yellow')).toBe(false))
    expect(registry.get('note-highlight-blue')?.ranges.map((range) => range.toString())).toEqual(['Last paragraph'])
    expect(screen.getByText('Entropy counts microstates.')).toBeInTheDocument()
    expect(onNoteContentDataChange).not.toHaveBeenCalled()
  })

  it('erases both segments in one request and restores the whole group', async () => {
    const first = highlight({
      id: 'h1',
      quote: 'Entropy',
      start: 0,
      suffix: ' counts microstates.\nLast paragraph.',
      group_id: 'g1',
    })
    const second = highlight({ id: 'h2', quote: 'counts', start: 8, prefix: 'Entropy ', group_id: 'g1' })
    api.listNoteHighlights.mockResolvedValue({ highlights: [first, second] })
    api.deleteNoteHighlights.mockResolvedValue({ highlights: [], undo_group_id: 'remove' })
    renderNote({ editable: false })
    await waitFor(() => expect(registry.get('note-highlight-yellow')?.ranges).toHaveLength(2))

    await selectReadingText('Entropy counts')
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Eraser' }))

    await waitFor(() => expect(api.deleteNoteHighlights).toHaveBeenCalledTimes(1))
    expect(api.deleteNoteHighlights).toHaveBeenCalledWith('task-1', ['h1', 'h2'])
    await waitFor(() => expect(registry.has('note-highlight-yellow')).toBe(false))
    await undoFromToast('Highlight removed', 'Entropy counts', 'remove', [first, second])
    await waitFor(() => expect(registry.get('note-highlight-yellow')?.ranges).toHaveLength(2))
  })

  it('reports a failed erase and keeps the highlight and note body', async () => {
    const stored = highlight()
    api.listNoteHighlights.mockResolvedValue({ highlights: [stored] })
    api.deleteNoteHighlights.mockRejectedValue(new Error('Storage unavailable'))
    const { onNoteContentDataChange } = renderNote({ editable: false })
    await waitFor(() =>
      expect(registry.get('note-highlight-yellow')?.ranges.map((range) => range.toString())).toEqual([
        'Entropy counts',
      ]),
    )

    await selectReadingText('counts')
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Eraser' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Storage unavailable')
    expect(registry.get('note-highlight-yellow')?.ranges.map((range) => range.toString())).toEqual(['Entropy counts'])
    expect(screen.getByText('Entropy counts microstates.')).toBeInTheDocument()
    expect(onNoteContentDataChange).not.toHaveBeenCalled()
  })

  it('replaces an overlapping highlight when highlighting over another color', async () => {
    const original = highlight({ id: 'h1', color: 'yellow', quote: 'Entropy counts', start: 0 })
    const left = highlight({
      id: 'h2',
      color: 'yellow',
      quote: 'Entropy',
      start: 0,
      suffix: ' counts microstates.\nLast paragraph.',
    })
    const created = highlight({
      id: 'h3',
      color: 'blue',
      quote: 'counts',
      start: 8,
      prefix: 'Entropy ',
    })
    api.listNoteHighlights.mockResolvedValue({ highlights: [original] })
    api.createNoteHighlight.mockResolvedValue(createResponse(created, [left, created], ['h1']))
    renderNote({ editable: false })
    await waitFor(() =>
      expect(registry.get('note-highlight-yellow')?.ranges.map((range) => range.toString())).toEqual([
        'Entropy counts',
      ]),
    )

    await selectReadingText('counts')
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Blue highlight' }))

    await waitFor(() =>
      expect(api.createNoteHighlight).toHaveBeenCalledWith(
        'task-1',
        expect.objectContaining({ color: 'blue', quote: 'counts', start: 8, prefix: 'Entropy ' }),
      ),
    )
    await waitFor(() => {
      expect(registry.get('note-highlight-yellow')?.ranges.map((range) => range.toString())).toEqual(['Entropy'])
      expect(registry.get('note-highlight-blue')?.ranges.map((range) => range.toString())).toEqual(['counts'])
    })
  })

  testChineseErrors('shows why highlights failed to load', async (message, expected) => {
    api.listNoteHighlights.mockRejectedValueOnce(new Error(message))
    renderNote({ editable: false })
    expect(await screen.findByRole('alert')).toHaveTextContent('加载高亮失败。' + expected)
  })

  it('shows a retryable notice when highlights fail to load', async () => {
    api.listNoteHighlights.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ highlights: [] })
    renderNote({ editable: false })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Failed to load highlights')
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(api.listNoteHighlights).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('lists unlocatable highlights with their quote and lets the reader delete them', async () => {
    const visible = highlight()
    const orphan = highlight({ id: 'h2', color: 'blue', quote: 'Missing quote', start: 99 })
    api.listNoteHighlights.mockResolvedValue({ highlights: [visible, orphan] })
    api.deleteNoteHighlights.mockResolvedValue({ highlights: [visible], undo_group_id: 'remove' })
    renderNote({ editable: false })

    const entry = await screen.findByRole('button', { name: '{{count}} highlights could not be located' })
    expect(entry).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(entry)
    expect(entry).toHaveAttribute('aria-expanded', 'true')
    const list = screen.getByRole('list')
    expect(within(list).getByText('Missing quote')).toBeInTheDocument()
    fireEvent.click(within(list).getByRole('button', { name: 'Remove highlight' }))

    await waitFor(() => expect(api.deleteNoteHighlights).toHaveBeenCalledWith('task-1', ['h2']))
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: '{{count}} highlights could not be located' }),
      ).not.toBeInTheDocument(),
    )
    await undoFromToast('Highlight removed', orphan.quote, 'remove', [visible, orphan])
    expect(await screen.findByRole('button', { name: '{{count}} highlights could not be located' })).toBeInTheDocument()
  })

  it('hides highlight and eraser entries when CSS Custom Highlight API is unavailable', async () => {
    vi.stubGlobal('CSS', {})
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    const editor = proseEditor(container)
    selectEditorText(editor, 'Entropy counts')
    await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    expect(screen.queryByRole('group', { name: 'Highlight colors' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Highlight' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Eraser' })).not.toBeInTheDocument()
  })

  it('applies the top Highlight tool color and eraser to editing selections', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const stored = highlight({ start: 8 })
    api.listNoteHighlights.mockResolvedValue({ highlights: [stored] })
    const created = highlight({ id: 'h2', color: 'blue', quote: 'Last paragraph', start: 22 })
    api.deleteNoteHighlights.mockResolvedValue({ highlights: [created], undo_group_id: 'remove' })
    api.createNoteHighlight.mockResolvedValue(createResponse(created, [stored, created]))
    try {
      const { container, editorRef } = renderNote({ toolbarHost: host })
      await waitFor(() => expect(editorRef.current).toBeTruthy())
      const editor = proseEditor(container)
      const tools = await waitFor(() => within(host).getByRole('toolbar', { name: 'Note tools' }))
      const highlightTool = within(tools).getByRole('button', { name: 'Highlight' })
      await userEvent.click(highlightTool)
      expect(highlightTool).toHaveAttribute('aria-pressed', 'true')
      await waitFor(() => expect(registry.get('note-highlight-yellow')?.ranges).toHaveLength(1))

      fireEvent.click(screen.getByRole('button', { name: 'Blue highlight' }))
      selectEditorText(editor, 'Last paragraph')
      await waitFor(() =>
        expect(api.createNoteHighlight).toHaveBeenCalledWith(
          'task-1',
          expect.objectContaining({ color: 'blue', quote: 'Last paragraph' }),
        ),
      )

      fireEvent.click(screen.getByRole('button', { name: 'Eraser' }))
      selectEditorText(editor, 'counts')
      await waitFor(() => expect(api.deleteNoteHighlights).toHaveBeenCalledWith('task-1', ['h1']))
      expect(await screen.findByText('Entropy counts microstates.')).toBeInTheDocument()
      fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(within(tools).getByRole('button', { name: 'Highlight' })).toHaveAttribute('aria-pressed', 'false')
      expect(within(tools).queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()
    } finally {
      host.remove()
    }
  })

  it('shows an explicit warning when the selection exceeds 2000 code points', async () => {
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    const editor = proseEditor(container)
    act(() => {
      editor.commands.setContent(`<p>${'x'.repeat(2001)}</p>`)
      editor.commands.selectAll()
    })
    selectEditorText(editor, 'x'.repeat(2001))
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Yellow highlight' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Highlights can cover at most 2000 characters')
    expect(api.createNoteHighlight).not.toHaveBeenCalled()
  })

  describe('header Highlight tool gestures', () => {
    let host: HTMLElement
    beforeEach(() => {
      host = document.createElement('div')
      document.body.appendChild(host)
      api.createNoteHighlight.mockResolvedValue(createResponse(highlight()))
    })
    afterEach(() => host.remove())

    async function armHighlight(editable = false, content = NOTE) {
      const view = renderNote({ toolbarHost: host, editable, content })
      const tools = await waitFor(() => within(host).getByRole('toolbar', { name: 'Note tools' }))
      await waitFor(() => expect(within(tools).getByRole('button', { name: 'Highlight' })).toBeInTheDocument())
      await userEvent.click(within(tools).getByRole('button', { name: 'Highlight' }))
      await waitFor(() => expect(api.listNoteHighlights).toHaveBeenCalled())
      const pressed = (name: string) => within(tools).getByRole('button', { name }).getAttribute('aria-pressed')
      return { ...view, pressed }
    }

    it('runs only the clicked floating action while a tool is armed', async () => {
      await armHighlight()
      selectDom(screen.getByText('Entropy counts microstates.'), 'Entropy counts')
      const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
      await userEvent.click(within(toolbar).getByRole('button', { name: 'Save as knowledge point' }))

      expect(await screen.findByRole('dialog', { name: 'Add knowledge point' })).toBeInTheDocument()
      await act(() => new Promise((resolve) => setTimeout(resolve, 10)))
      expect(api.createNoteHighlight).not.toHaveBeenCalled()
    })

    it('keeps a selection whose text is absent from the rendered passage, as a formula is', async () => {
      await armHighlight()
      const formula = screen.getByText('Entropy counts microstates.')
      formula.setAttribute('aria-hidden', 'true')
      selectDom(formula, 'Entropy counts')
      const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
      await userEvent.click(within(toolbar).getByRole('button', { name: 'Save as knowledge point' }))
      const dialog = await screen.findByRole('dialog', { name: 'Add knowledge point' })
      expect(within(dialog).getByLabelText('Term')).toHaveValue('Entropy counts')
    })

    it('takes only the text between the two ends of a drag released outside the note', async () => {
      await armHighlight()
      const paragraph = screen.getByText('Entropy counts microstates.')
      const layout = layOut(paragraph.parentElement as HTMLElement)
      press(paragraph, layout.at(10, paragraph, 0))
      // The browser's own drag selection runs on to the end of the note; the gesture ignores it.
      const whole = document.createRange()
      whole.selectNodeContents(paragraph.parentElement as HTMLElement)
      window.getSelection()?.addRange(whole)
      const to = layout.at(200, paragraph, 'Entropy counts'.length)
      fireEvent.pointerMove(host, to)

      expect(painted()).toEqual(['Entropy counts'])
      expect(document.documentElement).toHaveAttribute('data-note-tool-drag')
      fireEvent.pointerUp(host, { button: 0, ...to })

      await waitFor(() =>
        expect(api.createNoteHighlight).toHaveBeenCalledWith(
          'task-1',
          expect.objectContaining({ color: 'yellow', quote: 'Entropy counts', start: 0 }),
        ),
      )
      expect(painted()).toBeUndefined()
      expect(document.documentElement).not.toHaveAttribute('data-note-tool-drag')
      expect(window.getSelection()?.toString()).toBe('')
    })

    it('cancels a drag whose end lands on something that is not the note', async () => {
      await armHighlight()
      const paragraph = screen.getByText('Entropy counts microstates.')
      const layout = layOut(paragraph.parentElement as HTMLElement)
      press(paragraph, layout.at(10, paragraph, 0))
      selectDom(paragraph, 'Entropy counts')
      const chrome = host.appendChild(document.createElement('span'))
      chrome.textContent = 'tools'
      const to = layout.at(200, chrome, 2)
      fireEvent.pointerMove(host, to)
      expect(painted()).toBeUndefined()
      fireEvent.pointerUp(host, { button: 0, ...to })

      await waitFor(() => expect(window.getSelection()?.toString()).toBe(''))
      expect(api.createNoteHighlight).not.toHaveBeenCalled()
    })

    it('applies the tool to a triple-clicked last block, whose selection ends just past the note', async () => {
      await armHighlight()
      const last = screen.getByText('Last paragraph.')
      const next = document.body.appendChild(document.createElement('div'))
      fireEvent.pointerDown(last, { button: 0 })
      const range = document.createRange()
      range.setStart(last.firstChild as Node, 0)
      range.setEnd(next, 0)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
      fireEvent.pointerUp(last, { button: 0 })

      await waitFor(() =>
        expect(api.createNoteHighlight).toHaveBeenCalledWith(
          'task-1',
          expect.objectContaining({ quote: 'Last paragraph.' }),
        ),
      )
      next.remove()
    })

    it('leaves a selection that runs past the note alone', async () => {
      await armHighlight()
      const last = screen.getByText('Last paragraph.')
      const outside = document.body.appendChild(document.createElement('p'))
      outside.textContent = 'Chat panel text'
      fireEvent.pointerDown(last, { button: 0 })
      const range = document.createRange()
      range.setStart(last.firstChild as Node, 0)
      range.setEnd(outside.firstChild as Node, 4)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
      fireEvent.pointerUp(last, { button: 0 })

      await act(() => new Promise((resolve) => setTimeout(resolve, 10)))
      expect(api.createNoteHighlight).not.toHaveBeenCalled()
      outside.remove()
    })

    it.each([
      ['Escape', () => fireEvent.keyDown(document.body, { key: 'Escape' })],
      ['pointercancel', () => fireEvent.pointerCancel(document.body)],
      // The same teardown runs when the note changes under the pointer.
      ['a tool change', () => fireEvent.click(screen.getByRole('button', { name: 'Highlight' }))],
    ])('drops the painted drag on %s without storing anything', async (_, abandon) => {
      await armHighlight()
      const paragraph = screen.getByText('Entropy counts microstates.')
      const layout = layOut(paragraph.parentElement as HTMLElement)
      press(paragraph, layout.at(10, paragraph, 0))
      const to = layout.at(200, paragraph, 7)
      fireEvent.pointerMove(paragraph, to)
      expect(painted()).toEqual(['Entropy'])

      abandon()
      expect(painted()).toBeUndefined()
      fireEvent.pointerUp(paragraph, { button: 0, ...to })

      await act(() => new Promise((resolve) => setTimeout(resolve, 10)))
      expect(api.createNoteHighlight).not.toHaveBeenCalled()
      expect(document.documentElement).not.toHaveAttribute('data-note-tool-drag')
    })

    it.each([
      ['a move without the primary button', (to: object) => fireEvent.pointerMove(document.body, { ...to, buttons: 2 })],
      ['a context menu', () => fireEvent.contextMenu(document.body)],
      ['a new primary press', () => fireEvent.pointerDown(document.body, { button: 0, isPrimary: true })],
    ])('drops a drag whose release was lost on %s', async (_, lose) => {
      await armHighlight()
      const paragraph = screen.getByText('Entropy counts microstates.')
      const layout = layOut(paragraph.parentElement as HTMLElement)
      press(paragraph, layout.at(10, paragraph, 0))
      const to = layout.at(200, paragraph, 7)
      fireEvent.pointerMove(paragraph, to)
      expect(painted()).toEqual(['Entropy'])

      lose(to)
      expect(painted()).toBeUndefined()
      expect(document.documentElement).not.toHaveAttribute('data-note-tool-drag')
      fireEvent.pointerUp(paragraph, { button: 0, ...to })

      await act(() => new Promise((resolve) => setTimeout(resolve, 10)))
      expect(api.createNoteHighlight).not.toHaveBeenCalled()
    })

    it('reports a failed erase of a dragged range and keeps the highlight', async () => {
      api.listNoteHighlights.mockResolvedValue({ highlights: [highlight()] })
      api.deleteNoteHighlights.mockRejectedValue(new Error('Storage unavailable'))
      await armHighlight()
      await waitFor(() => expect(registry.get('note-highlight-yellow')?.ranges).toHaveLength(1))
      fireEvent.click(screen.getByRole('button', { name: 'Eraser' }))
      const paragraph = screen.getByText('Entropy counts microstates.')
      const layout = layOut(paragraph.parentElement as HTMLElement)
      press(paragraph, layout.at(10, paragraph, 0))
      const to = layout.at(200, paragraph, 7)
      fireEvent.pointerMove(paragraph, to)
      fireEvent.pointerUp(paragraph, { button: 0, ...to })

      expect(await screen.findByRole('alert')).toHaveTextContent('Storage unavailable')
      expect(api.deleteNoteHighlights).toHaveBeenCalledWith('task-1', ['h1'])
      expect(registry.get('note-highlight-yellow')?.ranges).toHaveLength(1)
    })

    it('leaves the editor caret where a drag ended without changing the note', async () => {
      const { container, editorRef } = await armHighlight(true)
      await waitFor(() => expect(editorRef.current).toBeTruthy())
      const editor = proseEditor(container)
      const original = editor.getHTML()
      const paragraph = editor.view.dom.querySelector('p') as HTMLElement
      const layout = layOut(editor.view.dom)
      editor.view.dom.focus()
      // Backwards, so the caret follows the release rather than the end of the range.
      press(paragraph, layout.at(200, paragraph, 'Entropy counts'.length))
      const to = layout.at(10, paragraph, 'Entropy '.length)
      fireEvent.pointerMove(paragraph, to)
      fireEvent.pointerUp(paragraph, { button: 0, ...to })

      await waitFor(() =>
        expect(api.createNoteHighlight).toHaveBeenCalledWith('task-1', expect.objectContaining({ quote: 'counts' })),
      )
      expect(editor.state.selection.empty).toBe(true)
      const { $from, from } = editor.state.selection
      expect(editor.state.doc.textBetween($from.start(), from)).toBe('Entropy ')
      expect(editor.getHTML()).toBe(original)
    })

    it('ignores a gesture that starts beside the note body', async () => {
      await armHighlight()
      const paragraph = screen.getByText('Entropy counts microstates.')
      fireEvent.pointerDown(host, { button: 0 })
      selectDom(paragraph, 'Entropy counts')
      fireEvent.pointerUp(paragraph, { button: 0 })

      await act(() => new Promise((resolve) => setTimeout(resolve, 10)))
      expect(api.createNoteHighlight).not.toHaveBeenCalled()
    })

    it('cancels the gesture on Escape, keeps the tool, and returns to the plain selection state on the next Escape', async () => {
      const { pressed } = await armHighlight()
      const paragraph = screen.getByText('Entropy counts microstates.')
      fireEvent.pointerDown(paragraph, { button: 0 })
      selectDom(paragraph, 'Entropy counts')
      fireEvent.keyDown(document.body, { key: 'Escape' })
      fireEvent.pointerUp(paragraph, { button: 0 })

      await waitFor(() => expect(window.getSelection()?.toString()).toBe(''))
      expect(api.createNoteHighlight).not.toHaveBeenCalled()
      expect(pressed('Highlight')).toBe('true')
      fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(pressed('Highlight')).toBe('false')
    })

    it('collapses the editor selection after highlighting so one Escape returns to the plain selection state', async () => {
      const { container, editorRef, pressed } = await armHighlight(true)
      await waitFor(() => expect(editorRef.current).toBeTruthy())
      const editor = proseEditor(container)
      const original = editor.getHTML()
      selectEditorText(editor, 'Entropy counts')

      await waitFor(() => expect(api.createNoteHighlight).toHaveBeenCalledTimes(1))
      expect(editor.state.selection.empty).toBe(true)
      expect(editor.getHTML()).toBe(original)
      await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Selection toolbar' })).not.toBeInTheDocument())
      escapeFrom(editor.view.dom)
      expect(pressed('Highlight')).toBe('false')
    })

    it('dismisses an editor selection and the armed tool with Escape and keeps typing focus', async () => {
      const { container, editorRef, pressed } = await armHighlight(true)
      await waitFor(() => expect(editorRef.current).toBeTruthy())
      const editor = proseEditor(container)
      editor.view.dom.focus()
      act(() => {
        editor.commands.setTextSelection({ from: 1, to: 5 })
      })
      selectDom(editor.view.dom.querySelector('p') as Element, 'Entropy')
      await screen.findByRole('toolbar', { name: 'Selection toolbar' })

      escapeFrom(editor.view.dom)
      await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Selection toolbar' })).not.toBeInTheDocument())
      expect(editor.state.selection.empty).toBe(true)
      expect(document.activeElement).toBe(editor.view.dom)
      expect(pressed('Highlight')).toBe('false')
    })

    it('saves a table drag with two passages as one highlight whose second passage is in more', async () => {
      api.createNoteHighlight.mockResolvedValue(createResponse(highlight({ quote: 'SP' })))
      await armHighlight(false, 'table')
      const cells = (name: string) => document.querySelector<HTMLElement>(`[data-cell="${name}"]`)!
      const layout = layOut(cells('r2a'))
      press(cells('r2a'), layout.at(10, cells('r2a'), 1))
      const to = layout.at(200, cells('span'), 2)
      fireEvent.pointerMove(host, to)
      expect(painted()).toEqual(['SP', '2AR2B'])
      fireEvent.pointerUp(host, { button: 0, ...to })

      await waitFor(() => expect(api.createNoteHighlight).toHaveBeenCalledTimes(1))
      const input = api.createNoteHighlight.mock.calls[0][1] as {
        color?: string
        quote?: string
        more?: Array<{ quote?: string }>
      }
      expect(input).toEqual(expect.objectContaining({ color: 'yellow', quote: 'SP' }))
      expect(input.more).toHaveLength(1)
      expect(input.more?.[0]).toEqual(expect.objectContaining({ quote: '2A\nR2B' }))
      await undoFromToast('Highlight added', 'SP 2A R2B', 'add', [])
    })

    describe.each([
      { side: 'left', touched: ['two', 'three'] },
      { side: 'right', touched: ['four', 'five'] },
    ])('dragging from the $side past a clipped multiline cell', ({ side, touched }) => {
      const words = ['lower', 'two', 'three', 'upper', 'four', 'five']
      const remaining = words.filter((word) => !touched.includes(word))
      const yellow = () => registry.get('note-highlight-yellow')?.ranges.map(String).sort()

      it.each(['Highlight', 'Eraser'])('keeps both hidden highlights with %s', async (tool) => {
        const highlights = words.map((quote) => highlight({ id: quote, quote, suffix: '' }))
        api.listNoteHighlights.mockResolvedValue({ highlights })
        const kept = highlights.filter((item) => remaining.includes(item.id))
        api.deleteNoteHighlights.mockResolvedValue({ highlights: kept, undo_group_id: 'remove' })
        await armHighlight(false, 'clipped-table')
        await waitFor(() => expect(yellow()).toEqual([...words].sort()))
        const quote = touched.join('\n')
        if (tool === 'Eraser') fireEvent.click(screen.getByRole('button', { name: 'Eraser' }))
        else {
          const created = highlight({ quote, suffix: '' })
          api.createNoteHighlight.mockResolvedValue(createResponse(created, [...kept, created], touched))
        }
        const { box, from, to } = layOutClippedTable(side === 'left')
        press(box, from)
        fireEvent.pointerMove(host, to)
        expect(painted()).toEqual([touched.join('')])
        fireEvent.pointerUp(host, { button: 0, ...to })

        if (tool === 'Eraser') {
          await waitFor(() => expect(yellow()).toEqual([...remaining].sort()))
          expect(api.deleteNoteHighlights.mock.calls).toEqual([['task-1', touched]])
          await undoFromToast('Highlight removed', touched.join(' '), 'remove', highlights)
          expect(api.undoNoteHighlights).toHaveBeenCalledTimes(1)
          await waitFor(() => expect(yellow()).toEqual([...words].sort()))
        } else {
          await waitFor(() => expect(yellow()).toEqual([...remaining, touched.join('')].sort()))
          expect(api.createNoteHighlight).toHaveBeenCalledTimes(1)
          const input = api.createNoteHighlight.mock.calls[0][1]
          expect(input.quote).toBe(quote)
          expect(input.more ?? []).toEqual([])
        }
      })
    })

    it('joins both passages of a table drag with a space for a knowledge point', async () => {
      renderNote({ toolbarHost: host, editable: false, content: 'table' })
      const tools = await waitFor(() => within(host).getByRole('toolbar', { name: 'Note tools' }))
      await waitFor(() => expect(within(tools).getByRole('button', { name: 'Knowledge' })).toBeInTheDocument())
      await userEvent.click(within(tools).getByRole('button', { name: 'Knowledge' }))
      const cells = (name: string) => document.querySelector<HTMLElement>(`[data-cell="${name}"]`)!
      const layout = layOut(cells('r2a'))
      press(cells('r2a'), layout.at(10, cells('r2a'), 1))
      const to = layout.at(200, cells('span'), 2)
      fireEvent.pointerMove(host, to)
      fireEvent.pointerUp(host, { button: 0, ...to })

      const dialog = await screen.findByRole('dialog', { name: 'Add knowledge point' })
      expect(within(dialog).getByLabelText('Term')).toHaveValue('SP 2A R2B')
    })

    it('warns without a request when a table drag exceeds 2000 characters across its passages', async () => {
      await armHighlight(false, 'long-table')
      const startCell = document.querySelector<HTMLElement>('[data-cell="long-start"]')!
      const endCell = document.querySelector<HTMLElement>('[data-cell="long-end"]')!
      const layout = layOut(startCell)
      press(startCell, layout.at(10, startCell, 1))
      const to = layout.at(200, endCell, 1000)
      fireEvent.pointerMove(host, to)
      fireEvent.pointerUp(host, { button: 0, ...to })

      expect(await screen.findByRole('alert')).toHaveTextContent('Highlights can cover at most 2000 characters')
      expect(api.createNoteHighlight).not.toHaveBeenCalled()
    })

    it('keeps a failed header write visible over the scrolled note and keeps stored highlights', async () => {
      api.listNoteHighlights.mockResolvedValue({ highlights: [highlight({ start: 8 })] })
      api.createNoteHighlight.mockRejectedValue(new Error('Storage unavailable'))
      await armHighlight()
      await waitFor(() => expect(registry.get('note-highlight-yellow')?.ranges).toHaveLength(1))
      pressSelect(screen.getByText('Last paragraph.'), 'Last paragraph')

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('Storage unavailable')
      // Its zero-height anchor sticks to the scroller, so it stays in view and takes no room in the note.
      expect(alert.parentElement).toHaveClass('sticky', 'h-0')
      expect(registry.get('note-highlight-yellow')?.ranges).toHaveLength(1)
    })
  })
})
