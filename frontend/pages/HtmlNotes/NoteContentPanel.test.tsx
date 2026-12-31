import { setTestLanguage, testChineseErrors, testLocale } from '@/test/localeI18n'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRef } from 'react'
import { act, fireEvent, render as renderUi, screen, waitFor, within } from '@testing-library/react'
import { NotificationProvider } from '../../components/NotificationSystem'
import { NoteContentPanel } from './NoteContentPanel'

let localAuthMode = true
let modelCatalogState:
  | {
      status: 'loading' | 'ready' | 'failed'
      sources: Array<{
        source: string
        provider_id: string
        endpoint_id: string
        label: string
        kind: 'endpoint' | 'agent'
        driver: 'openai_chat' | ''
        is_default: boolean
        usable: boolean
        code: string
        reason: string
        models: Array<{
          id: string
          label: string
          thinking_options: Array<{ id: string; label: string }>
          blocked: Record<string, { code: string; reason: string }>
        }>
      }>
    }
  | undefined
const mockNavigate = vi.hoisted(() => vi.fn())
vi.mock('../../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() { return localAuthMode },
}))
vi.mock('../../contexts/ModelCatalogContext', () => ({
  useOptionalModelCatalog: () => modelCatalogState,
}))
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mockNavigate,
}))

const render = (ui: React.ReactElement) => renderUi(ui, { wrapper: NotificationProvider })

const panzoomInstance = vi.hoisted(() => ({
  destroy: vi.fn(),
  zoomWithWheel: vi.fn(),
}))

vi.mock('@panzoom/panzoom', () => ({
  default: vi.fn(() => panzoomInstance),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: testLocale?.t ?? ((k: string, args?: Record<string, unknown>) => {
      if (args && typeof args.current === 'number' && typeof args.total === 'string') {
        return `${args.current}/${args.total}`
      }
      if (typeof args?.defaultValue === 'string') return args.defaultValue
      return args ? k.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(args[name] ?? '')) : k
    }),
  }),
}))

vi.mock('../../components/TiptapEditor', () => ({
  TiptapEditor: () => <div data-testid="tiptap-editor" />,
}))

vi.mock('../../components/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content, pdfEntries = [] }: { content: string; pdfEntries?: Array<{ hash: string }> }) => (
    <div data-testid="readonly-markdown" data-pdf-hashes={pdfEntries.map((entry) => entry.hash).join(',')}>
      {content}
    </div>
  ),
}))

vi.mock('./GeneratingNotePanel', () => ({
  GeneratingNotePanel: () => <div data-testid="generating-note-panel" />,
}))

describe('NoteContentPanel error state', () => {
  const highlights = new Map<string, { ranges: Range[] }>()
  const scrollTo = vi.fn()
  beforeEach(() => {
    highlights.clear()
    scrollTo.mockClear()
    localAuthMode = true
    modelCatalogState = undefined
    mockNavigate.mockReset()
    vi.stubGlobal('CSS', { highlights })
    vi.stubGlobal(
      'Highlight',
      class {
        constructor(...ranges: Range[]) {
          this.ranges = ranges
        }
        ranges: Range[]
      },
    )
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 800, height: 20 }),
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: scrollTo })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 400 })
  })

  const props = {
    selectedGeneratingNote: undefined,
    selectedGeneratingNoteId: null,
    loadingNoteContent: false,
    isNoteEditEnabled: true,
    imageDescriptions: { slides: null, frames: null },
    retrySelection: null,
    iframeRef: { current: null },
    tiptapEditorRef: { current: null },
    onRetryModelSelect: vi.fn(),
    onRetryStage: vi.fn(),
    onFailedImagesUpdate: vi.fn(),
    onSkipFailedAndGenerate: vi.fn(),
    onEditorTextSelect: vi.fn(),
    onNoteContentDataChange: vi.fn(),
    onClearMarkdownCache: vi.fn(),
    onAddToChat: vi.fn(),
    selectedNoteId: 'task-1-note.md',
    onRetryLoadNoteContent: vi.fn(),
    pdfEntries: [],
    mineruBlocks: [],
    onMineruBlockHover: vi.fn(),
    onMineruBlockClick: vi.fn(),
  }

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

  const reader = {
    ...props,
    selectedNote: note,
    noteContentError: null,
    isNoteEditEnabled: false,
    noteContentData: { task_id: note.taskId, format: 'markdown', content: 'hit hit', version: 1, updated_at: null },
  }
  const request = { noteId: note.id, query: 'hit', requestId: 1 }

  it('returns focus to the reader with an inset keyboard ring on Escape', () => {
    const { container } = render(<NoteContentPanel {...reader} />)
    const surface = container.firstElementChild as HTMLElement
    surface.focus()
    fireEvent.keyDown(surface, { key: 'f', ctrlKey: true })
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })
    expect(surface).toHaveFocus()
    expect(surface).toHaveClass('focus-visible:ring-inset', 'focus-visible:ring-2', 'focus-visible:ring-foreground/40')
  })

  it('avoids repainting matches on MinerU hover while still tracking hidden text', async () => {
    vi.useFakeTimers()
    try {
      render(<NoteContentPanel {...reader} searchRequest={request} />)
      const block = screen.getByTestId('readonly-markdown')
      const original = highlights.get('note-search-all')
      expect(original?.ranges).toHaveLength(2)
      block.classList.add('mineru-block-hover')
      await act(async () => vi.advanceTimersByTimeAsync(100))
      expect(highlights.get('note-search-all')).toBe(original)
      block.hidden = true
      await act(async () => vi.advanceTimersByTimeAsync(100))
      expect(highlights.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('restores focus to the iframe when find started on its body', () => {
    const iframeRef = createRef<HTMLIFrameElement>()
    const htmlNote = { ...note, id: 'html', fileName: 'note.html', noteType: 'html' as const }
    render(
      <NoteContentPanel
        {...reader}
        iframeRef={iframeRef}
        selectedNoteId="html"
        selectedNote={htmlNote}
        noteContentData={null}
      />,
    )
    const frame = screen.getByTitle('Note Preview') as HTMLIFrameElement
    const doc = frame.contentDocument
    if (!doc) throw new Error('missing iframe document')
    doc.open()
    doc.write('<body>html note</body>')
    doc.close()
    fireEvent.load(frame)
    expect(doc.activeElement).toBe(doc.body)
    fireEvent.keyDown(doc.body, { key: 'f', ctrlKey: true })
    const input = screen.getByRole('searchbox')
    expect(input).toHaveFocus()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(frame).toHaveFocus()
  })

  it('keeps a revealed passage during Vibe Study interaction and untrusted note events', () => {
    render(
      <>
        <textarea aria-label="Vibe Study" />
        <NoteContentPanel {...reader} searchRequest={{ ...request, passage: true, start: 4 }} />
      </>,
    )
    const field = screen.getByLabelText('Vibe Study')
    const body = screen.getByTestId('readonly-markdown')
    field.focus()
    fireEvent.click(field)
    fireEvent.input(field, { target: { value: 'retelling' } })
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(highlights.get('note-search-match')?.ranges[0].startOffset).toBe(4)
    fireEvent.click(body)
    fireEvent.input(body)
    expect(highlights.get('note-search-match')?.ranges[0].startOffset).toBe(4)
    expect(field).toHaveFocus()
  })

  it('clears a revealed passage on Escape in the note without moving focus', () => {
    const { container } = render(
      <NoteContentPanel {...reader} searchRequest={{ ...request, passage: true, start: 4 }} />,
    )
    const surface = container.firstElementChild as HTMLElement
    surface.focus()
    expect(highlights.get('note-search-match')?.ranges[0].startOffset).toBe(4)
    fireEvent.keyDown(surface, { key: 'Escape' })
    expect(highlights.size).toBe(0)
    expect(surface).toHaveFocus()
  })

  it('exposes navigation shortcuts on the find input and hints on the arrow buttons', () => {
    render(<NoteContentPanel {...reader} searchRequest={request} />)
    expect(screen.getByRole('searchbox')).toHaveAttribute('aria-keyshortcuts', 'Enter Shift+Enter')
    for (const [name, hint] of [
      ['Previous match', 'Shift+Enter'],
      ['Next match', 'Enter'],
    ]) {
      const button = screen.getByRole('button', { name })
      expect(button).not.toHaveAttribute('aria-keyshortcuts')
      expect(button).toHaveAttribute('aria-description', hint)
    }
  })

  it('recovers the nearest overlapping passage after deletion', () => {
    render(
      <NoteContentPanel
        {...reader}
        noteContentData={{ ...reader.noteContentData, content: '哈哈哈' }}
        searchRequest={{ ...request, query: '哈哈', start: 2, passage: true }}
      />,
    )
    expect(highlights.get('note-search-match')?.ranges[0].startOffset).toBe(1)
  })

  it('highlights a study passage anchored at its start even when the saved case drifted', () => {
    const title = createRef<HTMLHeadingElement>()
    render(
      <>
        <h1 ref={title}>cache</h1>
        <NoteContentPanel
          {...reader}
          searchTitleRef={title}
          noteContentData={{ ...reader.noteContentData, content: 'cache' }}
          searchRequest={{ ...request, query: 'Cache', passage: true, start: 0 }}
        />
      </>,
    )
    expect(highlights.get('note-search-match')?.ranges[0].startOffset).toBe(0)
  })

  it('never falls back to a case-insensitive title for a missing study passage', () => {
    const title = createRef<HTMLHeadingElement>()
    render(
      <>
        <h1 ref={title}>cache</h1>
        <NoteContentPanel
          {...reader}
          searchTitleRef={title}
          noteContentData={{ ...reader.noteContentData, content: 'dog' }}
          searchRequest={{ ...request, query: 'Cache', passage: true, start: 0 }}
        />
      </>,
    )
    expect(highlights.size).toBe(0)
  })

  it('relocates the nearest passage when rendering replaces the original text nodes', async () => {
    render(
      <NoteContentPanel
        {...reader}
        noteContentData={{ ...reader.noteContentData, content: 'hit' }}
        searchRequest={{ ...request, passage: true, start: 8 }}
      />,
    )
    expect(highlights.get('note-search-match')?.ranges[0].startOffset).toBe(0)
    screen.getByTestId('readonly-markdown').textContent = 'hit and hit'
    await waitFor(() => expect(highlights.get('note-search-match')?.ranges[0].startOffset).toBe(8))
    expect(scrollTo).toHaveBeenCalledTimes(2)
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 100, height: 20 }),
    })
    screen.getByTestId('readonly-markdown').textContent = 'hit and a hit'
    await waitFor(() => expect(highlights.get('note-search-match')?.ranges[0].startOffset).toBe(10))
    expect(scrollTo).toHaveBeenCalledTimes(2)
  })

  it('keeps the same hit when an earlier match arrives', async () => {
    render(<NoteContentPanel {...reader} searchRequest={request} />)
    const input = screen.getByRole('searchbox')
    fireEvent.keyDown(input, { key: 'Enter' })
    const original = highlights.get('note-search-match')?.ranges[0].startContainer
    const first = document.createElement('span')
    first.textContent = 'hit '
    screen.getByTestId('readonly-markdown').prepend(first)
    expect(await screen.findByText('3/3')).toBeInTheDocument()
    expect(highlights.get('note-search-match')?.ranges[0].startContainer).toBe(original)
    expect(highlights.get('note-search-match')?.ranges[0].startOffset).toBe(4)
  })

  it('opens read-only find with Ctrl+F and clears state on note change', async () => {
    const { rerender } = render(<NoteContentPanel {...reader} />)
    fireEvent.keyDown(screen.getByTestId('readonly-markdown'), { key: 'f', ctrlKey: true })
    const input = screen.getByRole('searchbox')
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: 'hit' } })
    expect(await screen.findByText('1/2')).toBeInTheDocument()
    expect(screen.queryByLabelText('Replace with')).toBeNull()
    rerender(
      <NoteContentPanel
        {...reader}
        selectedNote={{ ...note, id: 'other', taskId: 'other' }}
        selectedNoteId="other"
        noteContentData={{ ...reader.noteContentData, task_id: 'other' }}
      />,
    )
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(highlights.size).toBe(0)
  })

  it('leaves focus with the caller for search results and reveals passages without a bar', () => {
    const { rerender } = render(<NoteContentPanel {...reader} searchRequest={request} />)
    expect(screen.getByRole('searchbox')).not.toHaveFocus()
    rerender(<NoteContentPanel {...reader} searchRequest={{ ...request, requestId: 2, passage: true, start: 4 }} />)
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(highlights.get('note-search-match')?.ranges[0].startOffset).toBe(4)
  })

  it('keeps counts during debounce and applies immediate Enter to the latest query', async () => {
    render(
      <NoteContentPanel
        {...reader}
        noteContentData={{ ...reader.noteContentData, content: 'hit hint hi' }}
        searchRequest={request}
      />,
    )
    const input = screen.getByRole('searchbox')
    expect(screen.getByText('1/1')).toBeInTheDocument()
    fireEvent.change(input, { target: { value: 'hi' } })
    expect(screen.getByText('1/1')).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByText('2/3')).toBeInTheDocument()
  })

  it('prefills a single-line selection when find opens', () => {
    render(<NoteContentPanel {...reader} />)
    const markdown = screen.getByTestId('readonly-markdown')
    const text = markdown.firstChild as Text
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 3)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    fireEvent.keyDown(markdown, { key: 'f', ctrlKey: true })
    const input = screen.getByRole('searchbox')
    expect(input).toHaveValue('hit')
    expect(input).toHaveFocus()
  })

  it('does not prefill a multi-line selection', () => {
    render(<NoteContentPanel {...reader} noteContentData={{ ...reader.noteContentData, content: 'one\ntwo' }} />)
    const markdown = screen.getByTestId('readonly-markdown')
    const range = document.createRange()
    range.selectNodeContents(markdown)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    fireEvent.keyDown(markdown, { key: 'f', ctrlKey: true })
    expect(screen.getByRole('searchbox')).toHaveValue('')
  })

  it('opens unified search with the current query from the find bar and closes the bar', async () => {
    const onSearchAll = vi.fn()
    render(<NoteContentPanel {...reader} onSearchAll={onSearchAll} />)
    fireEvent.keyDown(screen.getByTestId('readonly-markdown'), { key: 'f', ctrlKey: true })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'hit' } })
    expect(await screen.findByText('1/2')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Search all notes and papers' }))
    expect(onSearchAll).toHaveBeenCalledWith('hit')
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    expect(highlights.size).toBe(0)
  })

  it('opens find from anywhere on the page except modal dialogs and the PDF panel', () => {
    render(
      <>
        <button type="button">Sidebar control</button>
        <div data-panel="pdf">
          <button type="button">PDF control</button>
        </div>
        <dialog open>
          <button type="button">Dialog control</button>
        </dialog>
        <NoteContentPanel {...reader} />
      </>,
    )
    fireEvent.keyDown(screen.getByText('PDF control'), { key: 'f', ctrlKey: true })
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    fireEvent.keyDown(screen.getByText('Dialog control'), { key: 'f', ctrlKey: true })
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    fireEvent.keyDown(screen.getByText('Sidebar control'), { key: 'f', ctrlKey: true })
    expect(screen.getByRole('searchbox')).toHaveFocus()
  })

  it('lands on the chosen occurrence with the full count when opened by a result', async () => {
    render(
      <NoteContentPanel
        {...reader}
        noteContentData={{ ...reader.noteContentData, content: 'hit one hit two hit three' }}
        searchRequest={{ noteId: note.id, query: 'hit', start: 8, requestId: 1 }}
      />,
    )
    expect(await screen.findByText('2/3')).toBeInTheDocument()
    expect(highlights.get('note-search-match')?.ranges[0].startOffset).toBe(8)
    expect(document.querySelector('[data-note-search-match]')).toHaveAttribute('data-note-search-match', 'hit')
  })

  it('waits for IME composition to finish before searching', async () => {
    render(
      <NoteContentPanel {...reader} noteContentData={{ ...reader.noteContentData, content: 'alpha beta alpha' }} />,
    )
    fireEvent.keyDown(screen.getByTestId('readonly-markdown'), { key: 'f', ctrlKey: true })
    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: 'alpha' } })
    expect(await screen.findByText('1/2')).toBeInTheDocument()
    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: 'beta' } })
    expect(input).toHaveValue('beta')
    expect(screen.getByText('1/2')).toBeInTheDocument()
    fireEvent.compositionEnd(input)
    expect(await screen.findByText('1/1')).toBeInTheDocument()
  })

  it('ignores IME Enter and Escape including the Safari 229 fallback', () => {
    render(<NoteContentPanel {...reader} searchRequest={request} />)
    const input = screen.getByRole('searchbox')
    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      fireEvent.keyDown(input, { key: 'Enter', ...composing })
      expect(screen.getByText('1/2')).toBeInTheDocument()
      fireEvent.keyDown(input, { key: 'Escape', ...composing })
      expect(input).toBeInTheDocument()
    }
  })

  it('opens at the result snippet and cycles through all read-only hits', async () => {
    render(
      <NoteContentPanel
        {...props}
        selectedNote={note}
        noteContentError={null}
        isNoteEditEnabled={false}
        searchRequest={{ noteId: note.id, query: '中文', snippet: '笔记标题\n第二个**中文**。', requestId: 1 }}
        noteContentData={{
          task_id: note.taskId,
          format: 'markdown',
          content: '中文，第二个中文',
          version: 1,
          updated_at: null,
        }}
      />,
    )
    const input = screen.getByRole('searchbox')
    expect(await screen.findByText('2/2')).toBeInTheDocument()
    expect(highlights.get('note-search-match')?.ranges[0].startOffset).toBe(6)
    expect(screen.queryByLabelText('Replace with')).toBeNull()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByText('1/2')).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(screen.getByText('2/2')).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(highlights.size).toBe(0)
  })

  it('waits for the selected body, highlights its hit and centers it again on repeated selection', async () => {
    const request = { noteId: note.id, query: 'target phrase', requestId: 1 }
    scrollTo.mockImplementationOnce(function (this: HTMLElement, { top }: ScrollToOptions) {
      this.scrollTop = top ?? 0
    })
    const base = {
      ...props,
      restoreRequest: { taskId: note.taskId, token: 1, position: {} },
      selectedNote: note,
      noteContentError: null,
      isNoteEditEnabled: false,
      searchRequest: request,
    }
    const { rerender, container } = render(<NoteContentPanel {...base} loadingNoteContent noteContentData={null} />)
    expect(screen.getByRole('status')).toHaveTextContent('Loading…')
    expect(highlights.size).toBe(0)
    const content = {
      task_id: note.taskId,
      format: 'markdown' as const,
      content: 'Before target phrase after',
      version: 1,
      updated_at: null,
    }
    rerender(<NoteContentPanel {...base} noteContentData={content} />)
    await waitFor(() => expect(highlights.get('note-search-match')?.ranges[0].toString()).toBe('target phrase'))
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 660, behavior: 'instant' })
    expect(container.firstElementChild?.scrollTop).toBe(660)
    expect(container.querySelector('[data-note-search-match]')).toHaveAttribute(
      'data-note-search-match',
      'target phrase',
    )
    rerender(
      <NoteContentPanel
        {...base}
        noteContentData={{ ...content, content: 'Edited before target phrase after', version: 2 }}
      />,
    )
    await waitFor(() => expect(highlights.get('note-search-match')?.ranges[0].toString()).toBe('target phrase'))
    expect(scrollTo).toHaveBeenCalledTimes(1)
    rerender(<NoteContentPanel {...base} searchRequest={{ ...request, requestId: 2 }} noteContentData={content} />)
    await waitFor(() => expect(scrollTo).toHaveBeenCalledTimes(2))
    rerender(<NoteContentPanel {...base} searchRequest={null} noteContentData={content} />)
    expect(highlights.size).toBe(0)
  })

  it('keeps a pending hit away from a different note body', () => {
    render(
      <NoteContentPanel
        {...props}
        selectedNote={note}
        noteContentError={null}
        isNoteEditEnabled={false}
        searchRequest={{ noteId: 'other-note', query: 'target', requestId: 1 }}
        noteContentData={{ task_id: note.taskId, format: 'markdown', content: 'target', version: 1, updated_at: null }}
      />,
    )
    expect(highlights.size).toBe(0)
    expect(scrollTo).toHaveBeenCalledTimes(0)
  })

  it('highlights the visible title when the query matches only the title', async () => {
    const searchTitleRef = createRef<HTMLHeadingElement>()
    render(
      <>
        <h1 ref={searchTitleRef}>A target phrase title</h1>
        <NoteContentPanel
          {...props}
          selectedNote={note}
          noteContentError={null}
          isNoteEditEnabled={false}
          searchTitleRef={searchTitleRef}
          searchRequest={{ noteId: note.id, query: 'target phrase', requestId: 1 }}
          noteContentData={{
            task_id: note.taskId,
            format: 'markdown',
            content: 'Body text',
            version: 1,
            updated_at: null,
          }}
        />
      </>,
    )
    await waitFor(() => expect(highlights.get('note-search-match')?.ranges[0].toString()).toBe('target phrase'))
    expect(screen.getByRole('heading')).toHaveAttribute('data-note-search-match', 'target phrase')
    expect(scrollTo).toHaveBeenCalledTimes(0)
  })

  it('locates an HTML iframe hit after load across inline elements', async () => {
    const iframeRef = { current: null as HTMLIFrameElement | null }
    const htmlNote = { ...note, id: 'task-1-note.html', fileName: 'note.html', noteType: 'html' as const }
    render(
      <NoteContentPanel
        {...props}
        iframeRef={iframeRef}
        selectedNoteId={htmlNote.id}
        selectedNote={htmlNote}
        noteContentData={null}
        noteContentError={null}
        searchRequest={{ noteId: htmlNote.id, query: 'target phrase', requestId: 1 }}
      />,
    )
    const iframe = screen.getByTitle('Note Preview') as HTMLIFrameElement
    const doc = iframe.contentDocument
    if (!doc || !iframe.contentWindow) throw new Error('iframe document missing')
    doc.open()
    doc.write('<html><body><p>Before target <strong>phrase</strong> after</p></body></html>')
    doc.close()
    Object.defineProperty(iframe.contentWindow, 'CSS', { configurable: true, value: { highlights } })
    Object.defineProperty(iframe.contentWindow, 'Highlight', { configurable: true, value: window.Highlight })
    Object.defineProperty(iframe.contentWindow, 'scrollTo', { configurable: true, value: scrollTo })
    Object.defineProperty(iframe.contentWindow.Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 800, height: 20 }),
    })
    fireEvent.load(iframe)
    await waitFor(() => expect(highlights.get('note-search-match')?.ranges[0].toString()).toBe('target phrase'))
    expect(doc.body.innerHTML).toBe('<p>Before target <strong>phrase</strong> after</p>')
    expect(scrollTo).toHaveBeenCalled()
    doc.body.innerHTML = '<p>target phrase</p><p>typeset target phrase</p>'
    expect(await screen.findByText('1/2')).toBeInTheDocument()
    expect(highlights.get('note-search-match')?.ranges[0].toString()).toBe('target phrase')
    const answer = doc.querySelectorAll('p')[1]
    const style = doc.createElement('style')
    style.textContent = '.folded { display:none }'
    doc.head.appendChild(style)
    const original = highlights.get('note-search-all')
    answer.classList.add('mineru-block-hover')
    answer.style.color = 'red'
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })
    expect(highlights.get('note-search-all')).toBe(original)
    answer.classList.add('folded')
    expect(await screen.findByText('1/1')).toBeInTheDocument()
    answer.style.display = 'block'
    expect(await screen.findByText('1/2')).toBeInTheDocument()
  })

  it('waits for the requested HTML document before using a title fallback or centering a hit', async () => {
    const iframeRef = { current: null as HTMLIFrameElement | null }
    const searchTitleRef = createRef<HTMLHeadingElement>()
    const htmlNote = { ...note, id: 'task-1-note.html', fileName: 'note.html', noteType: 'html' as const }
    const base = {
      ...props,
      iframeRef,
      selectedNoteId: htmlNote.id,
      selectedNote: htmlNote,
      noteContentData: null,
      noteContentError: null,
      searchTitleRef,
    }
    const view = (searchRequest?: { noteId: string; query: string; requestId: number }) => (
      <>
        <h1 ref={searchTitleRef}>target phrase title</h1>
        <NoteContentPanel {...base} searchRequest={searchRequest} />
      </>
    )
    const { rerender } = render(view())
    const iframe = screen.getByTitle('Note Preview') as HTMLIFrameElement
    const doc = iframe.contentDocument
    if (!doc || !iframe.contentWindow) throw new Error('iframe document missing')
    doc.open()
    doc.write('<html><body><p>Previous document</p></body></html>')
    doc.close()
    Object.defineProperty(doc, 'URL', { configurable: true, get: () => 'about:blank' })
    Object.defineProperty(doc, 'readyState', { configurable: true, get: () => 'complete' })
    rerender(view({ noteId: htmlNote.id, query: 'target phrase', requestId: 1 }))
    expect(highlights.size).toBe(0)
    doc.body.innerHTML = '<p>Loaded target <strong>phrase</strong> body</p>'
    Object.defineProperty(doc, 'URL', { configurable: true, get: () => iframe.src })
    Object.defineProperty(iframe.contentWindow, 'CSS', { configurable: true, value: { highlights } })
    Object.defineProperty(iframe.contentWindow, 'Highlight', { configurable: true, value: window.Highlight })
    Object.defineProperty(iframe.contentWindow, 'scrollTo', { configurable: true, value: scrollTo })
    Object.defineProperty(iframe.contentWindow.Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 800, height: 20 }),
    })
    fireEvent.load(iframe)
    await waitFor(() => expect(highlights.get('note-search-match')?.ranges[0].toString()).toBe('target phrase'))
    expect(scrollTo).toHaveBeenCalledTimes(1)
  })

  testChineseErrors('shows a note load failure', (message, expected) => {
    render(<NoteContentPanel {...reader} noteContentData={null} noteContentError={message} />)
    expect(screen.getByText(expected)).toBeVisible()
    expect(screen.getByRole('button', { name: '重试' })).toBeEnabled()
  })

  it.each([
    ['zh', '找不到这篇笔记。它可能在废纸篓里。你可以从左侧的废纸篓恢复，或选择另一篇笔记。'],
    ['en', 'Note not found. It may be in Trash. Restore it from Trash in the left sidebar or choose another note.'],
  ] as const)('shows how to recover a missing note in %s', (language, message) => {
    setTestLanguage(language)
    render(<NoteContentPanel {...reader} noteContentData={null} noteContentError="noteNotFound" />)
    expect(screen.getByRole('alert')).toHaveTextContent(message)
  })

  it('renders retry panel for markdown load errors', () => {
    render(
      <NoteContentPanel
        {...props}
        selectedNote={{
          id: 'task-1-note.md',
          title: 'Test',
          htmlContent: '',
          createdAt: new Date(),
          hasRecording: false,
          hasSlides: false,
          hasSubtitle: false,
          taskId: 'task-1',
          fileName: 'note.md',
          noteType: 'markdown',
        }}
        noteContentData={null}
        noteContentError={'load failed'}
      />,
    )

    expect(screen.getByText('load failed')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(props.onRetryLoadNoteContent).toHaveBeenCalledTimes(1)
  })

  it('renders markdown notes with the read-only markdown renderer when editing is disabled', () => {
    render(
      <NoteContentPanel
        {...props}
        isNoteEditEnabled={false}
        selectedNote={{
          id: 'task-1-note.md',
          title: 'Test',
          htmlContent: '',
          createdAt: new Date(),
          hasRecording: false,
          hasSlides: false,
          hasSubtitle: false,
          taskId: 'task-1',
          fileName: 'note.md',
          noteType: 'markdown',
        }}
        noteContentData={{
          task_id: 'task-1',
          format: 'markdown',
          content: 'A read-only note with $x^2$',
          version: 1,
          updated_at: new Date().toISOString(),
        }}
        noteContentError={null}
        pdfEntries={[{ hash: 'hashA', originalName: 'slides.pdf', hashName: 'hashA.pdf', pages: 4 }]}
      />,
    )

    expect(screen.getByTestId('readonly-markdown')).toHaveTextContent('A read-only note with $x^2$')
    expect(screen.getByTestId('readonly-markdown')).toHaveAttribute('data-pdf-hashes', 'hashA')
    expect(screen.queryByTestId('tiptap-editor')).not.toBeInTheDocument()
  })

  it('opens a preview when an image inside an HTML note iframe is clicked', async () => {
    const iframeRef = { current: null as HTMLIFrameElement | null }

    render(
      <NoteContentPanel
        {...props}
        iframeRef={iframeRef}
        selectedNote={{
          id: 'task-1-note.html',
          title: 'Test',
          htmlContent: '',
          createdAt: new Date(),
          hasRecording: false,
          hasSlides: false,
          hasSubtitle: false,
          taskId: 'task-1',
          fileName: 'note.html',
          noteType: 'html',
        }}
        noteContentData={null}
        noteContentError={null}
      />,
    )

    const iframe = screen.getByTitle('Note Preview') as HTMLIFrameElement
    await waitFor(() => expect(iframeRef.current).toBe(iframe))

    const iframeDoc = iframe.contentDocument
    expect(iframeDoc).toBeTruthy()
    if (!iframeDoc) throw new Error('iframe document missing')
    iframeDoc.open()
    iframeDoc.write('<!doctype html><html><body><img src="figures/chart.png" alt="chart" /></body></html>')
    iframeDoc.close()
    fireEvent.load(iframe)

    const image = iframeDoc.querySelector('img')
    if (!image) throw new Error('iframe image missing')
    expect(image).toHaveAttribute('role', 'button')
    expect(image).toHaveAttribute('tabindex', '0')
    expect(image).toHaveAttribute('aria-haspopup', 'dialog')
    expect(image).toHaveAttribute('aria-label', 'Zoom image: chart')
    image.focus()
    fireEvent.keyDown(image, { key: 'Enter' })

    let dialog = screen.getByRole('dialog', { name: 'Image preview' })
    expect(within(dialog).getByRole('img', { name: 'chart' }).getAttribute('src')).toContain('figures/chart.png')
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())
    expect(iframeDoc.activeElement).toBe(image)

    fireEvent.click(image)
    dialog = screen.getByRole('dialog', { name: 'Image preview' })
    expect(within(dialog).getByRole('img', { name: 'chart' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close image preview' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())
    expect(iframeDoc.activeElement).toBe(image)
  })

  function renderHtmlNote(iframeRef: { current: HTMLIFrameElement | null }) {
    const htmlNote = { ...note, id: 'task-1-note.html', taskId: 'task-1', fileName: 'note.html', noteType: 'html' as const }
    render(
      <NoteContentPanel
        {...props}
        iframeRef={iframeRef}
        selectedNoteId={htmlNote.id}
        selectedNote={htmlNote}
        noteContentData={null}
        noteContentError={null}
      />,
    )
    const iframe = screen.getByTitle('Note Preview') as HTMLIFrameElement
    const doc = iframe.contentDocument
    if (!doc) throw new Error('iframe document missing')
    return { iframe, doc }
  }

  function setImageLoadState(image: HTMLImageElement, state: { complete: boolean; naturalWidth: number }) {
    Object.defineProperty(image, 'complete', { configurable: true, get: () => state.complete })
    Object.defineProperty(image, 'naturalWidth', { configurable: true, get: () => state.naturalWidth })
  }

  it('shows one translated failure alert for an HTML image that failed before iframe initialization', () => {
    const iframeRef = { current: null as HTMLIFrameElement | null }
    const { iframe, doc } = renderHtmlNote(iframeRef)
    doc.open()
    doc.write('<html><body><p>Intro</p><p><img src="figures/missing.png" alt="missing diagram"></p></body></html>')
    doc.close()
    const image = doc.querySelector('img')
    if (!image) throw new Error('iframe image missing')
    setImageLoadState(image, { complete: true, naturalWidth: 0 })

    fireEvent.load(iframe)

    const alert = image.nextElementSibling
    expect(alert).not.toBeNull()
    expect(alert).toHaveAttribute('role', 'alert')
    expect(alert).toHaveAttribute('data-image-load-failure')
    expect(alert?.textContent).toBe('Failed to load image')
    expect(image).toHaveAttribute('alt', 'missing diagram')
    expect(image).not.toHaveAttribute('role')
    expect(image).not.toHaveAttribute('tabindex')
    expect(image).not.toHaveAttribute('aria-haspopup')
    fireEvent.click(image)
    fireEvent.keyDown(image, { key: 'Enter' })
    expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument()

    fireEvent.load(iframe)
    expect(doc.querySelectorAll('[data-image-load-failure]')).toHaveLength(1)
  })

  it('shows the failure alert for an HTML image failing after initialization and clears it on recovery', async () => {
    const iframeRef = { current: null as HTMLIFrameElement | null }
    const { iframe, doc } = renderHtmlNote(iframeRef)
    doc.open()
    doc.write('<html><body><p><img src="figures/chart.png" alt="chart"></p></body></html>')
    doc.close()
    const image = doc.querySelector('img')
    if (!image) throw new Error('iframe image missing')
    const state = { complete: true, naturalWidth: 120 }
    setImageLoadState(image, state)
    fireEvent.load(iframe)

    expect(image).toHaveAttribute('role', 'button')
    expect(image).toHaveAttribute('aria-label', 'Zoom image: chart')

    state.naturalWidth = 0
    fireEvent.error(image)
    const alert = image.nextElementSibling
    expect(alert).toHaveAttribute('role', 'alert')
    expect(alert).toHaveTextContent('Failed to load image')
    expect(image).not.toHaveAttribute('role')
    fireEvent.click(image)
    expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument()

    state.naturalWidth = 120
    fireEvent.load(image)
    expect(doc.querySelector('[data-image-load-failure]')).toBeNull()
    expect(image).toHaveAttribute('role', 'button')
    fireEvent.click(image)
    const dialog = screen.getByRole('dialog', { name: 'Image preview' })
    expect(within(dialog).getByRole('img', { name: 'chart' }).getAttribute('src')).toContain('figures/chart.png')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close image preview' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())
  })

  it('keeps a failed image in a cross-image iframe selection and cleans the rendered HTML', () => {
    const iframeRef = { current: null as HTMLIFrameElement | null }
    const onEditorTextSelect = props.onEditorTextSelect as ReturnType<typeof vi.fn>
    onEditorTextSelect.mockClear()
    const { iframe, doc } = renderHtmlNote(iframeRef)
    doc.open()
    doc.write(
      '<html><body><p>Before <img src="slides_img/page_001.png" alt="chart"><span role="alert" data-image-load-failure="">Failed to load image</span> after</p></body></html>',
    )
    doc.close()
    const image = doc.querySelector('img')
    const paragraph = doc.querySelector('p')
    if (!image || !paragraph) throw new Error('iframe selection fixture missing')
    setImageLoadState(image, { complete: true, naturalWidth: 0 })
    fireEvent.load(iframe)
    expect(image.nextElementSibling).toHaveAttribute('data-image-load-failure')

    const range = doc.createRange()
    range.setStart(paragraph.firstChild as Text, 0)
    range.setEnd(paragraph.lastChild as Text, (paragraph.lastChild as Text).length)
    const selection = iframe.contentWindow?.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    paragraph.dispatchEvent(new iframe.contentWindow!.MouseEvent('mouseup', { bubbles: true }))

    expect(onEditorTextSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        html: expect.stringContaining('<img src="slides_img/page_001.png" alt="chart">'),
        text: 'Before Failed to load image after',
      }),
    )
    const context = onEditorTextSelect.mock.calls.at(-1)?.[0] as { html: string; text: string }
    expect(context.html).not.toContain('data-image-load-failure')
    expect(context.html).not.toContain('Failed to load image')
  })

  it('offers retry in place of the selection prompt after the initial list fails', () => {
    setTestLanguage('zh')
    const error = { cause: new Error('Document storage is temporarily unavailable'), retry: vi.fn(), loading: false }
    const empty = { ...props, selectedNote: null, selectedNoteId: null, noteContentData: null, noteContentError: null }
    const { rerender } = render(<NoteContentPanel {...empty} initialNotesError={error} />)
    expect(screen.queryByText('未选择笔记')).not.toBeInTheDocument()
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('笔记列表加载失败。文档存储暂时不可用。请稍后重试。')
    fireEvent.click(within(alert).getByText('重试'))
    expect(error.retry).toHaveBeenCalledTimes(1)
    rerender(<NoteContentPanel {...empty} initialNotesError={{ ...error, loading: true }} />)
    expect(screen.getByText('重试')).toBeDisabled()
  })

  it('shows the empty-course state and opens the upload dialog from its button', () => {
    const onNewNote = vi.fn()
    render(
      <NoteContentPanel
        {...props}
        selectedNote={null}
        noteContentData={null}
        noteContentError={null}
        courseEmpty
        onNewNote={onNewNote}
      />,
    )

    expect(screen.getByRole('heading', { name: 'No notes in this course yet' })).toBeVisible()
    expect(screen.getByText('Upload lecture materials to generate study notes')).toBeVisible()
    const button = screen.getByRole('button', { name: 'Upload materials' })
    expect(button.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    fireEvent.click(button)
    expect(onNewNote).toHaveBeenCalledTimes(1)
  })

  it('asks for a model setup with a settings link when no catalog source offers a usable model', () => {
    modelCatalogState = {
      status: 'ready',
      sources: [
        {
          source: 'off',
          provider_id: 'pi',
          endpoint_id: 'off',
          label: 'Off',
          kind: 'endpoint',
          driver: 'openai_chat',
          is_default: true,
          usable: false,
          code: 'endpoint_disabled',
          reason: 'Endpoint disabled.',
          models: [],
        },
        {
          source: 'nomodels',
          provider_id: 'pi',
          endpoint_id: 'nomodels',
          label: 'No models',
          kind: 'endpoint',
          driver: 'openai_chat',
          is_default: false,
          usable: true,
          code: '',
          reason: '',
          models: [],
        },
      ],
    }
    render(
      <NoteContentPanel
        {...props}
        selectedNote={null}
        noteContentData={null}
        noteContentError={null}
        courseEmpty
      />,
    )

    expect(
      screen.getByText('Set up a model first: notes, Chat and translation need one.'),
    ).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Open model settings' }))
    expect(mockNavigate).toHaveBeenCalledWith('/setting?section=models')
  })

  it('omits the model setup line when the catalog offers a usable model', () => {
    modelCatalogState = {
      status: 'ready',
      sources: [
        {
          source: 'ready',
          provider_id: 'pi',
          endpoint_id: 'ready',
          label: 'Ready',
          kind: 'endpoint',
          driver: 'openai_chat',
          is_default: true,
          usable: true,
          code: '',
          reason: '',
          models: [
            { id: 'm', label: 'm', thinking_options: [], blocked: {} },
          ],
        },
      ],
    }
    render(
      <NoteContentPanel
        {...props}
        selectedNote={null}
        noteContentData={null}
        noteContentError={null}
        courseEmpty
      />,
    )

    expect(
      screen.queryByText('Set up a model first: notes, Chat and translation need one.'),
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open model settings' })).not.toBeInTheDocument()
  })

  it('omits the model setup line when only an external Agent offers a usable model', () => {
    modelCatalogState = {
      status: 'ready',
      sources: [
        {
          source: 'agent:codex',
          provider_id: 'codex',
          endpoint_id: '',
          label: 'Codex',
          kind: 'agent',
          driver: '',
          is_default: false,
          usable: true,
          code: '',
          reason: '',
          models: [
            { id: 'gpt-5-codex', label: 'GPT 5 Codex', thinking_options: [], blocked: {} },
          ],
        },
      ],
    }
    render(
      <NoteContentPanel
        {...props}
        selectedNote={null}
        noteContentData={null}
        noteContentError={null}
        courseEmpty
      />,
    )

    expect(
      screen.queryByText('Set up a model first: notes, Chat and translation need one.'),
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open model settings' })).not.toBeInTheDocument()
  })

  it.each([
    ['hosted edition', () => { localAuthMode = false }],
    ['catalog still loading', () => {
      modelCatalogState = { status: 'loading', sources: [] }
    }],
  ])('omits the model setup line for the %s', (_name, arrange) => {
    arrange()
    render(
      <NoteContentPanel
        {...props}
        selectedNote={null}
        noteContentData={null}
        noteContentError={null}
        courseEmpty
      />,
    )

    expect(
      screen.queryByText('Set up a model first: notes, Chat and translation need one.'),
    ).not.toBeInTheDocument()
  })

  it('keeps the default empty state when the course has notes but none is selected', () => {
    render(<NoteContentPanel {...props} selectedNote={null} noteContentData={null} noteContentError={null} />)

    expect(screen.getByRole('heading', { name: 'Choose a note from the sidebar' })).toBeVisible()
    expect(screen.queryByText('No note selected')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Upload materials' })).not.toBeInTheDocument()
  })

  it('shows the generating card instead of the empty-course state while the card is open', () => {
    render(
      <NoteContentPanel
        {...props}
        selectedNote={null}
        noteContentData={null}
        noteContentError={null}
        courseEmpty
        selectedGeneratingNoteId="gen-1"
        selectedGeneratingNote={{ id: 'gen-1' } as never}
      />,
    )

    expect(screen.getByTestId('generating-note-panel')).toBeInTheDocument()
    expect(screen.queryByText('No notes in this course yet')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Upload materials' })).not.toBeInTheDocument()
  })

  it('preserves paragraph, list and table separators when selecting across a failed iframe image', () => {
    const iframeRef = { current: null as HTMLIFrameElement | null }
    const onEditorTextSelect = props.onEditorTextSelect as ReturnType<typeof vi.fn>
    onEditorTextSelect.mockClear()
    const { iframe, doc } = renderHtmlNote(iframeRef)
    doc.open()
    doc.write(
      '<html><body><p>Alpha paragraph one.</p>\n<ul><li>item one</li>\n<li>item two</li></ul>\n<table><tbody><tr><td>left</td><td>right</td></tr></tbody></table>\n<p><img src="slides_img/page_001.png" alt="chart"></p>\n<p>Omega paragraph end.</p></body></html>',
    )
    doc.close()
    const image = doc.querySelector('img')
    if (!image) throw new Error('iframe image missing')
    setImageLoadState(image, { complete: true, naturalWidth: 0 })
    fireEvent.load(iframe)
    const alert = image.nextElementSibling
    expect(alert).toHaveAttribute('data-image-load-failure')
    expect((alert as HTMLElement).style.userSelect).toBe('none')

    const paragraphs = doc.querySelectorAll('p')
    const range = doc.createRange()
    range.setStart(paragraphs[0].firstChild as Text, 0)
    range.setEnd(paragraphs[paragraphs.length - 1].firstChild as Text, (paragraphs[paragraphs.length - 1].firstChild as Text).length)
    const selection = iframe.contentWindow?.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    paragraphs[0].dispatchEvent(new iframe.contentWindow!.MouseEvent('mouseup', { bubbles: true }))

    const context = onEditorTextSelect.mock.calls.at(-1)?.[0] as { html: string; text: string }
    expect(context).toBeTruthy()
    expect(context.html).toContain('<img src="slides_img/page_001.png" alt="chart">')
    expect(context.html).not.toContain('data-image-load-failure')
    expect(context.text.split('\n')).toEqual(
      expect.arrayContaining(['Alpha paragraph one.', 'item one', 'item two', 'Omega paragraph end.']),
    )
  })
})
