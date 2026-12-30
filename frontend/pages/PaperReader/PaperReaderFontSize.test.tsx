import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NotificationProvider } from '../../components/NotificationSystem'
import { renderSlotTree } from '../../test/slotHarness'
import { PaperReader } from './PaperReader'
import { clearPaperLayoutStorage, paperReaderProps, trackPaperReader, unmountPaperReader } from './paperTestHelpers'

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ search: '', key: 'test' }),
}))

const STORAGE_KEY = 'paper-reader-font-size'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, number>) =>
      key.replace(/{{(\w+)}}/g, (_, name: string) => String(values?.[name] ?? '')),
  }),
}))

const mockListPaperReaderDocuments = vi.fn()
const mockGetPaperReaderMarkdownContent = vi.fn()
const mockGetPaperReaderPdfManifest = vi.fn()
const mockGetPaperReaderMineruLayout = vi.fn()
const mockGetPaperReaderTranslations = vi.fn()
const mockGetPaperReaderTranslationSettings = vi.fn()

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
    listPaperReaderDocuments: (...args: unknown[]) => mockListPaperReaderDocuments(...args),
    getPaperReaderMarkdownContent: (...args: unknown[]) => mockGetPaperReaderMarkdownContent(...args),
    getPaperReaderPdfManifest: (...args: unknown[]) => mockGetPaperReaderPdfManifest(...args),
    getPaperReaderMineruLayout: (...args: unknown[]) => mockGetPaperReaderMineruLayout(...args),
    getPaperReaderTranslations: (...args: unknown[]) => mockGetPaperReaderTranslations(...args),
    generatePaperReaderTranslations: vi.fn(),
    uploadPaperReaderDocument: vi.fn(),
    deletePaperReaderDocument: vi.fn(),
    listCourses: () => Promise.resolve([]),
    listPaperFolders: () => Promise.resolve([]),
    getPaperReaderLensWorkspace: (taskId: string) =>
      Promise.resolve({
        task_id: taskId,
        version: 0,
        workspace: { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } },
        paper_created_at: '',
      }),
    savePaperReaderLensWorkspace: vi.fn(),
    locatePaperReaderLensAnnotations: vi.fn(),
    exportPaperReaderHtml: vi.fn(),
    exportPaperReaderPdf: vi.fn(),
    getPaperReaderTranslationOptions: (...args: unknown[]) => mockGetPaperReaderTranslationSettings(...args),
    getPaperProgress: async (paperId: string) => ({ paper_id: paperId, read_fraction: 0, opened: false }),
    reportPaperReading: async (paperId: string, value: number) => ({
      paper_id: paperId,
      read_fraction: value,
      opened: true,
    }),
    reorderPapers: async () => ({ success: true }),
  },
}))

vi.mock('../../components/SidebarPdfViewer/SidebarPdfViewer', () => ({
  SidebarPdfViewer: () => <div data-testid="sidebar-pdf-viewer" />,
}))

vi.mock('../../components/ChatInterface', () => ({
  ChatInterface: () => <div data-testid="chat-interface" />,
}))

vi.mock('../../components/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => (
    <div className="markdown-renderer" data-testid="markdown-renderer">
      <p>{content}</p>
    </div>
  ),
}))

function renderPaperReader() {
  const view = renderSlotTree((props) => (
    <NotificationProvider>
      <PaperReader {...paperReaderProps(props)} />
    </NotificationProvider>
  ))
  return trackPaperReader(view)
}

describe('PaperReader reading font size', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    clearPaperLayoutStorage()
    window.sessionStorage.clear()
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1440,
    })
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })

    mockListPaperReaderDocuments.mockResolvedValue([
      {
        task_id: 'task-paper-1',
        file_name: 'paper-one.md',
        display_name: 'Paper One',
        mtime: 1700000000,
        created_at: '',
      },
      {
        task_id: 'task-paper-2',
        file_name: 'paper-two.md',
        display_name: 'Paper Two',
        mtime: 1700000001,
        created_at: '',
      },
    ])
    mockGetPaperReaderMarkdownContent.mockImplementation((taskId: string) =>
      Promise.resolve(`# Heading for ${taskId}\n\nBody paragraph.`),
    )
    mockGetPaperReaderPdfManifest.mockResolvedValue({
      pdfs: [{ hash: 'abc', hash_name: 'paper.pdf', original_name: 'paper.pdf' }],
      default_pdf_hash: 'abc',
    })
    mockGetPaperReaderMineruLayout.mockResolvedValue({ pages: [] })
    mockGetPaperReaderTranslations.mockResolvedValue({ translations: {} })
    mockGetPaperReaderTranslationSettings.mockResolvedValue({
      model: '',
      target_language: 'zh-CN',
      translate_mineru_non_translatable_text: false,
    })
  })

  afterEach(() => {
    unmountPaperReader()
    clearPaperLayoutStorage()
    vi.restoreAllMocks()
  })

  async function openFontMenu(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
    if (!screen.queryByRole('menu', { name: 'Font size' })) {
      await user.click(screen.getByRole('button', { name: 'Font size' }))
    }
    return screen.getByRole('menu', { name: 'Font size' })
  }

  it('defaults to 15px and lets the reader increase, decrease, and reset the reading font size', async () => {
    const user = userEvent.setup()
    renderPaperReader()

    await waitFor(() => {
      expect(screen.getByTestId('markdown-renderer')).toBeInTheDocument()
    })

    const readingSurface = screen.getByTestId('paper-reader-markdown-content')
    expect(readingSurface).toHaveAttribute('data-font-size', '15')
    expect(readingSurface.style.getPropertyValue('--paper-reader-font-size')).toBe('15px')

    let menu = await openFontMenu(user)
    expect(within(menu).getByRole('menuitem', { name: /font size 15px/i })).toBeDisabled()

    await user.click(within(menu).getByRole('menuitem', { name: 'Increase font size' }))
    await user.click(within(menu).getByRole('menuitem', { name: 'Increase font size' }))

    expect(readingSurface).toHaveAttribute('data-font-size', '17')
    expect(readingSurface.style.getPropertyValue('--paper-reader-font-size')).toBe('17px')
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('17')

    menu = await openFontMenu(user)
    const activeResetItem = within(menu).getByRole('menuitem', { name: /reset font size to 15px/i })
    expect(activeResetItem).toBeEnabled()

    await user.click(within(menu).getByRole('menuitem', { name: 'Decrease font size' }))
    expect(readingSurface).toHaveAttribute('data-font-size', '16')
    expect(readingSurface.style.getPropertyValue('--paper-reader-font-size')).toBe('16px')
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('16')

    await user.click(activeResetItem)
    expect(readingSurface).toHaveAttribute('data-font-size', '15')
    expect(readingSurface.style.getPropertyValue('--paper-reader-font-size')).toBe('15px')
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('15')
    menu = await openFontMenu(user)
    expect(within(menu).getByRole('menuitem', { name: /font size 15px/i })).toBeDisabled()
  })

  it('restores saved font size across remounts, clamps boundaries, and preserves size across paper switches', async () => {
    const user = userEvent.setup()
    window.localStorage.setItem(STORAGE_KEY, '24')

    const { unmount } = renderPaperReader()
    await waitFor(() => {
      expect(screen.getByTestId('markdown-renderer')).toBeInTheDocument()
    })

    let menu = await openFontMenu(user)
    expect(within(menu).getByRole('menuitem', { name: 'Increase font size' })).toBeDisabled()
    expect(screen.getByTestId('paper-reader-markdown-content')).toHaveAttribute('data-font-size', '24')
    await user.keyboard('{Escape}')

    // Switch to second paper and verify font size stays at 24px
    await user.click(await screen.findByRole('button', { name: /^Paper Two/i }))
    await waitFor(() => {
      expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('Heading for task-paper-2')
    })
    expect(screen.getByTestId('paper-reader-markdown-content')).toHaveAttribute('data-font-size', '24')

    unmount()

    // Minimum boundary check on fresh mount
    window.localStorage.setItem(STORAGE_KEY, '12')
    renderPaperReader()
    await waitFor(() => {
      expect(screen.getByTestId('markdown-renderer')).toBeInTheDocument()
    })

    menu = await openFontMenu(user)
    expect(within(menu).getByRole('menuitem', { name: 'Decrease font size' })).toBeDisabled()
    expect(screen.getByTestId('paper-reader-markdown-content')).toHaveAttribute('data-font-size', '12')
  })

  it('falls back to 15px when saved font size is invalid or storage throws', async () => {
    window.localStorage.setItem(STORAGE_KEY, 'not-a-number')

    const { unmount } = renderPaperReader()
    await waitFor(() => {
      expect(screen.getByTestId('markdown-renderer')).toBeInTheDocument()
    })
    expect(screen.getByTestId('paper-reader-markdown-content')).toHaveAttribute('data-font-size', '15')

    unmount()

    const user = userEvent.setup()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })

    renderPaperReader()
    await waitFor(() => {
      expect(screen.getByTestId('markdown-renderer')).toBeInTheDocument()
    })

    const menu = await openFontMenu(user)
    await user.click(within(menu).getByRole('menuitem', { name: 'Increase font size' }))
    expect(screen.getByTestId('paper-reader-markdown-content')).toHaveAttribute('data-font-size', '16')
  })
})
