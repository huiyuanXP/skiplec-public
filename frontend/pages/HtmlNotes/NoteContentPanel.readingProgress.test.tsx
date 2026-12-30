import { EventEmitter } from 'node:events'
import { forwardRef, useImperativeHandle } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { NotificationProvider } from '../../components/NotificationSystem'
import { NoteContentPanel } from './NoteContentPanel'
import { createReadingProgressStore } from './readingProgressStore'
import type { TiptapEditorRef } from '../../components/TiptapEditor'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      Object.entries(values ?? {}).reduce((text, [name, value]) => text.replace(`{{${name}}}`, String(value)), key),
  }),
}))

const editorState = vi.hoisted(() => ({
  savedMarkdown: null as string | null,
  editor: null as unknown,
  props: null as Record<string, unknown> | null,
}))

vi.mock('../../components/TiptapEditor', () => ({
  TiptapEditor: forwardRef(function MockTiptapEditor(props: Record<string, unknown>, ref) {
    editorState.props = props
    useImperativeHandle(
      ref,
      () =>
        ({
          savedMarkdown: () => editorState.savedMarkdown,
          markdown: () => editorState.savedMarkdown ?? '',
          getEditor: () => editorState.editor,
        }) as unknown as TiptapEditorRef,
    )
    return <div data-testid="tiptap-editor" />
  }),
}))

vi.mock('../../components/MarkdownRenderer', () => ({
  MarkdownRenderer: () => (
    <div data-testid="readonly-markdown">
      <h2>Paging</h2>
      <p>text</p>
      <h2>Replacement</h2>
      <p>text</p>
    </div>
  ),
}))

vi.mock('./GeneratingNotePanel', () => ({
  GeneratingNotePanel: () => <div data-testid="generating-note-panel" />,
}))

const note = {
  id: 'task-1-note.md',
  title: 'Test',
  htmlContent: '',
  createdAt: new Date(),
  hasRecording: false,
  hasSlides: false,
  hasSubtitle: false,
  taskId: 'task-1',
  fileName: 'note.md',
  noteType: 'markdown' as const,
}

const props = {
  selectedGeneratingNote: undefined,
  selectedGeneratingNoteId: null,
  isNoteEditEnabled: false,
  imageDescriptions: { slides: null, frames: null },
  retrySelection: null,
  defaultModel: '',
  provider: 'openai',
  tiptapEditorRef: { current: null },
  iframeRef: { current: null },
  onRetryModelSelect: vi.fn(),
  onRetryStage: vi.fn(),
  onFailedImagesUpdate: vi.fn(),
  onSkipFailedAndGenerate: vi.fn(),
  onEditorTextSelect: vi.fn(),
  onNoteContentDataChange: vi.fn(),
  onClearMarkdownCache: vi.fn(),
  onAddToChat: vi.fn(),
  onRetryLoadNoteContent: vi.fn(),
  pdfEntries: [],
  mineruBlocks: [],
  onMineruBlockHover: vi.fn(),
  onMineruBlockClick: vi.fn(),
  selectedNoteId: note.id,
  selectedNote: note,
  noteContentData: {
    task_id: 'task-1',
    format: 'markdown' as const,
    content: 'Body',
    version: 1,
    updated_at: new Date().toISOString(),
  },
  noteContentError: null,
  loadingNoteContent: false,
}

/** Lay out the two chapters in a 1000px note seen through a 400px viewport. */
function layOut(scroller: HTMLElement, scrollTop: number) {
  Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true })
  Object.defineProperty(scroller, 'scrollHeight', { value: 1000, configurable: true })
  scroller.scrollTop = scrollTop
  const headings = scroller.querySelectorAll('h2')
  const tops = [100, 600]
  headings.forEach((heading, index) => {
    heading.getBoundingClientRect = () => ({ top: tops[index] - scrollTop }) as DOMRect
  })
}

const outlineTrigger = () => screen.getByRole('button', { name: 'Show outline, chapter progress and quizzes' })

describe('NoteContentPanel reading progress', () => {
  beforeEach(() => {
    editorState.savedMarkdown = null
    editorState.editor = null
    editorState.props = null
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 16))
    vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('measures the note through the same scroll tracker and draws its progress bar', async () => {
    const store = createReadingProgressStore()
    store.reset('task-1')
    const onMeasure = vi.fn((taskId, measurement) => store.measure(taskId, measurement))
    render(<NoteContentPanel {...props} readingProgress={{ store, onMeasure }} />, { wrapper: NotificationProvider })
    const scroller = screen.getByTestId('readonly-markdown').closest('.overflow-auto') as HTMLElement
    layOut(scroller, 0)
    act(() => void vi.advanceTimersByTime(500))
    onMeasure.mockClear()

    layOut(scroller, 400)
    act(() => void fireEvent.scroll(scroller))
    act(() => void vi.advanceTimersByTime(500))

    expect(onMeasure).toHaveBeenCalledWith(
      'task-1',
      expect.objectContaining({ titles: ['Paging', 'Replacement'], position: expect.closeTo(400 / 600, 5) }),
      'Body',
    )
    const bar = screen.getByRole('progressbar', { name: 'Reading progress' })
    expect(bar).toHaveAttribute('aria-valuenow', '67')
    expect(bar.querySelector('[data-reading-bar-fill]')).toHaveStyle({ width: '67%' })
    expect(screen.queryByText('1 of 2 chapters read')).not.toBeInTheDocument()
  })

  it('shows the read-only outline with the same chapter statuses as the tracker', async () => {
    const store = createReadingProgressStore()
    store.reset('task-1')
    const onMeasure = vi.fn((taskId, measurement) => store.measure(taskId, measurement))
    render(<NoteContentPanel {...props} readingProgress={{ store, onMeasure }} />, { wrapper: NotificationProvider })
    const scroller = screen.getByTestId('readonly-markdown').closest('.overflow-auto') as HTMLElement
    layOut(scroller, 0)
    act(() => void fireEvent.scroll(scroller))
    act(() => void vi.advanceTimersByTime(500))

    fireEvent.click(outlineTrigger())
    const paging = screen.getByRole('button', { name: /Paging/ })
    expect(paging.querySelector('[data-chapter-status]')).toHaveAttribute('data-chapter-status', 'in_progress')
    const replacement = screen.getByRole('button', { name: /Replacement/ })
    expect(replacement.querySelector('[data-chapter-status]')).toHaveAttribute('data-chapter-status', 'unread')
    expect(screen.getByText('Read 0/2 chapters')).toBeInTheDocument()

    layOut(scroller, 400)
    act(() => void fireEvent.scroll(scroller))
    act(() => void vi.advanceTimersByTime(500))

    expect(screen.getByRole('button', { name: /Paging/ }).querySelector('[data-chapter-status]')).toHaveAttribute(
      'data-chapter-status',
      'done',
    )
    expect(screen.getByText('Read 1/2 chapters')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Replacement/ })).toHaveTextContent('50%')
  })

  it('counts every chapter the viewport passes through as read', () => {
    const store = createReadingProgressStore()
    store.reset('task-1')
    const onMeasure = vi.fn((taskId, measurement) => store.measure(taskId, measurement))
    render(<NoteContentPanel {...props} readingProgress={{ store, onMeasure }} />, { wrapper: NotificationProvider })
    const scroller = screen.getByTestId('readonly-markdown').closest('.overflow-auto') as HTMLElement
    layOut(scroller, 0)
    act(() => void vi.advanceTimersByTime(500))

    layOut(scroller, 400)
    act(() => void fireEvent.scroll(scroller))
    act(() => void vi.advanceTimersByTime(500))
    layOut(scroller, 600)
    act(() => void fireEvent.scroll(scroller))
    act(() => void vi.advanceTimersByTime(500))

    expect(store.get().reads).toEqual([1, 1])
    expect(screen.getByText('Read 2/2 chapters')).toBeInTheDocument()
  })

  it('does not track a note it has no progress feed for', () => {
    render(<NoteContentPanel {...props} />, { wrapper: NotificationProvider })

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('passes nothing to measure while the editor has unsaved changes', () => {
    const store = createReadingProgressStore()
    store.reset('task-1')
    const onMeasure = vi.fn()
    editorState.savedMarkdown = null
    render(<NoteContentPanel {...props} isNoteEditEnabled readingProgress={{ store, onMeasure }} />, {
      wrapper: NotificationProvider,
    })

    expect(editorState.props?.initialMarkdown).toBe('Body')
    expect(onMeasure).toHaveBeenCalledWith('task-1', expect.anything(), null)
  })

  it('measures the saved body again when a save completes without a scroll', () => {
    const store = createReadingProgressStore()
    store.reset('task-1')
    const onMeasure = vi.fn()
    const onReadingPositionChange = vi.fn()
    editorState.savedMarkdown = null
    const { rerender } = render(
      <NoteContentPanel
        {...props}
        isNoteEditEnabled
        onReadingPositionChange={onReadingPositionChange}
        readingProgress={{ store, onMeasure }}
      />,
      { wrapper: NotificationProvider },
    )
    expect(onMeasure).toHaveBeenCalledWith('task-1', expect.anything(), null)
    onMeasure.mockClear()

    editorState.savedMarkdown = 'Saved body'
    rerender(
      <NoteContentPanel
        {...props}
        isNoteEditEnabled
        onReadingPositionChange={onReadingPositionChange}
        noteContentData={{ ...props.noteContentData, content: 'Saved body', version: 2 }}
        readingProgress={{ store, onMeasure }}
      />,
    )

    expect(onMeasure).toHaveBeenCalledTimes(1)
    expect(onMeasure).toHaveBeenCalledWith('task-1', expect.anything(), 'Saved body')
    expect(onReadingPositionChange).toHaveBeenCalledTimes(1)
  })

  it('measures the saved body once a rebuilt editor has set its baseline', () => {
    const store = createReadingProgressStore()
    store.reset('task-1')
    const onMeasure = vi.fn()
    const editor = new EventEmitter()
    editorState.editor = Object.assign(editor, { state: { doc: undefined } })
    render(<NoteContentPanel {...props} isNoteEditEnabled readingProgress={{ store, onMeasure }} />, {
      wrapper: NotificationProvider,
    })
    // Normalizing the loaded headings updates the document before the baseline exists.
    editor.emit('update')
    expect(onMeasure).toHaveBeenLastCalledWith('task-1', expect.anything(), null)

    editorState.savedMarkdown = 'Restored body'
    editor.emit('create')
    expect(onMeasure).toHaveBeenLastCalledWith('task-1', expect.anything(), 'Restored body')
  })

  it('does not carry one note body into another note', () => {
    const store = createReadingProgressStore()
    store.reset('task-1')
    const onMeasure = vi.fn()
    const { rerender } = render(<NoteContentPanel {...props} readingProgress={{ store, onMeasure }} />, {
      wrapper: NotificationProvider,
    })
    expect(onMeasure).toHaveBeenCalledWith('task-1', expect.anything(), 'Body')
    onMeasure.mockClear()

    const secondNote = { ...note, id: 'task-2-note.md', taskId: 'task-2', fileName: 'note2.md' }
    rerender(
      <NoteContentPanel
        {...props}
        selectedNote={secondNote}
        selectedNoteId={secondNote.id}
        readingProgress={{ store, onMeasure }}
      />,
    )
    expect(onMeasure.mock.calls.some(([taskId, , text]) => taskId === 'task-2' && text === 'Body')).toBe(false)
    onMeasure.mockClear()

    rerender(
      <NoteContentPanel
        {...props}
        selectedNote={secondNote}
        selectedNoteId={secondNote.id}
        noteContentData={{ ...props.noteContentData, task_id: 'task-2', content: 'Second body', version: 1 }}
        readingProgress={{ store, onMeasure }}
      />,
    )
    expect(onMeasure).toHaveBeenCalledWith('task-2', expect.anything(), 'Second body')
    expect(onMeasure.mock.calls.some(([taskId, , text]) => taskId === 'task-2' && text === 'Body')).toBe(false)
  })
})
