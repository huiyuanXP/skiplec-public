import { createRef, type ComponentProps } from 'react'
import { emitMineruBlockHover, MINERU_BLOCK_HOVER_CLASS } from '../../lib/mineruBlockEvents'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TiptapEditorRef } from '../../components/TiptapEditor'
import { NotificationProvider } from '../../components/NotificationSystem'
import { GlobalSearch } from '../../components/GlobalSearch/GlobalSearch'
import { NoteContentPanel } from './NoteContentPanel'
import { htmlToMarkdown } from '../../utils/markdownConverter'

vi.mock('@panzoom/panzoom', () => ({ default: vi.fn(() => ({ destroy: vi.fn(), zoomWithWheel: vi.fn() })) }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => params[name] ?? '') : key,
  }),
}))
vi.mock('../../services/api', async () => {
  const client = await vi.importActual<typeof import('../../services/api/client')>('../../services/api/client')
  return {
    API_BASE_URL: '/api',
    ApiError: client.ApiError,
    authFetch: client.authFetch,
    getAuthHeaders: client.getAuthHeaders,
    apiService: {
      searchAll: vi.fn(async () => ({ groups: [] })),
      listPaperFolders: vi.fn(async () => []),
      listNoteHighlights: vi.fn(async () => ({ highlights: [] })),
    },
  }
})
vi.mock('../../components/AuthImage', () => ({
  AuthImage: ({ onAuthError: _onAuthError, ...props }: Record<string, unknown>) => <img {...props} />,
}))
vi.mock('./GeneratingNotePanel', () => ({ GeneratingNotePanel: () => null }))
vi.mock('../../lib/mermaid', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/mermaid')>()),
  renderMermaidSvg: vi.fn(async () => '<svg data-testid="mermaid-svg"></svg>'),
}))

function renderNote(
  content = '# Editable note\n\nA paragraph with $x^2$.',
  taskId = 'task-1',
  overrides: Partial<ComponentProps<typeof NoteContentPanel>> = {},
) {
  const editorRef = createRef<TiptapEditorRef>()
  const onNoteContentDataChange = vi.fn()
  const onClearMarkdownCache = vi.fn()
  const props = {
    selectedNote: {
      id: `${taskId}-note.md`,
      title: 'Test',
      htmlContent: '',
      createdAt: new Date(),
      hasRecording: false,
      hasSlides: false,
      hasSubtitle: false,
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
    isNoteEditEnabled: true,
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
    onClearMarkdownCache,
    onAddToChat: vi.fn(),
    onRetryLoadNoteContent: vi.fn(),
    pdfEntries: [],
    mineruBlocks: [],
    onMineruBlockHover: vi.fn(),
    onMineruBlockClick: vi.fn(),
    ...overrides,
  }
  return { ...render(<NoteContentPanel {...props} />, { wrapper: NotificationProvider }), editorRef, props }
}

function createClipboardData() {
  const data = new Map<string, string>()
  return {
    setData: (type: string, value: string) => data.set(type, value),
    clearData: (type?: string) => (type ? data.delete(type) : data.clear()),
    getData: (type: string) => data.get(type) ?? '',
    files: [],
    items: [],
    get types() {
      return [...data.keys()]
    },
  }
}

describe('Notes editing', () => {
  beforeEach(() => {
    Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 100, height: 20 }),
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() })
    vi.stubEnv('VITE_ENABLE_NOTE_EDIT', 'true')
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ version: 8, saved_at: new Date().toISOString() }) }),
    )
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
  })
  afterEach(() => {
    Reflect.deleteProperty(document, 'execCommand')
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('shows editing tools and saves edits with version, math, citations and relative media intact', async () => {
    const markdown =
      '# Editable note\n\nA paragraph with $x^2$.\n\n![Chart](slides_img/chart.png)\n\n<span data-citation="" data-hash="abc" data-page="2" data-label="p.2">p.2</span>'
    const { editorRef, container, props } = renderNote(markdown)
    await waitFor(() => expect(container.querySelector('[contenteditable="true"]')).toBeInTheDocument())
    expect(screen.queryByRole('toolbar', { name: 'Formatting' })).not.toBeInTheDocument()
    const formatting = screen.getByRole('button', { name: 'Formatting' })
    fireEvent.click(formatting)
    expect(screen.getByRole('button', { name: 'Bold (Ctrl+B)' })).toHaveAttribute('data-tooltip')
    expect(screen.getByRole('button', { name: 'Undo (Ctrl+Z)' })).toHaveAttribute('data-tooltip')
    expect(screen.getByRole('button', { name: 'Inline formula' })).toHaveAttribute('data-tooltip')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('toolbar', { name: 'Formatting' })).not.toBeInTheDocument()
    expect(formatting).toHaveFocus()
    expect(container.querySelector('.katex')).toBeInTheDocument()
    const chart = await screen.findByRole('button', { name: 'Zoom image: Chart' })
    const htmlBeforePreview = editorRef.current?.getHTML()
    chart.focus()
    fireEvent.keyDown(chart, { key: 'Enter' })
    expect(screen.getByRole('dialog', { name: 'Image preview' })).toBeInTheDocument()
    expect(editorRef.current?.getHTML()).toBe(htmlBeforePreview)
    expect(screen.queryByRole('toolbar', { name: 'Selection toolbar' })).not.toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())
    expect(chart).toHaveFocus()
    const jump = vi.fn()
    window.addEventListener('citation-jump', jump)
    fireEvent.click(screen.getByRole('button', { name: 'p.2' }))
    expect(jump).toHaveBeenCalled()
    window.removeEventListener('citation-jump', jump)
    act(() => editorRef.current?.setContent(editorRef.current.getHTML().replace('Editable note', 'Updated note')))
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    const [url, init] = vi.mocked(fetch).mock.calls[0]
    expect(url).toBe('/api/html_notes/task/task-1/note')
    const payload = JSON.parse(init?.body as string)
    expect(payload.version).toBe(7)
    expect(payload.source).toBeUndefined()
    expect(payload.content).toBe(markdown.replace('Editable note', 'Updated note'))
    await waitFor(() => expect(props.onClearMarkdownCache).toHaveBeenCalledWith('task-1'))
    expect(props.onNoteContentDataChange).toHaveBeenCalled()
  })

  it('cuts all content as Markdown and saves the pasted ProseMirror HTML with relative image paths', async () => {
    const { editorRef } = renderNote(
      'Formula $x^2$.\n\n![Chart](slides_img/chart.png)\n\n<span data-citation="" data-hash="abc" data-page="2" data-label="p.2">p.2</span>\n\n```mermaid\ngraph LR\n A --> B\n```',
    )
    await screen.findByTestId('mermaid-svg')
    const editor = editorRef.current?.getEditor()
    if (!editor) throw new Error('Editor did not mount')
    const root = editor.view.dom
    act(() => {
      root.focus()
      // A round trip of the saved snapshot skips the save request.
      editor.commands.insertContentAt(1, 'New ')
      editor.commands.selectAll()
    })
    const clipboardData = createClipboardData()
    expect(fireEvent.cut(root, { clipboardData })).toBe(false)
    expect(editor.isEmpty).toBe(true)
    expect(clipboardData.getData('text/plain')).toContain('![Chart](/api/html_notes/task/task-1/file/slides_img/chart.png)')
    expect(clipboardData.getData('text/plain')).toContain('$x^2$')
    expect(clipboardData.getData('text/html')).toContain('<img src="/api/html_notes/task/task-1/file/slides_img/chart.png"')
    expect(clipboardData.getData('text/html')).toContain('data-pm-slice')

    clipboardData.clearData('text/plain')
    fireEvent.paste(root, { clipboardData })
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    const payload = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string)
    expect(payload.content).toContain('![Chart](slides_img/chart.png)')
    expect(payload.content).toContain('$x^2$')
    expect(payload.content).toContain('New Formula')
    expect(payload.content).toContain('data-citation')
    expect(payload.content).toContain('```mermaid')
  })

  it('keeps another task’s image out of this note’s summaries in preview quotes', async () => {
    const src = '/api/html_notes/task/task-2/file/slides_img/page_001.png'
    const { props } = renderNote(`![Chart](${src})`, 'task-1', {
      imageDescriptions: { slides: { page_001: { brief_summary: 'Task 1 chart' } }, frames: null },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Zoom image: Chart' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Explain this image' }))
    expect(props.onAddToChat).toHaveBeenCalledWith({
      html: expect.stringContaining(src),
      text: 'Chart\npage_001.png',
    })
  })

  it('pastes toolbar Copy HTML as an image and formula and saves a relative path', async () => {
    const clipboardData = createClipboardData()
    document.execCommand = (command) => {
      if (command !== 'copy') return false
      const start = document.getSelection()!.getRangeAt(0).startContainer
      fireEvent.copy(start instanceof Element ? start : start.parentElement!, { clipboardData })
      return true
    }
    const original = 'Before $x^2$.\n\n![Chart](slides_img/page_001.png "Title")\n\nAfter.'
    const { editorRef } = renderNote(original, 'task-1', {
      imageDescriptions: { slides: { page_001: { brief_summary: 'Lecture chart summary' } }, frames: null },
    })
    await screen.findByRole('button', { name: 'Zoom image: Chart' })
    const editor = editorRef.current?.getEditor()
    if (!editor) throw new Error('Editor did not mount')
    const root = editor.view.dom
    act(() => {
      root.focus()
      editor.commands.selectAll()
    })
    fireEvent.mouseUp(root)
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Copy' }))
    const markdown = clipboardData.getData('text/plain')
    const html = clipboardData.getData('text/html')
    expect(html).toContain('<img src="/api/html_notes/task/task-1/file/slides_img/page_001.png"')
    expect(markdown).toContain('![Chart](/api/html_notes/task/task-1/file/slides_img/page_001.png "Title")')
    expect(markdown).toContain('[Image: Lecture chart summary]')
    expect(html).toContain('data-pm-slice')
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1)
      editor.commands.splitBlock()
    })
    clipboardData.clearData('text/plain')
    fireEvent.paste(root, { clipboardData })
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    const { content } = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string)
    expect(content).toBe(`${original}\n\n${original}`)
  })

  it('copies and quotes the original image when the selection crosses an image that failed to load', async () => {
    const { container, props } = renderNote('Before the chart.\n\n![Chart](slides_img/chart.png)\n\nAfter the chart.')
    fireEvent.error(await screen.findByRole('button', { name: 'Zoom image: Chart' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load image')

    const editor = container.querySelector<HTMLElement>('.tiptap')!
    const range = document.createRange()
    range.selectNodeContents(editor)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    const setData = vi.fn()
    const copy = new Event('copy', { bubbles: true, cancelable: true })
    Object.defineProperty(copy, 'clipboardData', { value: { setData, clearData: vi.fn() } })
    fireEvent(editor, copy)
    const copied = setData.mock.calls.filter(([type]) => type === 'text/plain').at(-1)?.[1] as string
    expect(copied).toContain('![Chart](/api/html_notes/task/task-1/file/slides_img/chart.png)')
    expect(copied).toContain('Before the chart.')
    expect(copied).toContain('After the chart.')
    expect(copied).not.toContain('Failed to load image')

    fireEvent.mouseUp(editor)
    await waitFor(() => expect(props.onEditorTextSelect).toHaveBeenCalled())
    const quoted = vi.mocked(props.onEditorTextSelect).mock.calls.at(-1)?.[0] as { html: string }
    expect(quoted.html).toContain('<img src="/api/html_notes/task/task-1/file/slides_img/chart.png" alt="Chart">')
    expect(quoted.html).not.toContain('Failed to load image')
    selection.removeAllRanges()
  })

  it('renders video citation capsules and frame time capsules in the editor and keeps them on save', async () => {
    const jump = vi.fn()
    window.addEventListener('video-jump', jump)
    try {
      const { container, editorRef } = renderNote(
        '# Video note\n\n![Frame](frames/frame_01_30.jpg)\n\n<span data-video-citation="" data-time="90" data-label="Intro" data-video="lecture.mp4"></span>',
        'task-1',
        { hasVideo: true },
      )
      await waitFor(() => expect(container.querySelector('[contenteditable="true"]')).toBeInTheDocument())

      const explicit = await screen.findByRole('button', { name: 'Jump to Intro in video' })
      expect(explicit).toHaveAttribute('data-video-file', 'lecture.mp4')
      fireEvent.click(explicit)
      expect(jump.mock.calls[0][0].detail).toEqual({ fileName: 'lecture.mp4', time: 90, label: 'Intro' })

      const frame = await screen.findByRole('button', { name: 'Jump to 01:30 in video' })
      expect(frame).toHaveAttribute('data-video-time', '90')
      fireEvent.click(frame)
      expect(jump.mock.calls[1][0].detail).toEqual({ fileName: '', time: 90, label: '01:30' })

      act(() => editorRef.current?.setContent(editorRef.current.getHTML().replace('Video note', 'Updated video note')))
      fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
      await waitFor(() => expect(fetch).toHaveBeenCalled())
      const [, init] = vi.mocked(fetch).mock.calls[0]
      const payload = JSON.parse(init?.body as string)
      expect(payload.content).toContain('![Frame](frames/frame_01_30.jpg)')
      expect(payload.content).toContain('data-video-citation')
      expect(payload.content).toContain('data-time="90"')
      expect(payload.content).toContain('data-label="Intro"')
      expect(payload.content).toContain('data-video="lecture.mp4"')
    } finally {
      window.removeEventListener('video-jump', jump)
    }
  })

  it('makes video citations clickable when the manifest arrives after the editor mounts', async () => {
    const { container, props, rerender } = renderNote(
      '# Video note\n\n![Frame](frames/frame_01_30.jpg)\n\n<span data-video-citation="" data-time="90" data-label="Intro" data-video="lecture.mp4"></span>',
      'task-1',
      { hasVideo: false },
    )
    await waitFor(() => expect(container.querySelector('[contenteditable="true"]')).toBeInTheDocument())
    const editorElement = container.querySelector('[contenteditable="true"]')
    expect(screen.queryAllByRole('button', { name: /Jump to .* in video/ })).toHaveLength(0)

    rerender(<NoteContentPanel {...props} hasVideo />)

    expect(await screen.findByRole('button', { name: 'Jump to Intro in video' })).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Jump to 01:30 in video' })).toBeInTheDocument()
    expect(container.querySelector('[contenteditable="true"]')).toBe(editorElement)
  })

  it('keeps video citations non-interactive when the note has no video', async () => {
    const jump = vi.fn()
    window.addEventListener('video-jump', jump)
    try {
      const { container } = renderNote(
        '# Video note\n\n![Frame](frames/frame_01_30.jpg)\n\n<span data-video-citation="" data-time="90" data-label="Intro" data-video="lecture.mp4"></span>',
        'task-1',
        { hasVideo: false },
      )
      await waitFor(() => expect(container.querySelector('[contenteditable="true"]')).toBeInTheDocument())
      expect(screen.queryAllByRole('button', { name: /Jump to .* in video/ })).toHaveLength(0)
      fireEvent.click(screen.getByText('Intro'))
      expect(jump).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('video-jump', jump)
    }
  })

  it('keeps readonly markdown video citations non-interactive when the note has no video', async () => {
    renderNote(
      'Watch <span data-video-citation="" data-time="90" data-label="Intro" data-video="lecture.mp4"></span> now',
      'task-1',
      { isNoteEditEnabled: false, hasVideo: false },
    )
    expect(await screen.findByText('Intro')).toBeInTheDocument()
    expect(screen.queryAllByRole('button', { name: /Jump to .* in video/ })).toHaveLength(0)
  })

  it('shows the current save state next to formatting in the note header and retries failed saves', async () => {
    const host = render(<header />).getByRole('banner')
    const { editorRef } = renderNote('Draft', 'task-1', { editorControlsHost: host })
    const controls = within(host)
    expect(await controls.findByRole('button', { name: 'Formatting' })).toBeInTheDocument()
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ detail: 'Storage unavailable' }),
    } as Response)
    act(() => editorRef.current?.setContent('<p>First draft</p>'))
    fireEvent.click(controls.getByRole('button', { name: 'Save' }))
    const retry = await controls.findByRole('button', { name: 'Retry' })
    expect(controls.getByRole('status')).toHaveTextContent('Save failed')
    fireEvent.click(retry)
    await waitFor(() => expect(controls.getByRole('status')).toHaveTextContent('Saved'))
    act(() => editorRef.current?.setContent('<p>Next draft</p>'))
    expect(controls.getByRole('status')).not.toHaveTextContent('Saved')
  })

  it.each([
    {
      content: 'x <span data-citation="" data-hash="abc" data-page="2" data-label="p.2">p.2</span> x x',
      query: 'x', index: 2, count: '3 of 3', action: 'Replace current', saved: /<\/span> x Y$/,
    },
    {
      content: 'foobar\n\nfoo\n\nbar',
      query: 'foobar', index: 0, count: '1 of 1', action: 'Replace all', saved: /^Y\n\nfoo\n\nbar$/,
    },
  ])('saves the exact This document selection for $action', async ({ content, query, index, count, action, saved }) => {
    const { container, props, rerender } = renderNote(content)
    const root = () => container.querySelector<HTMLElement>('.tiptap')
    await waitFor(() => expect(root()).toBeInTheDocument())
    const dialog = render(
      <GlobalSearch
        open
        notes={[]}
        courses={[]}
        folders={[]}
        selectedNote={props.selectedNote}
        onOpen={vi.fn()}
        onClose={vi.fn()}
        onOpenResult={vi.fn()}
        thisDocument={{
          kind: 'note',
          root,
          reveal: (query, start) => {
            const searchRequest = { noteId: props.selectedNote.id, query, start, requestId: 1 }
            rerender(<NoteContentPanel {...props} searchRequest={searchRequest} />)
          },
        }}
      />,
    )
    fireEvent.change(screen.getByRole('combobox', { name: 'Quick switcher' }), { target: { value: query } })
    fireEvent.click(within(screen.getByRole('listbox')).getAllByRole('option')[index])
    dialog.unmount()
    expect(within(screen.getByRole('search')).getByRole('status')).toHaveTextContent(count)
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    fireEvent.change(screen.getByLabelText('Replace with'), { target: { value: 'Y' } })
    fireEvent.click(screen.getByText(action))
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)).content).toMatch(saved)
  })

  it('replaces prose without touching rendered Mermaid labels', async () => {
    const { renderMermaidSvg } = await import('../../lib/mermaid')
    vi.mocked(renderMermaidSvg).mockResolvedValueOnce('<svg data-testid="mermaid-svg"><text>target</text></svg>')
    const { editorRef } = renderNote('target target\n\n```mermaid\ngraph LR\n A[target] --> B\n```')
    const diagram = await screen.findByTestId('mermaid-svg')
    fireEvent.keyDown(diagram, { key: 'f', ctrlKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'target' } })
    fireEvent.change(screen.getByLabelText('Replace with'), { target: { value: 'done' } })
    const button = screen.getByText('Replace all')
    await waitFor(() => expect(button).toBeEnabled())
    fireEvent.click(button)
    expect(editorRef.current?.getHTML()).toContain('<p>done done</p>')
    expect(diagram).toHaveTextContent('target')
    expect(editorRef.current?.getHTML()).toContain('A[target]')
  })

  it('saves text typed just before an immediate replacement as an edit', async () => {
    const { container, editorRef } = renderNote('old')
    const root = await waitFor(
      () =>
        container.querySelector<HTMLElement & { editor: import('@tiptap/core').Editor }>('.tiptap') ?? Promise.reject(),
    )
    act(() => {
      root.editor.commands.insertContentAt(4, ' typed')
    })
    expect(editorRef.current?.getText()).toContain('typed')
    fireEvent.keyDown(root, { key: 'f', ctrlKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'old' } })
    fireEvent.change(screen.getByLabelText('Replace with'), { target: { value: 'new' } })
    const replace = screen.getByText('Replace current')
    await waitFor(() => expect(replace).toBeEnabled())
    fireEvent.click(replace)

    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1))
    const [call] = vi.mocked(fetch).mock.calls
    const body = JSON.parse(String(call[1]?.body)) as {
      content: string
      source?: string
      before_replace_content?: string
    }
    expect(body.content).toContain('new')
    expect(body.content).toContain('typed')
    expect(body.source).toBeUndefined()
    expect(body.before_replace_content).toBeUndefined()
  })

  it.each(['Enter', 'paste'])('clears the passage on a document edit from %s', async (method) => {
    const { container, editorRef } = renderNote('hit passage', 'task-1', {
      searchRequest: { noteId: 'task-1-note.md', query: 'passage', start: 4, passage: true, requestId: 1 },
    })
    const root = await waitFor(() => container.querySelector<HTMLElement>('.tiptap') ?? Promise.reject())
    await waitFor(() => expect(root).toHaveAttribute('data-note-search-match', 'passage'))
    root.focus()
    if (method === 'Enter') {
      fireEvent.keyDown(root, { key: 'Enter', code: 'Enter', keyCode: 13 })
      expect(root.querySelectorAll('p')).toHaveLength(2)
    } else {
      fireEvent.paste(root, {
        clipboardData: {
          getData: (type: string) => (type === 'text/plain' ? 'pasted' : ''),
          files: [],
          items: [],
          types: ['text/plain'],
        },
      })
      expect(editorRef.current?.getText()).toContain('pasted')
    }
    await waitFor(() => expect(root).not.toHaveAttribute('data-note-search-match'))
  })

  async function openFind(content = 'hit hit') {
    const view = renderNote(content)
    const root = await waitFor(() => view.container.querySelector<HTMLElement>('.tiptap') ?? Promise.reject())
    root.focus()
    fireEvent.keyDown(root, { key: 'f', ctrlKey: true })
    const input = screen.getByRole('searchbox')
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    fireEvent.change(input, { target: { value: 'hit' } })
    await waitFor(() => expect(screen.getByText('Replace current')).toBeEnabled())
    return { ...view, root, input }
  }

  it('keeps replace fields behind a toggle in edit mode', async () => {
    const { container } = renderNote('hit')
    const root = await waitFor(() => container.querySelector<HTMLElement>('.tiptap') ?? Promise.reject())
    root.focus()
    fireEvent.keyDown(root, { key: 'f', ctrlKey: true })
    expect(screen.queryByLabelText('Replace with')).toBeNull()
    const toggle = screen.getByRole('button', { name: 'Replace' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)
    expect(screen.getByLabelText('Replace with')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Hide replace' })).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Hide replace' }))
    expect(screen.queryByLabelText('Replace with')).toBeNull()
  })

  it('keeps local find and its current hit through reader and editor switches', async () => {
    const { props, rerender, input } = await openFind()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByText('2 of 2')).toBeInTheDocument()
    rerender(<NoteContentPanel {...props} isNoteEditEnabled={false} />)
    expect(screen.getByRole('searchbox')).toHaveValue('hit')
    expect(await screen.findByText('2 of 2')).toBeInTheDocument()
    expect(screen.queryByLabelText('Replace with')).toBeNull()
    rerender(<NoteContentPanel {...props} />)
    expect(await screen.findByText('2 of 2')).toBeInTheDocument()
    expect(screen.getByText('Replace current')).toBeEnabled()
  })

  it('refocuses an open find input from the editor', async () => {
    const { root, input } = await openFind()
    root.focus()
    fireEvent.keyDown(root, { key: 'f', ctrlKey: true })
    expect(input).toHaveFocus()
  })

  it('replaces the current hit on Enter in the replacement field', async () => {
    const { editorRef } = await openFind()
    const field = screen.getByLabelText('Replace with')
    fireEvent.change(field, { target: { value: 'done' } })
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 })
    expect(editorRef.current?.getText()).toBe('hit hit')
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(editorRef.current?.getText()).toBe('done hit')
  })

  it('disables replace all above the hit limit', async () => {
    await openFind('hit '.repeat(2001))
    expect(screen.getByText('Replace all')).toBeDisabled()
    expect(screen.getByText('1 of 2000+')).toBeInTheDocument()
  })

  it('reports rejected replacements and clears the alert when the hit disappears', async () => {
    const { editorRef } = await openFind()
    if (!editorRef.current) throw new Error('missing editor')
    vi.spyOn(editorRef.current, 'replaceMatches').mockReturnValue(false)
    fireEvent.click(screen.getByText('Replace all'))
    expect(screen.getByRole('alert')).toHaveTextContent('Only editable text can be replaced')
    expect(editorRef.current.getText()).toBe('hit hit')
    act(() => editorRef.current?.setContent('<p>gone</p>'))
    await screen.findByText('No matches')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('undoes typing immediately after replacement independently', async () => {
    const { container, editorRef } = renderNote('old')
    const root = await waitFor(
      () =>
        container.querySelector<HTMLElement & { editor: import('@tiptap/core').Editor }>('.tiptap') ?? Promise.reject(),
    )
    fireEvent.keyDown(root, { key: 'f', ctrlKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'old' } })
    fireEvent.change(screen.getByLabelText('Replace with'), { target: { value: 'new' } })
    const replace = screen.getByText('Replace current')
    await waitFor(() => expect(replace).toBeEnabled())
    fireEvent.click(replace)
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })
    act(() => {
      root.editor.commands.insertContentAt(4, '!')
    })
    expect(editorRef.current?.getText()).toBe('new!')
    fireEvent.keyDown(root, { key: 'z', ctrlKey: true })
    expect(editorRef.current?.getText()).toBe('new')
    fireEvent.keyDown(root, { key: 'z', ctrlKey: true })
    expect(editorRef.current?.getText()).toBe('old')
  })

  it('replaces a single hit and undoes a batch independently, returning focus on Escape', async () => {
    const { container, editorRef } = renderNote('中**文** 中文 中文')
    const root = await waitFor(() => container.querySelector<HTMLElement>('.tiptap') ?? Promise.reject())
    root.focus()
    fireEvent.keyDown(root, { key: 'f', ctrlKey: true })
    const input = screen.getByRole('searchbox')
    expect(input).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    fireEvent.change(input, { target: { value: '中文' } })
    fireEvent.change(screen.getByLabelText('Replace with'), { target: { value: '新' } })
    const replace = screen.getByText('Replace current')
    await waitFor(() => expect(replace).toBeEnabled())
    fireEvent.click(replace)
    expect(editorRef.current?.getText()).toBe('新 中文 中文')
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1))
    const single = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string)
    expect(single.source).toBeUndefined()
    expect(single.before_replace_content).toBeUndefined()
    fireEvent.click(screen.getByText('Replace all'))
    expect(editorRef.current?.getText()).toBe('新 新 新')
    await waitFor(() => {
      const calls = vi.mocked(fetch).mock.calls
      expect(calls).toHaveLength(2)
      expect(JSON.parse(calls[1][1]?.body as string).source).toBe('replace')
    })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(root).toHaveFocus()
    fireEvent.keyDown(root, { key: 'z', ctrlKey: true })
    expect(editorRef.current?.getText()).toBe('新 中文 中文')
    fireEvent.keyDown(root, { key: 'z', ctrlKey: true })
    expect(editorRef.current?.getText()).toBe('中文 中文 中文')

    fireEvent.keyDown(root, { key: 'f', metaKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '中文' } })
    fireEvent.change(screen.getByLabelText('Replace with'), { target: { value: '新中文' } })
    const next = screen.getByText('Replace current')
    await waitFor(() => expect(next).toBeEnabled())
    fireEvent.click(next)
    fireEvent.click(next)
    expect(editorRef.current?.getText()).toBe('新中文 新中文 中文')
  })

  it('highlights an inline-spanning editor hit and saves the original note markup', async () => {
    const highlights = new Map<string, { ranges: Range[] }>()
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
    const scrollTo = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: scrollTo })
    const { editorRef } = renderNote('Before target **phrase** after', 'task-1', {
      searchRequest: { noteId: 'task-1-note.md', query: 'target phrase', requestId: 1 },
    })
    await waitFor(() => expect(highlights.get('note-search-match')?.ranges[0].toString()).toBe('target phrase'))
    expect(scrollTo).toHaveBeenCalledTimes(1)
    expect(editorRef.current?.getHTML()).toBe('<p>Before target <strong>phrase</strong> after</p>')
    act(() => editorRef.current?.setContent(editorRef.current.getHTML().replace('Before', 'Edited')))
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string)).toEqual({
      content: 'Edited target **phrase** after',
      version: 7,
    })
  })

  it('retains tables and shared-media placeholders when saving surrounding text edits', async () => {
    const { editorRef } = renderNote(
      'Before\n\n| Topic | Value |\n| --- | --- |\n| Physics | 42 |\n\n<div data-shared-media-placeholder="audio">Shared recording</div>\n\n<span data-shared-citation-placeholder="slide">Shared slide</span>',
    )
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    act(() => editorRef.current?.setContent(editorRef.current.getHTML().replace('Before', 'After')))
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    const payload = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string)
    expect(payload.content).toContain('| Topic | Value |')
    expect(payload.content).toContain('| Physics | 42 |')
    expect(payload.content).toContain('data-shared-media-placeholder="audio"')
    expect(payload.content).toContain('data-shared-citation-placeholder="slide"')
  })
  it('links editable paragraphs to PDF block hover and selection', async () => {
    const { container, props } = renderNote('Physics explains motion.', 'task-1', {
      mineruBlocks: [
        { id: 'block-1', text: 'Physics explains motion.', pageIndex: 0, type: 'text', bbox: [0, 0, 1, 1] },
      ],
    })
    await waitFor(() => expect(container.querySelector('[data-mineru-block-id="block-1"]')).toBeInTheDocument())
    const paragraph = container.querySelector('[data-mineru-block-id="block-1"]')!
    fireEvent.mouseOver(paragraph)
    expect(props.onMineruBlockHover).toHaveBeenCalledWith('block-1', 'note')
    fireEvent.click(paragraph)
    expect(props.onMineruBlockClick).toHaveBeenCalledWith('block-1', 'note')
    act(() => emitMineruBlockHover('block-1', 'pdf'))
    expect(paragraph).toHaveClass(MINERU_BLOCK_HOVER_CLASS)
  })
  it('reloads server content after a conflict and saves subsequent edits with the restored version', async () => {
    const { editorRef, props } = renderNote('Initial note')
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    const fetcher = vi.mocked(fetch)
    fetcher.mockResolvedValueOnce({
      ok: false,
      status: 409,
      headers: new Headers({ 'X-Server-Version': '12' }),
      json: async () => ({ detail: 'Version conflict' }),
    } as Response)
    fetcher.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        task_id: 'task-1',
        format: 'markdown',
        content: '# Server note\n\nFormula $y^2$ and ![Chart](slides_img/chart.png)',
        version: 12,
        updated_at: '2026-10-06T12:00:00Z',
      }),
    } as Response)
    fetcher.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ version: 13, saved_at: '2026-10-06T12:01:00Z' }),
    } as Response)
    act(() => editorRef.current?.setContent('<p>Local draft</p>'))
    await act(async () => {
      expect(await editorRef.current?.save()).toBe(false)
    })
    expect(screen.getByText('This note changed in another place')).toBeInTheDocument()
    expect(screen.getByText(/the saved version is now 12/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Load the saved version' }))
    await waitFor(() => expect(editorRef.current?.getText()).toContain('Server note'))
    expect(screen.queryByText('This note changed in another place')).not.toBeInTheDocument()
    expect(editorRef.current?.getHTML()).toContain('data-latex="y^2"')
    expect(editorRef.current?.getHTML()).toContain('/api/html_notes/task/task-1/file/slides_img/chart.png')
    expect(fetcher.mock.calls[1][0]).toBe('/api/html_notes/task/task-1/content')
    expect(props.onNoteContentDataChange).toHaveBeenCalled()
    await act(async () => {
      expect(await editorRef.current?.save()).toBe(true)
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
    act(() => editorRef.current?.setContent('<p>Edited server note</p>'))
    await act(async () => {
      expect(await editorRef.current?.save()).toBe(true)
    })
    expect(JSON.parse(fetcher.mock.calls[2][1]?.body as string)).toEqual({ content: 'Edited server note', version: 12 })
  })

  it('renders mermaid blocks as diagrams, follows #heading links, and saves both unchanged', async () => {
    const { renderMermaidSvg } = await import('../../lib/mermaid')
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    const { editorRef, container } = renderNote(
      [
        '# 第一节',
        '',
        '见 [人类引导学习（一）：对齐目标、RLHF 与 PPO](#人类引导学习一对齐目标rlhf-与-ppo)。',
        '',
        '```mermaid',
        'graph LR',
        '    A[rules] --> B[values]',
        '```',
        '',
        '## 人类引导学习（一）：对齐目标、RLHF 与 PPO',
        '',
        '正文。',
      ].join('\n'),
    )

    expect(await screen.findByTestId('mermaid-svg')).toBeInTheDocument()
    const [source, dark] = vi.mocked(renderMermaidSvg).mock.lastCall ?? []
    expect(source.trim()).toBe('graph LR\n    A[rules] --> B[values]')
    expect(dark).toBe(false)

    fireEvent.click(screen.getByText('人类引导学习（一）：对齐目标、RLHF 与 PPO', { selector: 'a' }))
    const target = container.querySelector('h2')
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView.mock.instances[0]).toBe(target)

    const markdown = htmlToMarkdown(editorRef.current?.getHTML() ?? '')
    expect(markdown).toMatch(/```mermaid\ngraph LR\n {4}A\[rules\] --> B\[values\]\n+```/)
    expect(decodeURIComponent(markdown)).toContain(
      '[人类引导学习（一）：对齐目标、RLHF 与 PPO](#人类引导学习一对齐目标rlhf-与-ppo)',
    )
  })

  it('saves with the new version after the editor remounts from a reload', async () => {
    const { container, props, rerender, editorRef } = renderNote('# Old note')
    await waitFor(() => expect(container.querySelector('[contenteditable="true"]')).toBeInTheDocument())

    rerender(<NoteContentPanel {...props} loadingNoteContent />)
    expect(container.querySelector('[contenteditable="true"]')).not.toBeInTheDocument()

    rerender(
      <NoteContentPanel
        {...props}
        noteContentData={{ ...props.noteContentData, content: '# Renamed note', version: 9 }}
      />,
    )
    await waitFor(() => expect(container.querySelector('[contenteditable="true"]')).toBeInTheDocument())

    act(() => editorRef.current?.setContent('<p>Edited after rename</p>'))
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    const payload = JSON.parse(vi.mocked(fetch).mock.calls.at(-1)![1]?.body as string)
    expect(payload.version).toBe(9)
  })

  it('keeps the last saved markdown when typing continues and the next save fails', async () => {
    const { editorRef, props } = renderNote('# Note')
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    const fetcher = vi.mocked(fetch)
    const first = Promise.withResolvers<Response>()
    fetcher.mockImplementationOnce(() => first.promise)
    fetcher.mockImplementationOnce(
      async () =>
        ({
          ok: false,
          status: 500,
          headers: new Headers(),
          json: async () => ({ detail: 'save failed' }),
        }) as Response,
    )

    act(() => editorRef.current?.setContent('<p>Saved B</p>'))
    let saving!: Promise<boolean>
    act(() => {
      saving = editorRef.current!.save()
    })
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))

    act(() => editorRef.current?.setContent('<p>Unsaved C</p>'))
    let saved = false
    await act(async () => {
      first.resolve({
        ok: true,
        json: async () => ({ version: 8, saved_at: '2026-12-29T00:00:00Z' }),
      } as Response)
      saved = await saving
    })
    if (saved) {
      await act(async () => {
        expect(await editorRef.current?.save()).toBe(false)
      })
    }
    expect(fetcher).toHaveBeenCalledTimes(2)

    const update = props.onNoteContentDataChange.mock.calls.at(-1)?.[0] as
      | ((previous: typeof props.noteContentData) => typeof props.noteContentData)
      | undefined
    expect(update).toBeDefined()
    const updated = update!(props.noteContentData)
    expect(updated?.version).toBe(8)
    expect(updated?.content).toBe('Saved B')
  })
})
