import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '../../test/pointerEvent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NotificationProvider } from '../../components/NotificationSystem'
import { getButton } from '../../test/buttonQueries'
import { registerPaperPanel } from '../../platform/workbenchPanels'
import { renderSlotTree, settleLazyContent, type SlotHarnessOptions } from '../../test/slotHarness'
import { PaperReader } from './PaperReader'
import {
  ALL_PAPER_PANELS,
  clearPaperLayoutStorage,
  panelSection,
  paperPanelIcon,
  paperReaderProps,
  setPaperViewportWidth,
  showDesktopPanel,
  storedPaperLayout,
  storedPaperLayoutRaw,
  trackPaperReader,
  unmountPaperReader,
  visibleDesktopPanels,
  writePaperLayout,
  type StoredPaperLayout,
} from './paperTestHelpers'

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ search: '', key: 'test' }),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string | number>) =>
      key.replace(/{{(\w+)}}/g, (_, name: string) => String(values?.[name] ?? '')),
  }),
}))

const lifecycle = vi.hoisted(() => ({ pdfMounts: 0, chatMounts: 0, crashChat: false }))

const api = vi.hoisted(() => ({
  listDocuments: vi.fn(),
  getMarkdown: vi.fn(),
  getPdfManifest: vi.fn(),
  getMineruLayout: vi.fn(),
  getTranslations: vi.fn(),
  generateTranslations: vi.fn(),
  getTranslationOptions: vi.fn(),
  getLensWorkspace: vi.fn(),
  saveLensWorkspace: vi.fn(),
  listCourses: vi.fn(),
  listPaperFolders: vi.fn(),
  uploadDocument: vi.fn(),
  deleteDocument: vi.fn(),
  locateLensAnnotations: vi.fn(),
  exportHtml: vi.fn(),
  exportPdf: vi.fn(),
  listAnnotations: vi.fn(),
  deleteTranslations: vi.fn(),
  retryParse: vi.fn(),
  restoreTrashItem: vi.fn(),
  listTrash: vi.fn(),
  deleteTrashItem: vi.fn(),
  emptyTrash: vi.fn(),
  renameDocument: vi.fn(),
  moveDocumentToCourse: vi.fn(),
  getProgress: vi.fn(),
  reportProgress: vi.fn(),
  reorderPapers: vi.fn(),
}))

vi.mock('../../contexts/EndpointConfigContext', () => ({
  useEndpointConfig: () => ({
    endpointId: 'openai',
    config: { selectedModels: ['gpt-4o-mini'] },
    availableModels: [{ id: 'gpt-4o-mini', name: 'gpt-4o-mini' }],
    chatModels: [{ id: 'gpt-4o-mini', name: 'gpt-4o-mini', endpoint_id: 'openai' }],
  }),
}))

vi.mock('../../services/api', () => ({
  API_BASE_URL: '/api',
  authFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
  getAuthHeaders: () => ({ Authorization: 'Bearer token' }),
  hasPaperReaderDocumentListCache: () => false,
  apiService: {
    listPaperReaderDocuments: api.listDocuments,
    getPaperReaderMarkdownContent: api.getMarkdown,
    getPaperReaderPdfManifest: api.getPdfManifest,
    getPaperReaderMineruLayout: api.getMineruLayout,
    getPaperReaderTranslations: api.getTranslations,
    generatePaperReaderTranslations: api.generateTranslations,
    getPaperReaderTranslationOptions: api.getTranslationOptions,
    getPaperReaderLensWorkspace: api.getLensWorkspace,
    savePaperReaderLensWorkspace: api.saveLensWorkspace,
    listCourses: api.listCourses,
    listPaperFolders: api.listPaperFolders,
    uploadPaperReaderDocument: api.uploadDocument,
    deletePaperReaderDocument: api.deleteDocument,
    locatePaperReaderLensAnnotations: api.locateLensAnnotations,
    exportPaperReaderHtml: api.exportHtml,
    exportPaperReaderPdf: api.exportPdf,
    listPaperReaderAnnotations: api.listAnnotations,
    deletePaperReaderTranslations: api.deleteTranslations,
    retryPaperReaderParse: api.retryParse,
    restoreTrashItem: api.restoreTrashItem,
    listTrash: api.listTrash,
    deleteTrashItem: api.deleteTrashItem,
    emptyTrash: api.emptyTrash,
    renamePaperReaderDocument: api.renameDocument,
    movePaperReaderDocumentToCourse: api.moveDocumentToCourse,
    getPaperProgress: api.getProgress,
    reportPaperReading: api.reportProgress,
    reorderPapers: api.reorderPapers,
  },
}))

vi.mock('../../components/SidebarPdfViewer/SidebarPdfViewer', async () => {
  const React = await import('react')
  return {
    SidebarPdfViewer: ({
      pdfUrl,
      jumpRequest,
      onBlockClick,
    }: {
      pdfUrl: string
      jumpRequest: { page: number; blockId?: string; requestId: number } | null
      onBlockClick: (id: string, source: string) => void
    }) => {
      React.useEffect(() => {
        lifecycle.pdfMounts += 1
      }, [])
      return (
        <div>
          <div data-testid="sidebar-pdf-viewer" data-jump-page={jumpRequest?.page ?? ''}>
            {pdfUrl}
          </div>
          <button type="button" onClick={() => onBlockClick('p1-b1', 'pdf')}>
            Jump to note from PDF
          </button>
        </div>
      )
    },
  }
})

vi.mock('../../components/ChatInterface', async () => {
  const React = await import('react')
  return {
    ChatInterface: ({
      taskId,
      noteId,
      autoConfirmQuotedContext,
    }: {
      taskId: string | null
      noteId: string | null
      autoConfirmQuotedContext?: boolean
    }) => {
      React.useEffect(() => {
        lifecycle.chatMounts += 1
      }, [])
      const [draft, setDraft] = React.useState('')
      if (lifecycle.crashChat) throw new Error('Chat crashed')
      return (
        <div data-testid="chat-interface" data-auto-confirm={autoConfirmQuotedContext ? 'true' : 'false'}>
          {taskId}:{noteId}
          <input aria-label="Chat draft" value={draft} onChange={(event) => setDraft(event.target.value)} />
        </div>
      )
    },
  }
})

vi.mock('../../components/MarkdownRenderer', () => ({
  MarkdownRenderer: ({
    content,
    mineruBlocks = [],
    onMineruBlockClick,
  }: {
    content: string
    mineruBlocks?: Array<{ id: string; text: string }>
    onMineruBlockClick?: (id: string, source: string) => void
  }) => (
    <div className="markdown-renderer" data-testid="markdown-renderer">
      <p>{content}</p>
      {mineruBlocks.map((block) => (
        <p
          key={block.id}
          data-mineru-block-id={block.id}
          onClick={() => onMineruBlockClick?.(block.id, 'note')}
        >
          {block.text}
        </p>
      ))}
    </div>
  ),
}))

function renderPaperReader(options?: SlotHarnessOptions) {
  const view = renderSlotTree(
    (props) => (
      <NotificationProvider>
        <PaperReader {...paperReaderProps(props)} />
      </NotificationProvider>
    ),
    options,
  )
  return trackPaperReader(view)
}

function visibleMobilePanels(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"] section'))
    .filter((section) => !section.hidden)
    .map((section) => section.getAttribute('aria-label') ?? '')
}

describe('PaperReader layout', () => {
  const restoreRangeRects: Array<() => void> = []

  function createDomRect(top: number, bottom: number, left = 200, right = 300): DOMRect {
    return {
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
      top,
      right,
      bottom,
      left,
      toJSON: () => ({}),
    } as DOMRect
  }

  function stubRangeRects(): void {
    const rect = createDomRect(100, 120)
    const prototype = Range.prototype as Range & {
      getClientRects?: () => DOMRectList
      getBoundingClientRect?: () => DOMRect
    }
    const originalGetClientRects = prototype.getClientRects
    const originalGetBoundingClientRect = prototype.getBoundingClientRect
    Object.defineProperty(prototype, 'getClientRects', {
      configurable: true,
      value: vi.fn(() => [rect] as unknown as DOMRectList),
    })
    Object.defineProperty(prototype, 'getBoundingClientRect', {
      configurable: true,
      value: vi.fn(() => rect),
    })
    restoreRangeRects.push(() => {
      if (originalGetClientRects) {
        Object.defineProperty(prototype, 'getClientRects', {
          configurable: true,
          value: originalGetClientRects,
        })
      } else {
        Reflect.deleteProperty(prototype, 'getClientRects')
      }
      if (originalGetBoundingClientRect) {
        Object.defineProperty(prototype, 'getBoundingClientRect', {
          configurable: true,
          value: originalGetBoundingClientRect,
        })
      } else {
        Reflect.deleteProperty(prototype, 'getBoundingClientRect')
      }
    })
  }

  function selectParagraph(text = 'Linked paper paragraph'): void {
    const paragraph = screen.getByText(text, { selector: 'p' })
    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(paragraph)
    selection?.removeAllRanges()
    selection?.addRange(range)
    fireEvent.mouseUp(paragraph)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    window.sessionStorage.clear()
    clearPaperLayoutStorage()
    window.history.replaceState({}, '', '/')
    lifecycle.pdfMounts = 0
    lifecycle.chatMounts = 0
    lifecycle.crashChat = false
    setPaperViewportWidth(1440)
    api.listDocuments.mockResolvedValue([
      { task_id: 'task-paper', file_name: 'paper.md', display_name: 'First Paper', mtime: 2, created_at: '' },
      { task_id: 'task-b', file_name: 'other.md', display_name: 'Second Paper', mtime: 1, created_at: '' },
    ])
    api.getMarkdown.mockImplementation(async (taskId: string) => `# Content of ${taskId}`)
    api.getPdfManifest.mockResolvedValue({
      pdfhash: { original_name: 'paper.pdf', hash_name: 'pdfhash.pdf', pages: 3 },
    })
    api.getMineruLayout.mockResolvedValue({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            {
              id: 'p1-b1',
              pageIndex: 0,
              type: 'text',
              bbox: [0, 0, 10, 10],
              text: 'Linked paper paragraph',
              isTranslatableText: true,
            },
            {
              id: 'p1-b2',
              pageIndex: 0,
              type: 'text',
              bbox: [0, 10, 10, 20],
              text: 'Second paper paragraph',
              isTranslatableText: true,
            },
          ],
        },
      ],
      source_file: null,
    })
    api.getTranslations.mockResolvedValue({ translations: {} })
    api.deleteTranslations.mockImplementation(async (taskId: string) => ({ success: true, trash_id: taskId }))
    api.generateTranslations.mockResolvedValue({ translations: {} })
    api.getTranslationOptions.mockResolvedValue({
      translate_tables: true,
      translate_mineru_non_translatable_text: true,
      table_skip_word_threshold: 3,
      force_translate_table_header_edges: true,
    })
    api.getLensWorkspace.mockImplementation(async (taskId: string) => ({
      task_id: taskId,
      version: 0,
      workspace: { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } },
      paper_created_at: '',
    }))
    api.saveLensWorkspace.mockImplementation(
      async (
        taskId: string,
        _baseVersion: number,
        _paperCreatedAt: string,
        workspace: Record<string, unknown>,
      ) => ({
        task_id: taskId,
        version: 1,
        workspace,
        paper_created_at: '',
      }),
    )
    api.listCourses.mockResolvedValue([])
    api.listPaperFolders.mockResolvedValue([])
    api.getProgress.mockImplementation(async (paperId: string) => ({
      paper_id: paperId,
      read_fraction: 0,
      opened: false,
    }))
    api.reportProgress.mockImplementation(async (paperId: string, value: number) => ({
      paper_id: paperId,
      read_fraction: value,
      opened: true,
    }))
    api.reorderPapers.mockResolvedValue({ success: true })
  })

  afterEach(() => {
    unmountPaperReader()
    for (const restore of restoreRangeRects.splice(0)) restore()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    clearPaperLayoutStorage()
  })

  it('opens an extra registered paper panel without showing note-only panels', async () => {
    const user = userEvent.setup()
    renderPaperReader({
      setup(ctx) {
        registerPaperPanel(ctx, {
          id: 'references',
          labelKey: 'References',
          icon: () => <span data-testid="references-icon" />,
          defaultSlot: 'left',
          order: 5,
          component: ({ chat }) => <div>References for {chat.noteId}</div>,
        })
      },
    })
    await settleLazyContent()
    const icon = screen.getByRole('button', { name: 'References' })
    expect(within(icon).getByTestId('references-icon')).toBeVisible()
    for (const id of ['video', 'map', 'vibe']) {
      expect(document.querySelector(`[data-panel-icon="${id}"]`)).toBeNull()
    }
    await user.click(icon)
    expect(await screen.findByText('References for paper/task-paper')).toBeVisible()
  })

  it('keeps the paper and Files usable when a registered paper panel crashes', async () => {
    const user = userEvent.setup()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const error = new Error('Panel crashed')
    const onEntryError = vi.fn()
    renderPaperReader({
      setup(ctx) {
        ctx.slots.onEntryError(onEntryError)
        registerPaperPanel(ctx, {
          id: 'broken',
          labelKey: 'Broken',
          icon: () => null,
          defaultSlot: 'right',
          order: 5,
          component: () => {
            throw error
          },
        })
      },
    })
    await settleLazyContent()
    await user.click(screen.getByRole('button', { name: 'Broken' }))
    expect(onEntryError).toHaveBeenCalledWith('paper.panel', expect.anything(), error, expect.anything())
    expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('# Content of task-paper')
    await user.click(getButton(document.body, 'Second Paper'))
    expect(await screen.findByText('# Content of task-b')).toBeVisible()
  })

  it('keeps the paper and Files usable when the registered Chat panel crashes', async () => {
    const user = userEvent.setup()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    lifecycle.crashChat = true
    renderPaperReader()
    await settleLazyContent()
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load this panel.')
    expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('# Content of task-paper')
    await user.click(getButton(document.body, 'Second Paper'))
    expect(await screen.findByText('# Content of task-b')).toBeVisible()
  })

  it('starts with Files on the left and Chat on the right, with all five panel icons', async () => {
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    expect(visibleDesktopPanels()).toEqual(['files', 'chat'])
    expect(panelSection('files')).toBeVisible()
    expect(panelSection('chat')).toBeVisible()
    expect(screen.queryByRole('region', { name: 'PDF' })).not.toBeInTheDocument()
    for (const panel of ALL_PAPER_PANELS) expect(paperPanelIcon(panel)).toBeInTheDocument()
    expect(paperPanelIcon('files')).toHaveAttribute('aria-pressed', 'true')
    expect(paperPanelIcon('pdf')).toHaveAttribute('aria-pressed', 'false')
    expect(paperPanelIcon('figures')).toHaveAttribute('aria-pressed', 'false')
    expect(paperPanelIcon('notes')).toHaveAttribute('aria-pressed', 'false')
    expect(paperPanelIcon('chat')).toHaveAttribute('aria-pressed', 'true')
  })

  it('moves PDF to the right, splits it with Chat, resizes and collapses, restores on remount, and resets', async () => {
    setPaperViewportWidth(1920)
    const user = userEvent.setup()
    const first = renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    fireEvent.keyDown(paperPanelIcon('pdf'), { code: 'KeyR', altKey: true, shiftKey: true })
    expect(
      within(screen.getByRole('toolbar', { name: 'Right panels' })).getByRole('button', { name: 'PDF' }),
    ).toBeInTheDocument()
    expect(
      within(screen.getByRole('toolbar', { name: 'Left panels' })).queryByRole('button', { name: 'PDF' }),
    ).not.toBeInTheDocument()
    expect(panelSection('pdf')).toBeVisible()

    await user.keyboard('{Shift>}')
    await user.click(paperPanelIcon('chat'))
    await user.keyboard('{/Shift}')
    expect(screen.getByRole('separator', { name: 'Resize the split between Chat and PDF' })).toHaveAttribute(
      'aria-orientation',
      'horizontal',
    )
    expect(panelSection('pdf')).toBeVisible()
    expect(panelSection('chat')).toBeVisible()

    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const right = this.matches?.('[data-slot="right"]') ?? false
      const width = right ? 720 : 0
      const height = right ? 600 : 0
      return {
        left: 0,
        top: 0,
        width,
        height,
        right: width,
        bottom: height,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect
    })
    try {
      const at = (clientX: number) => ({ button: 0, isPrimary: true, pointerId: 1, clientX })
      fireEvent.pointerDown(screen.getByRole('separator', { name: 'Resize chat panel' }), at(1000))
      fireEvent.pointerMove(window, at(900))
      fireEvent.pointerUp(window, at(900))
    } finally {
      rectSpy.mockRestore()
    }
    await waitFor(() => {
      expect(document.querySelector<HTMLElement>('[data-slot="right"]')?.style.width).toBe('820px')
    })
    expect(storedPaperLayout().slots.right.size).toBe(820)

    await user.click(getButton(document.body, 'Collapse right panel'))
    expect(panelSection('pdf')).not.toBeVisible()
    expect(panelSection('chat')).not.toBeVisible()
    expect(paperPanelIcon('pdf')).toHaveAttribute('aria-pressed', 'false')
    expect(paperPanelIcon('chat')).toHaveAttribute('aria-pressed', 'false')
    const savedBeforeRemount = storedPaperLayout()
    expect(savedBeforeRemount.slots.right).toMatchObject({
      collapsed: true,
      size: 820,
      view: { kind: 'split', panels: ['chat', 'pdf'], ratio: 0.5 },
    })

    first.unmount()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    expect(document.querySelector<HTMLElement>('[data-slot="right"]')).toBeNull()
    expect(panelSection('pdf')).toBeNull()
    expect(panelSection('chat')).toBeNull()
    expect(paperPanelIcon('pdf')).toHaveAttribute('aria-pressed', 'false')
    expect(
      within(screen.getByRole('toolbar', { name: 'Right panels' })).getByRole('button', { name: 'PDF' }),
    ).toBeInTheDocument()
    expect(storedPaperLayout()).toEqual(savedBeforeRemount)

    await user.click(getButton(document.body, 'Expand right panel'))
    expect(panelSection('pdf')).toBeVisible()
    expect(panelSection('chat')).toBeVisible()
    expect(screen.getByRole('separator', { name: 'Resize the split between Chat and PDF' })).toBeInTheDocument()
    expect(document.querySelector<HTMLElement>('[data-slot="right"]')?.style.width).toBe('820px')

    await user.click(getButton(document.body, 'Reset layout'))
    await waitFor(() => {
      expect(document.querySelector<HTMLElement>('[data-slot="right"]')?.style.width).toBe('360px')
    })
    expect(visibleDesktopPanels()).toEqual(['files', 'chat'])
    expect(
      within(screen.getByRole('toolbar', { name: 'Left panels' })).getByRole('button', { name: 'PDF' }),
    ).toBeInTheDocument()
    expect(
      within(screen.getByRole('toolbar', { name: 'Right panels' })).queryByRole('button', { name: 'PDF' }),
    ).not.toBeInTheDocument()
    expect(panelSection('files')).toBeVisible()
    expect(panelSection('pdf')).not.toBeVisible()
    expect(paperPanelIcon('files')).toHaveAttribute('aria-pressed', 'true')
    expect(paperPanelIcon('chat')).toHaveAttribute('aria-pressed', 'true')
    expect(storedPaperLayout().slots.right).toMatchObject({ size: null, collapsed: false })
  })

  it('leaves the notes layout string untouched while the paper layout changes', async () => {
    const notesKey = 'skiplec.workbench.layout'
    const notesLayout = JSON.stringify({
      version: 1,
      slots: {
        left: { panels: ['notes', 'pdf'], view: { kind: 'one', panel: 'notes' }, collapsed: false, size: 341 },
        right: {
          panels: ['vibe', 'chat'],
          view: { kind: 'split', panels: ['vibe', 'chat'], ratio: 0.4 },
          collapsed: false,
          size: 420,
        },
        top: { panels: ['map'], view: { kind: 'one', panel: 'map' }, collapsed: true, size: 180 },
      },
    })
    window.localStorage.setItem(notesKey, notesLayout)
    const user = userEvent.setup()
    const rendered = renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    fireEvent.keyDown(paperPanelIcon('pdf'), { code: 'KeyR', altKey: true, shiftKey: true })
    await user.keyboard('{Shift>}')
    await user.click(paperPanelIcon('chat'))
    await user.keyboard('{/Shift}')
    await user.click(getButton(document.body, 'Collapse right panel'))
    await user.click(getButton(document.body, 'Reset layout'))
    rendered.unmount()

    expect(window.localStorage.getItem(notesKey)).toBe(notesLayout)
    expect(storedPaperLayoutRaw()).not.toBe(notesLayout)
  })

  it.each([
    {
      name: 'non-JSON text',
      raw: '{not json',
      check: () => undefined,
    },
    {
      name: 'a wrong version',
      raw: JSON.stringify({
        version: 2,
        slots: {
          left: { panels: ['chat'], view: { kind: 'one', panel: 'chat' }, collapsed: true, size: 700 },
          right: { panels: ['files'], view: { kind: 'one', panel: 'files' }, collapsed: true, size: 700 },
          top: { panels: [], view: { kind: 'none' }, collapsed: true, size: null },
        },
      }),
      check: () => undefined,
    },
    {
      name: 'unknown panels',
      raw: JSON.stringify({
        version: 1,
        slots: {
          left: {
            panels: ['ghost', 'files'],
            view: { kind: 'one', panel: 'ghost' },
            collapsed: false,
            size: null,
          },
          right: { panels: ['ghost'], view: { kind: 'one', panel: 'ghost' }, collapsed: false, size: null },
          top: { panels: [], view: { kind: 'none' }, collapsed: true, size: null },
        },
      }),
      check: () => undefined,
    },
    {
      name: 'illegal sizes',
      raw: JSON.stringify({
        version: 1,
        slots: {
          left: { panels: ['files'], view: { kind: 'one', panel: 'files' }, collapsed: false, size: -50 },
          right: { panels: ['chat'], view: { kind: 'one', panel: 'chat' }, collapsed: false, size: 99999 },
          top: { panels: [], view: { kind: 'none' }, collapsed: true, size: 99999 },
        },
      }),
      check: (layout: StoredPaperLayout) => {
        expect(layout.slots.left.size).toBe(220)
        expect(layout.slots.right.size).toBe(1200)
        expect(layout.slots.top.size).toBe(800)
      },
    },
  ])('recovers a usable layout with all five panels from $name storage', async ({ raw, check }) => {
    writePaperLayout(raw)
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    check(storedPaperLayout())
    for (const panel of ALL_PAPER_PANELS) {
      await showDesktopPanel(user, panel)
      await waitFor(() => expect(panelSection(panel)).toBeVisible())
      expect(paperPanelIcon(panel)).toHaveAttribute('aria-pressed', 'true')
    }
  })

  it('replaces a lone Files panel with PDF when a paper is selected', async () => {
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    expect(visibleDesktopPanels()).toEqual(['files', 'chat'])

    await user.click(getButton(document.body, 'Second Paper'))

    await waitFor(() => expect(panelSection('pdf')).toBeVisible())
    expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('# Content of task-b')
    expect(panelSection('files')).toBeNull()
    expect(visibleDesktopPanels()).toEqual(['pdf', 'chat'])
    expect(storedPaperLayout().slots.left.view).toEqual({ kind: 'one', panel: 'pdf' })
  })

  it('leaves the layout alone when PDF sits in another slot or Files is in a split', async () => {
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    fireEvent.keyDown(paperPanelIcon('pdf'), { code: 'KeyR', altKey: true, shiftKey: true })
    expect(panelSection('files')).toBeVisible()
    expect(panelSection('pdf')).toBeVisible()
    const withPdfOnRight = storedPaperLayoutRaw()
    await user.click(getButton(document.body, 'Second Paper'))
    await waitFor(() => expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('# Content of task-b'))
    expect(storedPaperLayoutRaw()).toBe(withPdfOnRight)
    expect(panelSection('files')).toBeVisible()
    expect(panelSection('pdf')).toBeVisible()
  })

  it('leaves the layout alone when Files shares the left slot in a split', async () => {
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    await user.keyboard('{Shift>}')
    await user.click(paperPanelIcon('notes'))
    await user.keyboard('{/Shift}')
    expect(panelSection('files')).toBeVisible()
    expect(panelSection('notes')).toBeVisible()
    expect(screen.getByRole('separator', { name: 'Resize the split between Files and Notes' })).toBeInTheDocument()
    const withFilesSplit = storedPaperLayoutRaw()

    await user.click(getButton(document.body, 'Second Paper'))
    await waitFor(() => expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('# Content of task-b'))
    expect(storedPaperLayoutRaw()).toBe(withFilesSplit)
    expect(panelSection('files')).toBeVisible()
    expect(panelSection('notes')).toBeVisible()
  })

  it('keeps the Chat draft and instance while moving Chat between rails', async () => {
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await settleLazyContent()
    expect(lifecycle.chatMounts).toBe(1)

    await user.type(screen.getByLabelText('Chat draft'), 'Unsent draft')
    for (const code of ['KeyL', 'KeyT', 'KeyR']) {
      fireEvent.keyDown(paperPanelIcon('chat'), { code, altKey: true, shiftKey: true })
      expect(screen.getByLabelText('Chat draft')).toHaveValue('Unsent draft')
      expect(panelSection('chat')).toBeVisible()
      expect(lifecycle.chatMounts).toBe(1)
    }
  })

  it('keeps the PDF reader instance while moving PDF between rails', async () => {
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await showDesktopPanel(user, 'pdf')
    await waitFor(() => expect(lifecycle.pdfMounts).toBe(1))
    expect(screen.getByTestId('sidebar-pdf-viewer')).toBeVisible()

    for (const code of ['KeyR', 'KeyT', 'KeyL']) {
      fireEvent.keyDown(paperPanelIcon('pdf'), { code, altKey: true, shiftKey: true })
      expect(panelSection('pdf')).toBeVisible()
      expect(screen.getByTestId('sidebar-pdf-viewer')).toBeVisible()
      expect(lifecycle.pdfMounts).toBe(1)
    }
  })

  it('reopens a collapsed PDF on a citation jump without changing an already-visible layout', async () => {
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await showDesktopPanel(user, 'pdf')
    await settleLazyContent()
    await user.click(getButton(document.body, 'Collapse left panel'))
    expect(panelSection('pdf')).not.toBeVisible()

    act(() => {
      window.dispatchEvent(new CustomEvent('citation-jump', { detail: { page: 2 } }))
    })
    await waitFor(() => expect(panelSection('pdf')).toBeVisible())
    expect(screen.getByTestId('sidebar-pdf-viewer')).toHaveAttribute('data-jump-page', '2')
    expect(paperPanelIcon('pdf')).toHaveAttribute('aria-pressed', 'true')
    expect(storedPaperLayout().slots.left.collapsed).toBe(false)

    const visibleLayout = storedPaperLayoutRaw()
    act(() => {
      window.dispatchEvent(new CustomEvent('citation-jump', { detail: { page: 3 } }))
    })
    await waitFor(() =>
      expect(screen.getByTestId('sidebar-pdf-viewer')).toHaveAttribute('data-jump-page', '3'),
    )
    expect(storedPaperLayoutRaw()).toBe(visibleLayout)
  })

  it('reopens a collapsed Chat when text is added to Chat without changing an already-visible layout', async () => {
    stubRangeRects()
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await user.click(getButton(document.body, 'Collapse right panel'))
    await waitFor(() => expect(panelSection('chat')).not.toBeVisible())

    selectParagraph()
    await user.click(getButton(await screen.findByRole('toolbar', { name: 'Selection toolbar' }), 'Add to Chat'))
    await waitFor(() => expect(panelSection('chat')).toBeVisible())
    expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-auto-confirm', 'true')
    expect(storedPaperLayout().slots.right.collapsed).toBe(false)

    const visibleLayout = storedPaperLayoutRaw()
    selectParagraph()
    await user.click(getButton(await screen.findByRole('toolbar', { name: 'Selection toolbar' }), 'Add to Chat'))
    expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-auto-confirm', 'true')
    expect(storedPaperLayoutRaw()).toBe(visibleLayout)
  })

  it('keeps the paper scroller across the mobile breakpoint', async () => {
    const media = Object.assign(new EventTarget(), { matches: false })
    vi.spyOn(window, 'matchMedia').mockReturnValue(media as MediaQueryList)
    const resize = (matches: boolean) => {
      media.matches = matches
      act(() => {
        media.dispatchEvent(Object.assign(new Event('change'), { matches }))
      })
    }
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    const scroller = () => screen.getByTestId('paper-reader-markdown-scroll')
    const original = scroller()

    resize(true)
    expect(getButton(document.body, 'Open panels')).toBeVisible()
    expect(scroller()).toBe(original)
    resize(false)
    expect(visibleDesktopPanels()).toEqual(['files', 'chat'])
    expect(scroller()).toBe(original)
  })

  it('shows one mobile panel at a time and reopens the last non-Chat panel from Open panels', async () => {
    setPaperViewportWidth(390)
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    expect(screen.queryByTestId('workbench')).not.toBeInTheDocument()
    expect(screen.queryByRole('separator', { name: 'Resize sidebar' })).not.toBeInTheDocument()
    expect(screen.queryByRole('separator', { name: 'Resize chat panel' })).not.toBeInTheDocument()

    await user.click(getButton(document.body, 'Open panels'))
    let drawer = screen.getByRole('dialog', { name: 'Files' })
    expect(drawer).toHaveClass('left-0', 'translate-x-0')
    expect(visibleMobilePanels()).toEqual(['Files'])
    expect(within(drawer).getByRole('button', { name: 'Files' })).toHaveAttribute('aria-pressed', 'true')

    await user.click(within(drawer).getByRole('button', { name: 'PDF' }))
    drawer = screen.getByRole('dialog', { name: 'PDF' })
    expect(visibleMobilePanels()).toEqual(['PDF'])
    expect(within(drawer).getByRole('button', { name: 'PDF' })).toHaveAttribute('aria-pressed', 'true')

    await user.click(within(drawer).getByRole('button', { name: 'Chat' }))
    drawer = screen.getByRole('dialog', { name: 'Chat' })
    expect(visibleMobilePanels()).toEqual(['Chat'])
    expect(within(drawer).getByRole('button', { name: 'Chat' })).toHaveAttribute('aria-pressed', 'true')

    await user.click(within(drawer).getByRole('button', { name: 'Notes' }))
    drawer = screen.getByRole('dialog', { name: 'Notes' })
    expect(visibleMobilePanels()).toEqual(['Notes'])

    await user.click(getButton(drawer, 'Close'))
    expect(screen.getByRole('dialog', { name: 'Panels', hidden: true })).toHaveClass('translate-x-full')
    expect(visibleMobilePanels()).toEqual([])

    await user.click(getButton(document.body, 'Open panels'))
    expect(screen.getByRole('dialog', { name: 'Notes' })).toHaveClass('translate-x-0')
    expect(visibleMobilePanels()).toEqual(['Notes'])
  })

  it('switches a mobile Files drawer to PDF when a paper is selected', async () => {
    setPaperViewportWidth(390)
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    await user.click(getButton(document.body, 'Open panels'))
    const drawer = screen.getByRole('dialog', { name: 'Files' })
    await settleLazyContent()
    await user.click(getButton(drawer, 'Second Paper'))
    await settleLazyContent()

    await waitFor(() => expect(screen.getByRole('dialog', { name: 'PDF' })).toBeInTheDocument())
    expect(visibleMobilePanels()).toEqual(['PDF'])
    expect(screen.getByTestId('sidebar-pdf-viewer')).toBeInTheDocument()
  })

  it('opens PDF from a clicked note block and closes the mobile drawer when jumping back to the note', async () => {
    setPaperViewportWidth(390)
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await user.click(getButton(document.body, 'Translate'))

    await user.click(screen.getByText('Linked paper paragraph', { selector: 'p' }))
    await settleLazyContent()
    const drawer = screen.getByRole('dialog', { name: 'PDF' })
    expect(drawer).toHaveClass('translate-x-0')
    expect(visibleMobilePanels()).toEqual(['PDF'])
    expect(screen.getByTestId('sidebar-pdf-viewer')).toHaveAttribute('data-jump-page', '1')

    await user.click(getButton(drawer, 'Jump to note from PDF'))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'PDF' })).not.toBeInTheDocument())
    expect(screen.getByRole('dialog', { name: 'Panels', hidden: true })).toHaveClass('translate-x-full')
    expect(visibleMobilePanels()).toEqual([])
  })

  it('keeps the upload dialog open while switching panels', async () => {
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    await user.click(getButton(document.body, 'Upload PDF'))
    expect(screen.getByRole('dialog', { name: 'Upload paper' })).toBeInTheDocument()

    await showDesktopPanel(user, 'notes')
    await waitFor(() => expect(panelSection('notes')).toBeVisible())
    expect(screen.getByRole('dialog', { name: 'Upload paper' })).toBeInTheDocument()

    await showDesktopPanel(user, 'pdf')
    await waitFor(() => expect(panelSection('pdf')).toBeVisible())
    expect(screen.getByRole('dialog', { name: 'Upload paper' })).toBeInTheDocument()
  })
})
