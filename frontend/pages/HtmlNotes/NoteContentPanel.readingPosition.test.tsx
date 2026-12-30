import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { NotificationProvider } from '../../components/NotificationSystem'
import { NoteContentPanel } from './NoteContentPanel'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))

vi.mock('../../components/TiptapEditor', () => ({
  TiptapEditor: () => <div data-testid="tiptap-editor" />,
}))

vi.mock('../../components/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => (
    <div data-testid="readonly-markdown">
      <h2>Intro</h2>
      <p>{content}</p>
    </div>
  ),
}))

vi.mock('./GeneratingNotePanel', () => ({
  GeneratingNotePanel: () => <div data-testid="generating-note-panel" />,
}))

const props = {
  selectedGeneratingNote: undefined,
  selectedGeneratingNoteId: null,
  isNoteEditEnabled: false,
  imageDescriptions: { slides: null, frames: null },
  retrySelection: null,
  defaultModel: '',
  provider: 'openai',
  tiptapEditorRef: { current: null },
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
}

const markdownNote = {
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

const content = (taskId: string) => ({
  task_id: taskId,
  format: 'markdown' as const,
  content: 'Body text',
  version: 1,
  updated_at: new Date().toISOString(),
})

function renderMarkdown(extra: Record<string, unknown> = {}) {
  const ui = (overrides: Record<string, unknown> = {}) => (
    <NoteContentPanel
      {...props}
      iframeRef={{ current: null }}
      selectedNoteId={markdownNote.id}
      selectedNote={markdownNote}
      noteContentData={content('task-1')}
      noteContentError={null}
      loadingNoteContent={false}
      {...extra}
      {...overrides}
    />
  )
  const view = render(ui(), { wrapper: NotificationProvider })
  return { ...view, rerenderWith: (overrides: Record<string, unknown>) => view.rerender(ui(overrides)) }
}

const scrollerOf = () => screen.getByTestId('readonly-markdown').closest('.overflow-auto') as HTMLElement

describe('NoteContentPanel reading position', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0)
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('restores the outer scroll container once the markdown body has rendered', () => {
    const { rerenderWith } = renderMarkdown({
      loadingNoteContent: true,
      noteContentData: null,
      restoreRequest: { taskId: 'task-1', token: 1, position: { scrollTop: 640 } },
    })
    expect(screen.queryByTestId('readonly-markdown')).not.toBeInTheDocument()

    rerenderWith({ loadingNoteContent: false, noteContentData: content('task-1') })

    expect(scrollerOf().scrollTop).toBe(640)
  })

  it('ignores a restore request that belongs to another note', () => {
    renderMarkdown({ restoreRequest: { taskId: 'task-2', token: 1, position: { scrollTop: 640 } } })
    expect(scrollerOf().scrollTop).toBe(0)
  })

  it('resets a scroller that kept the previous note offset', () => {
    const onReadingPositionChange = vi.fn()
    const { rerenderWith } = renderMarkdown({ onReadingPositionChange })
    scrollerOf().scrollTop = 8897
    onReadingPositionChange.mockClear()

    rerenderWith({ restoreRequest: { taskId: 'task-1', token: 2, position: {} } })
    expect(scrollerOf().scrollTop).toBe(0)
    expect(onReadingPositionChange).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onReadingPositionChange).toHaveBeenCalledWith('task-1', expect.objectContaining({ scrollTop: 0 }))
  })

  it('reads nothing while the request still names the previous note', () => {
    const onReadingPositionChange = vi.fn()
    renderMarkdown({ onReadingPositionChange, restoreRequest: { taskId: 'task-0', token: 1, position: { scrollTop: 640 } } })
    scrollerOf().scrollTop = 300
    fireEvent.scroll(scrollerOf())
    expect(onReadingPositionChange).not.toHaveBeenCalled()
    expect(scrollerOf().scrollTop).toBe(300)
  })

  it('does not report a position while a restore is pending, then reports the restored one', () => {
    const onReadingPositionChange = vi.fn()
    renderMarkdown({
      onReadingPositionChange,
      restoreRequest: { taskId: 'task-1', token: 1, position: { scrollTop: 640 } },
    })
    expect(onReadingPositionChange).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onReadingPositionChange).toHaveBeenCalledWith('task-1', expect.objectContaining({ scrollTop: 640 }))
  })

  it('does not report the unreached position when the restore gives up', () => {
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    const tops = new WeakMap<Element, number>()
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get() {
        return tops.get(this) ?? 0
      },
      set(value: number) {
        tops.set(this, Math.min(value, 100))
      },
    })
    try {
      const onReadingPositionChange = vi.fn()
      renderMarkdown({
        onReadingPositionChange,
        restoreRequest: { taskId: 'task-1', token: 1, position: { scrollTop: 900 } },
      })
      act(() => {
        vi.advanceTimersByTime(10_000)
      })
      expect(onReadingPositionChange).not.toHaveBeenCalled()

      scrollerOf().scrollTop = 40
      fireEvent.scroll(scrollerOf())
      expect(onReadingPositionChange).toHaveBeenCalledWith('task-1', expect.objectContaining({ scrollTop: 40 }))
    } finally {
      if (original) Object.defineProperty(Element.prototype, 'scrollTop', original)
      delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop
    }
  })

  it('restores a request only once, even when the body re-renders', () => {
    const request = { taskId: 'task-1', token: 1, position: { scrollTop: 640 } }
    const { rerenderWith } = renderMarkdown({ restoreRequest: request })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    scrollerOf().scrollTop = 120

    rerenderWith({ noteContentData: { ...content('task-1'), version: 2 } })
    expect(scrollerOf().scrollTop).toBe(120)
  })

  it('reports the position as the user scrolls', () => {
    const onReadingPositionChange = vi.fn()
    renderMarkdown({ onReadingPositionChange })
    scrollerOf().scrollTop = 300
    fireEvent.scroll(scrollerOf())
    expect(onReadingPositionChange).toHaveBeenLastCalledWith('task-1', expect.objectContaining({ scrollTop: 300 }))
  })

  it('restores the document scroll of an HTML note after its iframe loads', () => {
    const htmlNote = { ...markdownNote, id: 'task-1-note.html', fileName: 'note.html', noteType: 'html' as const }
    const iframeRef = { current: null as HTMLIFrameElement | null }
    render(
      <NoteContentPanel
        {...props}
        iframeRef={iframeRef}
        selectedNoteId={htmlNote.id}
        selectedNote={htmlNote}
        noteContentData={null}
        noteContentError={null}
        loadingNoteContent={false}
        restoreRequest={{ taskId: 'task-1', token: 1, position: { scrollTop: 640 } }}
      />,
      { wrapper: NotificationProvider },
    )
    const iframe = screen.getByTitle('Note Preview') as HTMLIFrameElement
    const doc = iframe.contentDocument as Document
    doc.open()
    doc.write('<html><body><p>Body</p></body></html>')
    doc.close()
    expect(doc.documentElement.scrollTop).toBe(0)

    fireEvent.load(iframe)

    expect(doc.documentElement.scrollTop).toBe(640)
  })
})
