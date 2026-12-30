import { createRef, forwardRef, useImperativeHandle } from 'react'
import { fireEvent, render as renderUi, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NotificationProvider } from '../../components/NotificationSystem'
import { NoteContentPanel } from './NoteContentPanel'
import { registerVibeSelectionHandler } from '../../lib/vibeSelectionBridge'
import type { TiptapEditorRef } from '../../components/TiptapEditor'

const render = (ui: React.ReactElement) => renderUi(ui, { wrapper: NotificationProvider })

const panzoomInstance = vi.hoisted(() => ({ destroy: vi.fn(), zoomWithWheel: vi.fn() }))
const markdownProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }))
const tiptapProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }))

vi.mock('@panzoom/panzoom', () => ({ default: vi.fn(() => panzoomInstance) }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? '')) : key,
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
      listNoteHighlights: vi.fn().mockResolvedValue({ highlights: [] }),
      matchKnowledgeText: vi.fn().mockResolvedValue({ point_count: 0, matches: [] }),
      getToolbarPreferences: vi.fn().mockResolvedValue({ preferences: null }),
      saveToolbarPreferences: vi.fn(async (document: unknown) => ({ preferences: document })),
      regenerateChapterStream: vi.fn(),
    },
  }
})

const IMAGE_SRC = '/api/html_notes/task/task-1/file/slides_img/page_001.png'
const IMAGE_ALT = 'Lecture chart'

function imageSource(opener: HTMLElement) {
  return { src: IMAGE_SRC, alt: IMAGE_ALT, opener, sourceUrl: IMAGE_SRC }
}

vi.mock('../../components/MarkdownRenderer', () => ({
  MarkdownRenderer: (props: Record<string, unknown>) => {
    markdownProps.current = props
    const onPreviewImage = props.onPreviewImage as ((image: ReturnType<typeof imageSource>) => void) | undefined
    return (
      <div data-testid="readonly-markdown">
        <p>Intro paragraph</p>
        {onPreviewImage && (
          <img
            data-testid="note-image"
            src={IMAGE_SRC}
            alt={IMAGE_ALT}
            role="button"
            tabIndex={0}
            aria-label={`Zoom image: ${IMAGE_ALT}`}
            onClick={(event) => onPreviewImage(imageSource(event.currentTarget))}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              onPreviewImage(imageSource(event.currentTarget))
            }}
          />
        )}
      </div>
    )
  },
}))

vi.mock('../../components/TiptapEditor', () => ({
  TiptapEditor: forwardRef(function MockTiptapEditor(props: Record<string, unknown>, ref) {
    tiptapProps.current = props
    const onPreviewImage = props.onPreviewImage as ((image: ReturnType<typeof imageSource>) => void) | undefined
    useImperativeHandle(
      ref,
      () =>
        ({
          getEditor: () => null,
          getHTML: () => '',
          getJSON: () => ({ type: 'doc', content: [] }),
          getText: () => '',
          setContent: () => undefined,
          focus: () => undefined,
          save: async () => true,
          getSaveStatus: () => 'idle',
          savedMarkdown: () => null,
          markdown: () => '',
          replaceMatches: () => false,
        }) as unknown as TiptapEditorRef,
    )
    return (
      <div data-testid="tiptap-editor">
        {onPreviewImage && (
          <button type="button" onClick={(event) => onPreviewImage(imageSource(event.currentTarget))}>
            Edit image
          </button>
        )}
      </div>
    )
  }),
}))
vi.mock('./GeneratingNotePanel', () => ({ GeneratingNotePanel: () => null }))

function makeProps(overrides: Record<string, unknown> = {}) {
  const onAddToChat = vi.fn()
  const openPanel = vi.fn()
  const setUrlNode = vi.fn()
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
  const value = {
    selectedNote: note,
    selectedNoteId: note.id,
    selectedGeneratingNote: undefined,
    selectedGeneratingNoteId: null,
    noteContentData: {
      task_id: 'task-1',
      format: 'markdown',
      content: 'Intro paragraph',
      version: 1,
      updated_at: null,
    },
    loadingNoteContent: false,
    noteContentError: null,
    isNoteEditEnabled: false,
    imageDescriptions: {
      slides: { page_001: { brief_summary: 'A bar chart comparing training runs' } },
      frames: null,
    },
    retrySelection: null,
    defaultModel: '',
    provider: 'openai',
    iframeRef: createRef<HTMLIFrameElement>(),
    tiptapEditorRef: createRef<TiptapEditorRef>(),
    onRetryModelSelect: vi.fn(),
    onRetryStage: vi.fn(),
    onFailedImagesUpdate: vi.fn(),
    onSkipFailedAndGenerate: vi.fn(),
    onEditorTextSelect: vi.fn(),
    onNoteContentDataChange: vi.fn(),
    onClearMarkdownCache: vi.fn(),
    onAddToChat,
    onRetryLoadNoteContent: vi.fn(),
    pdfEntries: [],
    mineruBlocks: [],
    onMineruBlockHover: vi.fn(),
    onMineruBlockClick: vi.fn(),
    openPanel,
    isPanelVisible: () => false,
    setUrlNode,
    mobilePanel: null,
    ...overrides,
  }
  return { props: value, onAddToChat, openPanel, setUrlNode, note }
}

describe('NoteContentPanel image preview', () => {
  let unregisterVibe: (() => void) | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    unregisterVibe?.()
    unregisterVibe = undefined
  })

  afterEach(() => {
    unregisterVibe?.()
    unregisterVibe = undefined
  })

  it('explains a note image in Chat with its alt, description, and file name', async () => {
    const { props, onAddToChat, openPanel } = makeProps()
    render(<NoteContentPanel {...props} />)

    fireEvent.click(await screen.findByTestId('note-image'))
    const dialog = screen.getByRole('dialog', { name: 'Image preview' })
    const toolbar = within(dialog).getByRole('toolbar', { name: 'Image actions' })
    expect(
      within(toolbar)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual(['Zoom out', 'Zoom in', 'Explain this image', 'Copy image', 'Download', 'Close image preview'])
    expect(within(toolbar).queryByRole('button', { name: 'Add to board' })).not.toBeInTheDocument()

    fireEvent.click(within(toolbar).getByRole('button', { name: 'Explain this image' }))
    expect(onAddToChat).toHaveBeenCalledWith(
      expect.objectContaining({
        html: expect.stringContaining('Lecture chart'),
        text: expect.stringContaining('[Image: A bar chart comparing training runs]'),
      }),
    )
    expect(onAddToChat.mock.calls[0][0].html).toContain('A bar chart comparing training runs')
    expect(onAddToChat.mock.calls[0][0].text).toContain('page_001.png')
    expect(openPanel).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument()
  })

  it('asks Vibe about a note image as a diagram anchor near its paragraph', async () => {
    const passages: Array<{ text: string; source?: string; start?: number; reference?: string }> = []
    unregisterVibe = registerVibeSelectionHandler((passage, taskId) => {
      passages.push({ ...passage, taskId } as (typeof passages)[number])
    })
    const { props, openPanel, setUrlNode } = makeProps()
    render(<NoteContentPanel {...props} />)

    fireEvent.click(await screen.findByTestId('note-image'))
    const toolbar = within(screen.getByRole('dialog', { name: 'Image preview' })).getByRole('toolbar', {
      name: 'Image actions',
    })
    expect(within(toolbar).getByRole('button', { name: 'Ask Vibe' })).toBeInTheDocument()
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Ask Vibe' }))

    await waitFor(() => expect(passages).toHaveLength(1))
    expect(passages[0]).toMatchObject({
      source: 'diagram',
      text: expect.stringContaining('Lecture chart'),
      reference: 'Intro paragraph',
    })
    expect(passages[0].text).toContain('A bar chart comparing training runs')
    expect(passages[0].text).toContain('page_001.png')
    expect(passages[0].start).toBeGreaterThanOrEqual(0)
    expect(openPanel).toHaveBeenCalledWith('vibe')
    expect(setUrlNode).toHaveBeenCalledWith(undefined, 'vibe')
    expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument()
  })

  it('hides Ask Vibe in the note preview when the Vibe Study plugin is unavailable', async () => {
    const { props } = makeProps()
    render(<NoteContentPanel {...props} />)

    fireEvent.click(await screen.findByTestId('note-image'))
    const toolbar = within(screen.getByRole('dialog', { name: 'Image preview' })).getByRole('toolbar', {
      name: 'Image actions',
    })
    expect(within(toolbar).queryByRole('button', { name: 'Ask Vibe' })).not.toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Explain this image' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Copy image' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Download' })).toBeInTheDocument()
  })

  it('opens the shared preview from an editable note image', async () => {
    const { props } = makeProps({ isNoteEditEnabled: true })
    render(<NoteContentPanel {...props} />)

    expect(typeof tiptapProps.current?.onPreviewImage).toBe('function')
    fireEvent.click(screen.getByRole('button', { name: 'Edit image' }))
    expect(screen.getByRole('dialog', { name: 'Image preview' })).toBeInTheDocument()
    const toolbar = within(screen.getByRole('dialog', { name: 'Image preview' })).getByRole('toolbar', {
      name: 'Image actions',
    })
    expect(within(toolbar).getByRole('button', { name: 'Explain this image' })).toBeInTheDocument()
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Close image preview' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())
  })

  it('closes the preview when another note is selected', async () => {
    const { props, note } = makeProps()
    const view = render(<NoteContentPanel {...props} />)
    fireEvent.click(await screen.findByTestId('note-image'))
    expect(screen.getByRole('dialog', { name: 'Image preview' })).toBeInTheDocument()

    const nextNote = { ...note, id: 'task-2-note.md', taskId: 'task-2', fileName: 'note2.md' }
    view.rerender(
      <NoteContentPanel
        {...props}
        selectedNote={nextNote}
        selectedNoteId={nextNote.id}
        noteContentData={{ task_id: 'task-2', format: 'markdown', content: 'Next', version: 1, updated_at: null }}
      />,
    )
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())
  })

  it('passes the preview callback into the read-only Markdown renderer', async () => {
    const { props } = makeProps()
    render(<NoteContentPanel {...props} />)
    await screen.findByTestId('readonly-markdown')
    expect(typeof markdownProps.current?.onPreviewImage).toBe('function')
  })

  it('omits an image failure alert from the Ask Vibe reference in an HTML note', async () => {
    const passages: Array<{ reference?: string }> = []
    unregisterVibe = registerVibeSelectionHandler((passage) => {
      passages.push({ reference: passage.reference })
    })
    const iframeRef = createRef<HTMLIFrameElement>()
    const htmlNote = {
      id: 'task-1-note.html',
      title: 'Test',
      htmlContent: '',
      createdAt: new Date(),
      hasRecording: false,
      hasSlides: false,
      hasSubtitle: false,
      taskId: 'task-1',
      fileName: 'note.html',
      noteType: 'html' as const,
    }
    const { props } = makeProps({
      selectedNote: htmlNote,
      selectedNoteId: htmlNote.id,
      noteContentData: null,
      iframeRef,
    })
    render(<NoteContentPanel {...props} />)
    const iframe = screen.getByTitle('Note Preview') as HTMLIFrameElement
    const doc = iframe.contentDocument
    if (!doc) throw new Error('iframe document missing')
    doc.open()
    doc.write(
      '<html><body><p>Figure caption <img src="figures/chart.png" alt="chart"><span role="alert" data-image-load-failure>Failed to load image</span></p></body></html>',
    )
    doc.close()
    const image = doc.querySelector('img')
    if (!image) throw new Error('iframe image missing')
    Object.defineProperty(image, 'complete', { configurable: true, get: () => true })
    Object.defineProperty(image, 'naturalWidth', { configurable: true, get: () => 120 })
    fireEvent.load(iframe)

    fireEvent.click(image)
    const dialog = screen.getByRole('dialog', { name: 'Image preview' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Ask Vibe' }))
    await waitFor(() => expect(passages).toHaveLength(1))
    expect(passages[0].reference).toBe('Figure caption')
  })
})
