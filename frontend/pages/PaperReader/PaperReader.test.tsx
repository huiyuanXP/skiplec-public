import { createLocaleI18n, errorCases } from '@/test/localeI18n'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import JSZip from 'jszip'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../../test/pointerEvent'
import {
  createAnchorPoint,
  type PaperReaderAnchorPart,
  type PaperReaderSelectionAnchor,
} from '../../lib/paperReaderAnchor'
import { setAccountSession } from '../../lib/accountSession'
import { getLegacyPaperReaderLensWorkspaceStorageKey } from '../../lib/paperReaderLensWorkspace'
import { paperReaderLensStore } from '../../lib/paperReaderLensStore'
import { PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY } from '../../lib/paperReaderTranslationSettings'
import { toolbarPreferencesStorageKey } from '../../lib/toolbarPreferences'
import { paperReaderTranslationRunner } from '../../lib/paperReaderTranslationRunner'
import {
  createPaperReaderTranslationRun,
  paperReaderTranslationRunStorageKey,
  readPaperReaderTranslationRun,
  writePaperReaderTranslationRun,
  type PaperReaderTranslationRun,
} from '../../lib/paperReaderTranslationRun'
import { resetPaperReaderTranslationRunHostForTest } from '../../lib/paperReaderTranslationRunHost'
import { ApiClient, ApiError } from '../../services/api/client'
import { registerPaperReaderApi } from '../../services/api/paperReaderApi'
import type { ModelCatalogSource, PaperFolder } from '../../services/api/types'
import { TRASH_RECOVERY } from '../../components/DeleteConfirmDialog'
import { NotificationContainer, NotificationProvider } from '../../components/NotificationSystem'
import { WorkspaceExitProvider } from '../../contexts/WorkspaceExitContext'
import { PaperReader } from './PaperReader'
import {
  clearPaperLayoutStorage,
  panelSection,
  paperPanelIcon,
  paperReaderProps,
  setPaperViewportWidth as setViewportWidth,
  showDesktopPanel as activateDesktopPanel,
  trackPaperReader,
  unmountPaperReader,
  visibleDesktopPanels,
  writePaperLayout,
} from './paperTestHelpers'
import { resetToolbarPreferencesStore } from '../../hooks/useToolbarPreferences'
import { renderSlotTree, settleLazyContent, type SlotPropsBundle } from '../../test/slotHarness'
import { findButton, getAllButtons, getButton, queryButton } from '../../test/buttonQueries'


const DEFAULT_PAPER_DOCUMENT_ID = 'task-paper-paper.md'

function seedTranslationRun(
  overrides: Partial<PaperReaderTranslationRun> = {},
  documentId = DEFAULT_PAPER_DOCUMENT_ID,
): PaperReaderTranslationRun {
  const base = createPaperReaderTranslationRun(
    overrides.model ?? 'gpt-4o-mini',
    overrides.provider ?? 'openai',
    overrides.failures,
  )
  const run = { ...base, ...overrides }
  window.localStorage.setItem(paperReaderTranslationRunStorageKey(documentId), JSON.stringify(run))
  return run
}

/** Drops a page's in-memory run state as a browser unload does, keeping the stored record. */
function reloadPaperReader(view: { unmount: () => void }): void {
  view.unmount()
  resetPaperReaderTranslationRunHostForTest()
  paperReaderTranslationRunner.resetForTest()
}

function openTranslationMenu(): HTMLElement {
  const existing = screen.queryByRole('menu', { name: 'Translation menu' })
  if (existing) return existing
  fireEvent.click(screen.getByRole('button', { name: 'Translation menu' }))
  return screen.getByRole('menu', { name: 'Translation menu' })
}

function menuItem(menu: HTMLElement, name: string | RegExp): HTMLElement | null {
  const items = [
    ...within(menu).queryAllByRole('menuitem'),
    ...within(menu).queryAllByRole('menuitemradio'),
    ...within(menu).queryAllByRole('menuitemcheckbox'),
  ]
  return (
    items.find((item) => {
      const label = (item.getAttribute('aria-label') ?? item.textContent ?? '').replace(/\s+/g, ' ').trim()
      return typeof name === 'string' ? label === name : name.test(label)
    }) ?? null
  )
}

async function findTranslationMenuItem(name: string | RegExp): Promise<HTMLElement> {
  await waitFor(() => expect(screen.getByRole('button', { name: 'Translation menu' })).toBeEnabled())
  const existing = screen.queryByRole('menu', { name: 'Translation menu' })
  if (!existing) fireEvent.click(screen.getByRole('button', { name: 'Translation menu' }))
  const menu = await screen.findByRole('menu', { name: 'Translation menu' })
  await waitFor(() => expect(menuItem(menu, name)).not.toBeNull())
  const item = menuItem(menu, name)
  if (!item) throw new Error(`Unable to find a translation menu item named ${String(name)}`)
  return item
}

function requireMenuItem(menu: HTMLElement, name: string | RegExp): HTMLElement {
  const item = menuItem(menu, name)
  if (!item) throw new Error(`Unable to find a menu item named ${String(name)}`)
  return item
}

function getTranslationMenuItem(name: string | RegExp): HTMLElement {
  const item = menuItem(openTranslationMenu(), name)
  if (!item) throw new Error(`Unable to find a translation menu item named ${String(name)}`)
  return item
}

function queryTranslationMenuItem(name: string | RegExp): HTMLElement | null {
  const menu = openTranslationMenu()
  const item = menuItem(menu, name)
  if (item) fireEvent.keyDown(menu, { key: 'Escape' })
  return item
}

function openFontMenu(): HTMLElement {
  const existing = screen.queryByRole('menu', { name: 'Font size' })
  if (existing) return existing
  fireEvent.click(screen.getByRole('button', { name: 'Font size' }))
  return screen.getByRole('menu', { name: 'Font size' })
}

function getFontMenuItem(name: string | RegExp): HTMLElement {
  const item = menuItem(openFontMenu(), name)
  if (!item) throw new Error(`Unable to find a font menu item named ${String(name)}`)
  return item
}

async function choosePaperAction(user: ReturnType<typeof userEvent.setup>, title: string, action: string) {
  await user.click(await findButton(document.body, `More actions for ${title}`))
  await user.click(screen.getByRole('menuitem', { name: action }))
}

// Keys render as written and `{{placeholders}}` fill in, as in the app.
void i18n.use(initReactI18next).init({
  lng: 'en',
  initAsync: false,
  interpolation: { escapeValue: false },
  resources: { en: { translation: {} } },
})

const mockNavigate = vi.fn()
vi.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate, useLocation: () => ({ search: '', key: 'test' }) }))

const rendererState = vi.hoisted(() => ({ inlineTranslations: false }))

const mockListPaperReaderDocuments = vi.fn()
const mockGetPaperReaderMarkdownContent = vi.fn()
const mockGetPaperReaderPdfManifest = vi.fn()
const mockGetPaperReaderMineruLayout = vi.fn()
const mockGetPaperReaderTranslations = vi.fn()
const mockGeneratePaperReaderTranslations = vi.fn()
const mockRetranslatePaperReaderBlock = vi.fn()
const mockDeletePaperReaderTranslations = vi.fn()
const mockRestoreTrashItem = vi.fn()
const mockListTrash = vi.fn()
const mockDeleteTrashItem = vi.fn()
const mockEmptyTrash = vi.fn()
const mockUploadPaperReaderDocument = vi.fn()
const mockGetTaskStatus = vi.fn()
const mockRetryPaperReaderParse = vi.fn()
const mockGetPaperProgress = vi.fn()
const mockReportPaperReading = vi.fn()
const mockReorderPapers = vi.fn()
const mockDeletePaperReaderDocument = vi.fn()
const mockRenamePaperReaderDocument = vi.fn()
const mockMovePapers = vi.fn()
const mockListPaperFolders = vi.fn()
const mockCreatePaperFolder = vi.fn()
const mockUpdatePaperFolder = vi.fn()
const mockReorderPaperFolders = vi.fn()
const mockDeletePaperFolder = vi.fn()
const mockListCourses = vi.fn()
const mockSearchAll = vi.fn()
const mockListHtmlNotes = vi.fn()
const mockListFolders = vi.fn()
const mockGetPaperReaderLensWorkspace = vi.fn()
const mockSavePaperReaderLensWorkspace = vi.fn()
const mockUndoPaperReaderLensHighlights = vi.fn()
const mockLocatePaperReaderLensAnnotations = vi.fn()
const mockListPaperReaderAnnotations = vi.fn()
// The server's Lens workspaces by task id; saves are checked against the stored version and paper upload time like the real API.
const lensServer = new Map<string, { version: number; workspace: Record<string, unknown>; paperCreatedAt?: string }>()

class MockConflictError extends Error {
  readonly statusCode = 409
}

function readBlobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
}

function savedLensWorkspace(taskId = 'task-paper'): Record<string, any> {
  return lensServer.get(taskId)?.workspace ?? {}
}

/** The anchor of `text` from `from` up to `to`, in one block or translation. */
function anchorIn(
  blockId: string,
  text: string,
  { part = 'source', from = 0, to = text.length }: { part?: PaperReaderAnchorPart; from?: number; to?: number } = {},
): PaperReaderSelectionAnchor {
  return {
    start: createAnchorPoint(blockId, part, text, from, 'start'),
    end: createAnchorPoint(blockId, part, text, to, 'end'),
  }
}

/** Stands in for the CSS Highlight API and reads back the text painted in one color. */
function stubHighlightRegistry(): { painted: (color: string) => string[] | undefined; restore: () => void } {
  const registry = new Map<string, { ranges: Range[] }>()
  const originals = (['CSS', 'Highlight'] as const).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  )
  class MockHighlight {
    ranges: Range[]
    constructor(...ranges: Range[]) {
      this.ranges = ranges
    }
  }
  const paperText = (range: Range) => {
    const content = range.cloneContents()
    content.querySelectorAll('button').forEach((button) => button.remove())
    return content.textContent ?? ''
  }
  Object.defineProperty(globalThis, 'CSS', { configurable: true, value: { highlights: registry } })
  Object.defineProperty(globalThis, 'Highlight', { configurable: true, value: MockHighlight })
  return {
    painted: (color) => registry.get(`paper-reader-highlight-${color}`)?.ranges.map(paperText),
    restore: () => {
      for (const [name, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  }
}

const mockExportPaperReaderHtml = vi.fn()
const mockExportPaperReaderPdf = vi.fn()
const mockGetPaperReaderTranslationSettings = vi.fn()
const mockCropFigure = vi.fn()
const mockDestroyCropper = vi.fn()
const mockCreatePdfFigureCropper = vi.fn((pdfUrl: string) => {
  void pdfUrl
  return {
    cropFigure: (...args: unknown[]) => mockCropFigure(...args),
    destroy: () => mockDestroyCropper(),
  }
})
let mockSelectedModels = ['gpt-4o-mini']

const panzoomInstance = vi.hoisted(() => ({
  destroy: vi.fn(),
  zoomWithWheel: vi.fn(),
}))

vi.mock('@panzoom/panzoom', () => ({
  default: vi.fn(() => panzoomInstance),
}))

vi.mock('../../lib/paperReaderLensSync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/paperReaderLensSync')>()),
  LENS_SAVE_DEBOUNCE_MS: 0,
}))

vi.mock('../../lib/pdfFigureCropper', () => ({
  createPdfFigureCropper: (pdfUrl: string) => mockCreatePdfFigureCropper(pdfUrl),
}))

let mockExtraChatModels: { id: string; name: string; endpoint_id: string }[] = []
let mockChatModelsOverride: { id: string; name: string; endpoint_id: string }[] | null = null
let mockEndpoints = [
  { endpoint_id: 'openai', display_name: 'OpenAI', enabled: true },
  { endpoint_id: 'lab', display_name: 'Lab', enabled: true },
  { endpoint_id: 'prov-2', display_name: 'Provider 2', enabled: true },
]
let mockCatalogStatus: 'loading' | 'ready' | 'failed' = 'ready'
let mockCatalogError: string | null = null
let mockAdditionalCatalogSources: ModelCatalogSource[] = []
const mockRefreshCatalog = vi.fn()

function currentCatalogSources(): ModelCatalogSource[] {
  const chatModels = mockChatModelsOverride ?? [
    ...mockSelectedModels.map((id) => ({ id, name: id, endpoint_id: 'openai' })),
    ...mockExtraChatModels,
  ]
  const endpoints = [
    ...mockEndpoints,
    ...chatModels
      .filter((model) => !mockEndpoints.some((endpoint) => endpoint.endpoint_id === model.endpoint_id))
      .map((model) => ({ endpoint_id: model.endpoint_id, display_name: model.endpoint_id, enabled: true })),
  ]
  const sources: ModelCatalogSource[] = endpoints.map((endpoint) => {
    const disabled = endpoint.enabled === false
    return {
      source: endpoint.endpoint_id,
      provider_id: 'pi',
      endpoint_id: endpoint.endpoint_id,
      label: endpoint.display_name,
      kind: 'endpoint',
      driver: 'openai_chat',
      is_default: endpoint.endpoint_id === 'openai',
      usable: !disabled,
      code: disabled ? 'endpoint_disabled' : '',
      reason: disabled ? `Endpoint '${endpoint.display_name}' is disabled.` : '',
      models: chatModels
        .filter((model) => model.endpoint_id === endpoint.endpoint_id)
        .map((model) => ({ id: model.id, label: model.name || model.id, thinking_options: [], blocked: {} })),
    }
  })
  return [...sources, ...mockAdditionalCatalogSources]
}

vi.mock('../../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => ({
    sources: currentCatalogSources(),
    status: mockCatalogStatus,
    error: mockCatalogError,
    refresh: mockRefreshCatalog,
  }),
  useOptionalModelCatalog: () => ({
    sources: currentCatalogSources(),
    status: mockCatalogStatus,
    error: mockCatalogError,
    refresh: mockRefreshCatalog,
  }),
}))

vi.mock('../../contexts/EndpointConfigContext', () => ({
  useOptionalEndpointConfig: () => undefined,
  useEndpointConfig: () => ({
    endpointId: 'openai',
    endpoints: mockEndpoints,
  }),
}))

const modelDefaultsState = vi.hoisted(() => ({
  current: null as {
    defaults: Record<
      string,
      {
        endpoint_id: string
        model: string
        source: 'saved' | 'fallback'
        thinking?: string
        invalidated: {
          profile_id: string
          profile_name: string
          endpoint_id: string
          model: string
          reason: string
        } | null
      }
    > | null
    loading: boolean
    error: string | null
    savingPurpose: string | null
    refreshDefaults: () => Promise<void>
    saveDefault: (purpose: string, provider: string, model: string, thinking?: string) => Promise<boolean>
  } | null,
}))

function purposeDefaults(): NonNullable<typeof modelDefaultsState.current> {
  return {
    defaults: {
      chat: { endpoint_id: 'openai', model: 'gpt-4o-mini', thinking: '', source: 'saved', invalidated: null },
      translation: {
        endpoint_id: 'openai',
        model: 'gpt-4o-mini',
        thinking: '',
        source: 'saved',
        invalidated: null,
      },
    },
    loading: false,
    error: null,
    savingPurpose: null,
    refreshDefaults: vi.fn(),
    saveDefault: vi.fn(async () => true),
  }
}

vi.mock('../../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => modelDefaultsState.current,
  useModelDefaults: () => modelDefaultsState.current,
}))

vi.mock('../../services/api', async () => ({
  ApiError: (await import('../../services/api/client')).ApiError,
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
    generatePaperReaderTranslations: (...args: unknown[]) => mockGeneratePaperReaderTranslations(...args),
    retranslatePaperReaderBlock: (...args: unknown[]) => mockRetranslatePaperReaderBlock(...args),
    deletePaperReaderTranslations: (...args: unknown[]) => mockDeletePaperReaderTranslations(...args),
    restoreTrashItem: (...args: unknown[]) => mockRestoreTrashItem(...args),
    listTrash: (...args: unknown[]) => mockListTrash(...args),
    deleteTrashItem: (...args: unknown[]) => mockDeleteTrashItem(...args),
    emptyTrash: (...args: unknown[]) => mockEmptyTrash(...args),
    uploadPaperReaderDocument: (...args: unknown[]) => mockUploadPaperReaderDocument(...args),
    getTaskStatus: (...args: unknown[]) => mockGetTaskStatus(...args),
    retryPaperReaderParse: (...args: unknown[]) => mockRetryPaperReaderParse(...args),
    getPaperProgress: (...args: unknown[]) => mockGetPaperProgress(...args),
    reportPaperReading: (...args: unknown[]) => mockReportPaperReading(...args),
    reorderPapers: (...args: unknown[]) => mockReorderPapers(...args),
    deletePaperReaderDocument: (...args: unknown[]) => mockDeletePaperReaderDocument(...args),
    renamePaperReaderDocument: (...args: unknown[]) => mockRenamePaperReaderDocument(...args),
    movePapers: (...args: unknown[]) => mockMovePapers(...args),
    listPaperFolders: (...args: unknown[]) => mockListPaperFolders(...args),
    createPaperFolder: (...args: unknown[]) => mockCreatePaperFolder(...args),
    updatePaperFolder: (...args: unknown[]) => mockUpdatePaperFolder(...args),
    reorderPaperFolders: (...args: unknown[]) => mockReorderPaperFolders(...args),
    deletePaperFolder: (...args: unknown[]) => mockDeletePaperFolder(...args),
    listCourses: (...args: unknown[]) => mockListCourses(...args),
    searchAll: (...args: unknown[]) => mockSearchAll(...args),
    listHtmlNotes: (...args: unknown[]) => mockListHtmlNotes(...args),
    listFolders: (...args: unknown[]) => mockListFolders(...args),
    getPaperReaderLensWorkspace: (...args: unknown[]) => mockGetPaperReaderLensWorkspace(...args),
    savePaperReaderLensWorkspace: (...args: unknown[]) => mockSavePaperReaderLensWorkspace(...args),
    undoPaperReaderLensHighlights: (...args: unknown[]) => mockUndoPaperReaderLensHighlights(...args),
    locatePaperReaderLensAnnotations: (...args: unknown[]) => mockLocatePaperReaderLensAnnotations(...args),
    listPaperReaderAnnotations: (...args: unknown[]) => mockListPaperReaderAnnotations(...args),
    exportPaperReaderHtml: (...args: unknown[]) => mockExportPaperReaderHtml(...args),
    exportPaperReaderPdf: (...args: unknown[]) => mockExportPaperReaderPdf(...args),
    getPaperReaderTranslationOptions: (...args: unknown[]) => mockGetPaperReaderTranslationSettings(...args),
  },
}))

vi.mock('../../components/SidebarPdfViewer/SidebarPdfViewer', () => ({
  SidebarPdfViewer: ({
    pdfUrl,
    jumpRequest,
    onBlockClick,
  }: {
    pdfUrl: string
    jumpRequest: { page: number; blockId?: string; requestId: number } | null
    onBlockClick: (id: string, source: string) => void
  }) => (
    <button
      type="button"
      data-testid="sidebar-pdf-viewer"
      data-jump-page={jumpRequest?.page ?? ''}
      data-jump-request-id={jumpRequest?.requestId ?? ''}
      onClick={() => onBlockClick('p1-b1', 'pdf')}
    >
      {pdfUrl}
    </button>
  ),
}))

vi.mock('../../components/MarkdownRenderer', () => ({
  MarkdownRenderer: ({
    content,
    baseImagePath,
    blockTranslations,
    blockNotes,
    boardBlockIds = [],
    activeTranslationBlockIds = [],
    onRetranslateBlock,
    translationFailures = {},
    clickTranslateBlockIds = [],
    onTranslateBlock,
    retranslateBlockLabel,
    retranslatableBlockIds,
    mineruBlocks = [],
    pdfFigureCropper,
    mineruPageSizes,
    onMineruBlockHover,
    onMineruBlockClick,
    onBlockNoteChange,
    onUnpinBlock,
    onPreviewImage,
    blockPerLine,
  }: {
    content: string
    baseImagePath: string
    blockPerLine?: boolean
    blockTranslations?: Record<string, string>
    blockNotes?: Record<string, string>
    boardBlockIds?: string[]
    activeTranslationBlockIds?: string[]
    onRetranslateBlock?: (blockId: string) => void
    translationFailures?: Record<string, string>
    clickTranslateBlockIds?: string[]
    onTranslateBlock?: (blockId: string) => void
    retranslateBlockLabel?: (blockId: string) => string
    retranslatableBlockIds?: string[]
    mineruBlocks?: Array<{ id: string; text: string; type?: string; imagePath?: string }>
    pdfFigureCropper?: unknown
    mineruPageSizes?: Record<number, { width: number; height: number }>
    onMineruBlockHover?: (id: string | null, source: string) => void
    onMineruBlockClick: (id: string, source: string) => void
    onBlockNoteChange?: (id: string, text: string) => void
    onUnpinBlock?: (id: string) => void
    onPreviewImage?: (image: {
      src: string
      alt?: string
      blockId?: string | null
      opener?: HTMLElement | null
      sourceUrl?: string
    }) => void
  }) => (
    <div
      className="markdown-renderer"
      data-testid="markdown-renderer"
      data-base-image-path={baseImagePath}
      data-block-per-line={blockPerLine}
      data-has-pdf-cropper={pdfFigureCropper ? 'true' : 'false'}
      data-retranslatable={retranslatableBlockIds?.join(',')}
      data-mineru-page-sizes={mineruPageSizes ? JSON.stringify(mineruPageSizes) : ''}
    >
      <button type="button" onClick={() => onMineruBlockClick('p1-b1', 'note')}>
        {content}
      </button>
      {!rendererState.inlineTranslations && blockTranslations?.['p1-b1'] && (
        <>
          <span data-testid="mock-translation">{blockTranslations['p1-b1']}</span>
          {onRetranslateBlock && (
            <button
              type="button"
              aria-label={retranslateBlockLabel?.('p1-b1') ?? 'Retranslate block p1-b1'}
              aria-disabled={activeTranslationBlockIds.includes('p1-b1') || undefined}
              onClick={() => onRetranslateBlock('p1-b1')}
            >
              Retranslate
            </button>
          )}
        </>
      )}
      {!rendererState.inlineTranslations && blockTranslations?.['p1-b2'] && (
        <span data-testid="mock-translation-2">{blockTranslations['p1-b2']}</span>
      )}
      {mineruBlocks.map((block) => {
        if (block.type === 'image') {
          if ((block as { failedImage?: boolean }).failedImage) {
            return (
              <figure key={block.id} data-mineru-block-id={block.id}>
                <span
                  role="alert"
                  data-image-load-failure=""
                  data-image-replacement=""
                  data-image-src={block.imagePath}
                  data-image-alt={block.text || 'Paper figure'}
                  data-mineru-block-id={block.id}
                  data-pdf-crop-page="1"
                  data-pdf-crop-bbox="10,20,110,120"
                >
                  Failed to load image
                  <span>{block.text}</span>
                </span>
              </figure>
            )
          }
          return (
            <figure key={block.id} data-mineru-block-id={block.id}>
              <img
                src={
                  block.imagePath?.startsWith('https://api.example.test')
                    ? 'blob:temporary-auth-image'
                    : block.imagePath
                }
                data-auth-image-src={block.imagePath}
                alt={block.text || 'Paper figure'}
              />
              {onPreviewImage && (
                <button
                  type="button"
                  aria-label={`Open preview for ${block.id}`}
                  onClick={(event) =>
                    onPreviewImage({
                      src: block.imagePath || `blob:preview-${block.id}`,
                      alt: block.text || 'Paper figure',
                      blockId: block.id,
                      opener: event.currentTarget,
                      sourceUrl: block.imagePath,
                    })
                  }
                >
                  Preview {block.id}
                </button>
              )}
            </figure>
          )
        }
        if (block.type === 'table') {
          return (
            <table key={block.id} data-mineru-block-id={block.id}>
              <tbody>
                <tr>
                  <td>{block.text}</td>
                </tr>
              </tbody>
            </table>
          )
        }
        return (
          <p
            key={block.id}
            data-mineru-block-id={block.id}
            onMouseOver={() => onMineruBlockHover?.(block.id, 'note')}
            onMouseOut={() => onMineruBlockHover?.(null, 'note')}
          >
            {block.text}
            {rendererState.inlineTranslations && blockTranslations?.[block.id] && (
              <span
                className="immersive-translate-target-wrapper"
                data-mineru-injected=""
                data-mineru-translation-id={block.id}
              >
                {blockTranslations[block.id]}
              </span>
            )}
            {(boardBlockIds.includes(block.id) || blockNotes?.[block.id]) && (
              <span data-mineru-injected="" data-mineru-note="">
                {boardBlockIds.includes(block.id) && (
                  <span data-testid={`mock-board-${block.id}`}>
                    Recompose
                    {onUnpinBlock && (
                      <button
                        type="button"
                        aria-label="Unpin from paper"
                        onClick={() => onUnpinBlock(block.id)}
                      >
                        Unpin
                      </button>
                    )}
                  </span>
                )}
                {blockNotes?.[block.id] && (
                  <textarea
                    aria-label={`Edit inline note ${block.id}`}
                    defaultValue={blockNotes[block.id]}
                    onBlur={(event) => onBlockNoteChange?.(block.id, event.target.value)}
                  />
                )}
              </span>
            )}
            {activeTranslationBlockIds.includes(block.id) && <span data-testid={`active-translation-${block.id}`} />}
            {translationFailures[block.id] !== undefined && (
              <span data-testid={`failed-translation-${block.id}`}>{translationFailures[block.id]}</span>
            )}
            {clickTranslateBlockIds.includes(block.id) && (
              <button type="button" data-mineru-transient="" onClick={() => onTranslateBlock?.(block.id)}>
                label {block.id}
              </button>
            )}
          </p>
        )
      })}
      {onPreviewImage && (
        <button
          type="button"
          aria-label="Open preview without block"
          onClick={(event) =>
            onPreviewImage({
              src: '/no-block.png',
              alt: 'Unlinked figure',
              blockId: null,
              opener: event.currentTarget,
              sourceUrl: '/no-block.png',
            })
          }
        >
          Preview without block
        </button>
      )}
    </div>
  ),
}))

vi.mock('../../components/ChatInterface', () => ({
  ChatInterface: ({
    noteId,
    quotedContext,
    onUpdateQuotedContext,
    onConfirmQuotedContext,
    onClearQuotedContext,
    autoConfirmQuotedContext,
    selection,
    resourceScope,
    openSession,
    onOpenNote,
    surface,
    opening,
  }: {
    noteId: string | null
    quotedContext?: { html: string; text: string } | null
    onUpdateQuotedContext?: (context: { html: string; text: string }) => void
    onConfirmQuotedContext?: () => void
    onClearQuotedContext?: () => void
    autoConfirmQuotedContext?: boolean
    selection?: { model: string; provider: string; thinking: string }
    resourceScope?: { kind: string; task_id: string; file_name: string }
    openSession?: { sessionId: string; nonce: number } | null
    onOpenNote?: (note: { taskId: string; fileName: string; title: string }) => void
    surface?: 'note' | 'paper'
    opening?: { failed: boolean; retry: () => void } | null
  }) => (
    <div
      data-testid="chat-interface"
      data-auto-confirm={autoConfirmQuotedContext ? 'true' : 'false'}
      data-selected-model={selection?.model}
      data-provider={selection?.provider}
      data-resource-scope={resourceScope ? JSON.stringify(resourceScope) : ''}
      data-open-session={openSession ? JSON.stringify(openSession) : ''}
      data-surface={surface ?? ''}
      data-opening={opening ? (opening.failed ? 'failed' : 'loading') : 'none'}
    >
      {noteId}
      {opening && (
        <button type="button" data-testid="chat-opening-retry" onClick={opening.retry}>
          Retry chat opening
        </button>
      )}
      {onOpenNote && (
        <button
          type="button"
          onClick={() => onOpenNote({ taskId: 'chat-task', fileName: 'Saved Note.md', title: 'Saved Note' })}
        >
          Open saved note
        </button>
      )}
      {quotedContext && !autoConfirmQuotedContext && (
        <div data-testid="mock-quoted-context-popup" data-quoted-context-popup="true">
          <textarea
            aria-label="Selected from note"
            value={quotedContext.text}
            onChange={(event) => onUpdateQuotedContext?.({ text: event.target.value, html: event.target.value })}
          />
          <button type="button" onClick={onConfirmQuotedContext}>
            Add to chat
          </button>
          <button type="button" onClick={onClearQuotedContext}>
            Cancel
          </button>
        </div>
      )}
    </div>
  ),
}))

function renderPaperReader({ withExit = false, locale = i18n } = {}) {
  const tree = (props: SlotPropsBundle) => {
    const reader = <PaperReader {...paperReaderProps(props)} />
    return (
      <I18nextProvider i18n={locale}>
        <NotificationProvider>
          {withExit ? <WorkspaceExitProvider>{reader}</WorkspaceExitProvider> : reader}
          <NotificationContainer />
        </NotificationProvider>
      </I18nextProvider>
    )
  }
  const view = trackPaperReader(renderSlotTree(tree))
  return { ...view, rerender: () => view.rerender(tree) }
}

async function showDesktopPanel(...args: Parameters<typeof activateDesktopPanel>) {
  await activateDesktopPanel(...args)
  await settleLazyContent()
}

describe('PaperReader', () => {
  const originalInnerWidth = window.innerWidth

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

  function selectElementText(element: Element): void {
    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(element)
    selection?.removeAllRanges()
    selection?.addRange(range)
  }

  function mockRangeRect(getRect: () => DOMRect): () => void {
    return mockRangeRects(() => [getRect()])
  }

  function mockRangeRects(getRects: () => DOMRect[]): () => void {
    const rangePrototype = Range.prototype as Range & {
      getClientRects?: () => DOMRectList
      getBoundingClientRect?: () => DOMRect
    }
    const originalGetClientRects = rangePrototype.getClientRects
    const originalGetBoundingClientRect = rangePrototype.getBoundingClientRect

    Object.defineProperty(rangePrototype, 'getClientRects', {
      configurable: true,
      value: vi.fn(() => getRects() as unknown as DOMRectList),
    })
    Object.defineProperty(rangePrototype, 'getBoundingClientRect', {
      configurable: true,
      value: vi.fn(() => getRects()[0]),
    })

    return () => {
      if (originalGetClientRects) {
        Object.defineProperty(rangePrototype, 'getClientRects', {
          configurable: true,
          value: originalGetClientRects,
        })
      } else {
        Reflect.deleteProperty(rangePrototype, 'getClientRects')
      }
      if (originalGetBoundingClientRect) {
        Object.defineProperty(rangePrototype, 'getBoundingClientRect', {
          configurable: true,
          value: originalGetBoundingClientRect,
        })
      } else {
        Reflect.deleteProperty(rangePrototype, 'getBoundingClientRect')
      }
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    paperReaderLensStore.reset()
    rendererState.inlineTranslations = false
    mockSelectedModels = ['gpt-4o-mini']
    mockExtraChatModels = []
    mockChatModelsOverride = null
    mockEndpoints = [
      { endpoint_id: 'openai', display_name: 'OpenAI', enabled: true },
      { endpoint_id: 'lab', display_name: 'Lab', enabled: true },
      { endpoint_id: 'prov-2', display_name: 'Provider 2', enabled: true },
    ]
    mockCatalogStatus = 'ready'
    mockCatalogError = null
    mockAdditionalCatalogSources = []
    mockRefreshCatalog.mockReset()
    mockRefreshCatalog.mockResolvedValue(undefined)
    modelDefaultsState.current = purposeDefaults()
    mockGetTaskStatus.mockResolvedValue({
      task_id: 'parse-task',
      type: 'paper_parse',
      status: 'completed',
      progress: 100,
      current_step: 'completed',
      created_at: '',
      updated_at: '',
      model: 'mineru',
      original_filename: 'paper.pdf',
    })
    mockRetryPaperReaderParse.mockResolvedValue({ task_id: 'parse-task-retry', status: 'pending' })
    mockGetPaperProgress.mockImplementation(async (paperId: string) => ({
      paper_id: paperId,
      read_fraction: 0,
      opened: false,
    }))
    mockReportPaperReading.mockImplementation(async (paperId: string, value: number) => ({
      paper_id: paperId,
      read_fraction: value,
      opened: true,
    }))
    mockReorderPapers.mockResolvedValue({ success: true })
    mockCropFigure.mockResolvedValue('blob:cropped-paper-figure')
    resetPaperReaderTranslationRunHostForTest()
    paperReaderTranslationRunner.resetForTest()
    window.localStorage.clear()
    clearPaperLayoutStorage()
    window.sessionStorage.clear()
    setAccountSession('alice')
    resetToolbarPreferencesStore('alice')
    setViewportWidth(1440)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 200 })))
    mockListPaperReaderDocuments.mockResolvedValue([
      {
        task_id: 'task-paper',
        file_name: 'paper.md',
        display_name: 'A Review on Large Language Models',
        mtime: 1,
        created_at: '',
      },
    ])
    mockGetPaperReaderMarkdownContent.mockResolvedValue('# Paper markdown')
    mockGetPaperReaderPdfManifest.mockResolvedValue({
      pdfhash: { original_name: 'paper.pdf', hash_name: 'pdfhash.pdf', pages: 3 },
    })
    mockGetPaperReaderMineruLayout.mockResolvedValue({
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
    mockGetPaperReaderTranslations.mockResolvedValue({ translations: {} })
    mockGetPaperReaderTranslationSettings.mockResolvedValue({
      translate_tables: true,
      translate_mineru_non_translatable_text: true,
      table_skip_word_threshold: 3,
      force_translate_table_header_edges: true,
    })
    mockGeneratePaperReaderTranslations.mockResolvedValue({
      translations: { 'p1-b2': '第二段论文译文' },
    })
    mockRetranslatePaperReaderBlock.mockResolvedValue({
      translations: { 'p1-b1': '重新翻译的论文段落译文' },
    })
    mockDeletePaperReaderTranslations.mockImplementation(async (taskId: string) => ({ success: true, trash_id: taskId }))
    mockRestoreTrashItem.mockResolvedValue({ success: true })
    mockListTrash.mockResolvedValue([])
    mockDeleteTrashItem.mockResolvedValue({ success: true })
    mockEmptyTrash.mockResolvedValue({ success: true, purged: 0 })
    mockUploadPaperReaderDocument.mockResolvedValue({
      task_id: 'uploaded-paper',
      document_id: 'uploaded-paper',
      file_name: 'note.md',
      markdown_file_name: 'note.md',
      display_name: 'Custom Uploaded Paper',
      mtime: 2,
      created_at: '',
      size: 128,
      note_type: 'markdown',
      storage_prefix: 'users/testuser/PaperReader/custom-uploaded-paper-abc123',
      pdf_file_name: 'paper-a.pdf',
      json_file_name: 'paper-b.json',
    })
    mockDeletePaperReaderDocument.mockResolvedValue({
      success: true,
      message: 'Paper task-paper deleted',
      task_id: 'task-paper',
    })
    mockListCourses.mockResolvedValue([])
    mockSearchAll.mockReset()
    mockSearchAll.mockResolvedValue({ query: '', limit: 5, groups: [] })
    mockListHtmlNotes.mockReset()
    mockListHtmlNotes.mockResolvedValue([])
    mockListFolders.mockReset()
    mockListFolders.mockResolvedValue([])
    mockListPaperFolders.mockReset()
    mockListPaperFolders.mockResolvedValue([])
    mockCreatePaperFolder.mockReset()
    mockUpdatePaperFolder.mockReset()
    mockReorderPaperFolders.mockReset()
    mockDeletePaperFolder.mockReset()
    mockMovePapers.mockReset()
    lensServer.clear()
    mockUndoPaperReaderLensHighlights.mockReset()
    mockGetPaperReaderLensWorkspace.mockImplementation(async (taskId: string) => {
      const stored = lensServer.get(taskId)
      return stored
        ? {
            task_id: taskId,
            version: stored.version,
            workspace: stored.workspace,
            paper_created_at: stored.paperCreatedAt ?? '',
          }
        : {
            task_id: taskId,
            version: 0,
            workspace: { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } },
            paper_created_at: '',
          }
    })
    mockSavePaperReaderLensWorkspace.mockImplementation(
      async (
        taskId: string,
        baseVersion: number,
        paperCreatedAt: string,
        workspace: Record<string, unknown>,
      ) => {
        const stored = lensServer.get(taskId)
        const version = stored?.version ?? 0
        const serverCreatedAt = stored?.paperCreatedAt ?? ''
        if (paperCreatedAt !== serverCreatedAt) {
          throw Object.assign(new MockConflictError('paper replaced'), {
            detail: { reason: 'paper_replaced', current_version: version },
          })
        }
        if (baseVersion !== version) throw new MockConflictError('stale')
        lensServer.set(taskId, { version: version + 1, workspace, paperCreatedAt: serverCreatedAt })
        return { task_id: taskId, version: version + 1, workspace, paper_created_at: serverCreatedAt }
      },
    )
    mockListPaperReaderAnnotations.mockResolvedValue({ papers: [] })
    mockExportPaperReaderHtml.mockResolvedValue(new Blob(['embedded-html'], { type: 'text/html;charset=utf-8' }))
    mockExportPaperReaderPdf.mockResolvedValue(new Blob(['%PDF'], { type: 'application/pdf' }))
  })

  it('loads paper documents through the separate paper_reader API and reuses shared renderers', async () => {
    renderPaperReader()

    const statusBar = await screen.findByTestId('paper-reader-markdown-statusbar')
    expect(await within(statusBar).findByText('A Review on Large Language Models')).toBeInTheDocument()

    await waitFor(() => {
      expect(mockGetPaperReaderMarkdownContent).toHaveBeenCalledWith('task-paper', 'paper.md')
    })

    await showDesktopPanel(userEvent, 'pdf')

    expect(screen.getByTestId('sidebar-pdf-viewer')).toHaveTextContent(
      '/api/paper_reader/task/task-paper/file/pdfhash.pdf',
    )
    expect(screen.getByTestId('markdown-renderer')).toHaveAttribute('data-block-per-line', 'true')
    expect(screen.getByTestId('markdown-renderer')).toHaveAttribute(
      'data-base-image-path',
      '/api/paper_reader/task/task-paper/file/',
    )
    expect(screen.getByTestId('chat-interface')).toHaveTextContent('paper/task-paper')
    expect(screen.getByTestId('chat-interface')).toHaveAttribute(
      'data-resource-scope',
      JSON.stringify({ kind: 'paper_reader', task_id: 'task-paper', file_name: 'paper.md', current_hash: 'pdfhash' }),
    )
  })

  it('keeps the paper title above a headingless body and lets readers switch PDFs', async () => {
    setViewportWidth(390)
    mockGetPaperReaderMarkdownContent.mockResolvedValueOnce('An introduction without a heading.')
    mockGetPaperReaderPdfManifest.mockResolvedValueOnce({
      main: { original_name: 'main.pdf', hash_name: 'main.pdf', pages: 3 },
      appendix: { original_name: 'appendix.pdf', hash_name: 'appendix.pdf', pages: 1 },
    })
    renderPaperReader()
    await screen.findByText('An introduction without a heading.')
    const content = within(screen.getByTestId('paper-reader-markdown-content'))
    expect(content.getByRole('heading', { level: 2, name: 'A Review on Large Language Models' })).toBeVisible()
    expect(content.queryByText('Paper')).not.toBeInTheDocument()
    const appendix = content.getByRole('button', { name: 'appendix.pdf' })
    await userEvent.click(appendix)
    expect(appendix).toHaveAttribute('aria-pressed', 'true')
    expect(content.getByRole('button', { name: 'main.pdf' })).toHaveAttribute('aria-pressed', 'false')
  })

  describe('requested paper deep link', () => {
    afterEach(() => {
      window.history.replaceState({}, '', '/')
    })

    it('forces the authoritative list for a ?paper= target and lands on it', async () => {
      window.history.replaceState({}, '', '/?paper=task-paper')
      renderPaperReader()

      await waitFor(() => {
        expect(mockListPaperReaderDocuments).toHaveBeenCalledWith(expect.objectContaining({ force: true }))
      })
      await waitFor(() => {
        expect(mockGetPaperReaderMarkdownContent).toHaveBeenCalledWith('task-paper', 'paper.md')
      })
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it.each([
      ['/', 'first'],
      ['/?paper=target', 'target'],
    ])('retries a failed paper list and opens the expected paper at %s', async (url, taskId) => {
      window.history.replaceState({}, '', url)
      mockListPaperReaderDocuments.mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValue([
        { task_id: 'first', file_name: 'first.md', display_name: 'First paper', mtime: 2, created_at: '' },
        { task_id: 'target', file_name: 'target.md', display_name: 'Target paper', mtime: 1, created_at: '' },
      ])
      renderPaperReader()

      const alerts = await screen.findAllByRole('alert')
      const alert = alerts.find((element) => element.textContent?.includes('Failed to load papers'))
      if (!alert) throw new Error('Missing list load alert')
      expect(alert).toHaveTextContent('Failed to load papers.')
      await userEvent.click(getButton(alert, 'Retry'))

      expect(await screen.findByTestId('markdown-renderer')).toHaveTextContent('# Paper markdown')
      expect(mockListPaperReaderDocuments).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }))
      expect(mockGetPaperReaderMarkdownContent).toHaveBeenCalledWith(taskId, `${taskId}.md`)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('surfaces a visible miss and opens no other paper when the target is gone', async () => {
      window.history.replaceState({}, '', '/?paper=deleted-paper')
      renderPaperReader()

      await waitFor(() => {
        expect(mockListPaperReaderDocuments).toHaveBeenCalledWith(expect.objectContaining({ force: true }))
      })
      expect(await screen.findByRole('alert')).toHaveTextContent('The requested paper is no longer available.')
      expect(screen.queryByText('A Review on Large Language Models', { selector: '[role="button"], button' })).toBeNull()
      expect(mockGetPaperReaderMarkdownContent).not.toHaveBeenCalled()
    })
  })

  describe('Chat opening', () => {
    it('tells Chat the paper list is still loading, then clears the opening once the first paper opens', async () => {
      let resolveList: ((items: Array<Record<string, unknown>>) => void) | undefined
      mockListPaperReaderDocuments.mockImplementation(
        () =>
          new Promise<Array<Record<string, unknown>>>((resolve) => {
            resolveList = resolve
          }),
      )
      renderPaperReader()

      expect(await screen.findByTestId('chat-interface')).toHaveAttribute('data-opening', 'loading')
      expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-surface', 'paper')

      await act(async () => {
        resolveList?.([
          { task_id: 'task-paper', file_name: 'paper.md', display_name: 'First paper', mtime: 1, created_at: '' },
        ])
      })

      await waitFor(() => expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-opening', 'none'))
    })

    it('marks the opening failed when the paper list could not be read and retries the list', async () => {
      mockListPaperReaderDocuments
        .mockRejectedValueOnce(new Error('Failed to fetch'))
        .mockResolvedValue([
          { task_id: 'task-paper', file_name: 'paper.md', display_name: 'Recovered paper', mtime: 1, created_at: '' },
        ])
      const user = userEvent.setup()
      renderPaperReader()

      await waitFor(() => expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-opening', 'failed'))
      await user.click(screen.getByTestId('chat-opening-retry'))

      await waitFor(() =>
        expect(mockListPaperReaderDocuments).toHaveBeenLastCalledWith(expect.objectContaining({ force: true })),
      )
      await waitFor(() => expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-opening', 'none'))
    })

    it('keeps the opening closed when the library is empty and a dropped upload fails', async () => {
      mockListPaperReaderDocuments.mockResolvedValue([])
      mockUploadPaperReaderDocument.mockRejectedValueOnce(new Error('Failed to upload'))
      renderPaperReader()

      expect(await screen.findByTestId('chat-interface')).toHaveAttribute('data-opening', 'none')
      expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-surface', 'paper')
      await screen.findByText('No papers yet. Upload a PDF to start reading here.')
      const root = document.querySelector<HTMLElement>('[data-library="paper"]')
      if (!root) throw new Error('Missing paper library')
      fireEvent.drop(root, { dataTransfer: { types: ['Files'], files: [new File(['%PDF-1.4'], 'failed.pdf')] } })

      await waitFor(() => expect(mockUploadPaperReaderDocument).toHaveBeenCalled())
      expect((await screen.findAllByText(/Failed to upload PDF\./)).length).toBeGreaterThan(0)
      expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-opening', 'none')
    })
  })

  it('follows changes to the saved Chat purpose default', async () => {
    const defaults = (model: string, provider: string) => ({
      defaults: { chat: { endpoint_id: provider, model, source: 'saved' as const, thinking: '', invalidated: null } },
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    })
    modelDefaultsState.current = defaults('chat-model-a', 'openai')
    const view = renderPaperReader()

    expect(await screen.findByTestId('chat-interface')).toHaveAttribute('data-selected-model', 'chat-model-a')
    expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-provider', 'openai')

    modelDefaultsState.current = defaults('chat-model-b', 'lab')
    view.rerender()

    await waitFor(() => {
      expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-selected-model', 'chat-model-b')
    })
    expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-provider', 'lab')
    modelDefaultsState.current = null
  })

  it('updates the visible Files list when cached document list revalidation returns fresh items', async () => {
    mockListPaperReaderDocuments.mockImplementation(
      (options?: { onBackgroundRefresh?: (items: Array<Record<string, unknown>>) => void }) => {
        setTimeout(() => {
          options?.onBackgroundRefresh?.([
            {
              task_id: 'fresh-paper',
              file_name: 'fresh.md',
              display_name: 'Fresh Paper',
              mtime: 2,
              created_at: '',
            },
          ])
        }, 0)
        return Promise.resolve([
          {
            task_id: 'cached-paper',
            file_name: 'cached.md',
            display_name: 'Cached Paper',
            mtime: 1,
            created_at: '',
          },
        ])
      },
    )

    renderPaperReader()

    await screen.findAllByText('Fresh Paper')
    expect(screen.queryByText('Cached Paper')).not.toBeInTheDocument()
    expect(mockListPaperReaderDocuments).toHaveBeenCalledWith(
      expect.objectContaining({
        onBackgroundRefresh: expect.any(Function),
      }),
    )
  })

  function scrollPaperTo(scrollTop: number) {
    const scroller = screen.getByTestId('paper-reader-markdown-scroll')
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: 200 },
      scrollHeight: { configurable: true, value: 1000 },
    })
    fireEvent.scroll(scroller, { target: { scrollTop } })
  }

  function mockReadingProgressStore() {
    let stored = 0
    let trashed = false
    const progress = () => ({ paper_id: 'task-paper', read_fraction: stored, opened: stored > 0 })
    mockGetPaperProgress.mockImplementation(async () => progress())
    mockReportPaperReading.mockImplementation(async (_paperId: string, value: number) => {
      if (trashed) throw new ApiError('Deleted', 404, 'Not Found')
      stored = Math.max(stored, value)
      return progress()
    })
    mockDeletePaperReaderDocument.mockImplementationOnce(async () => {
      trashed = true
      return { success: true }
    })
    mockRestoreTrashItem.mockImplementationOnce(async () => {
      trashed = false
      return { success: true }
    })
    return () => stored
  }

  it('saves pending reading progress before trashing a paper and continues after Undo', async () => {
    const user = userEvent.setup()
    const stored = mockReadingProgressStore()
    let loadBody!: (content: string) => void
    mockGetPaperReaderMarkdownContent.mockReturnValueOnce(new Promise<string>((resolve) => {
      loadBody = resolve
    }))
    const { unmount } = renderPaperReader()
    await screen.findByText('Loading markdown')
    scrollPaperTo(0)
    expect(mockReportPaperReading).not.toHaveBeenCalled()
    await act(async () => loadBody('# Paper markdown'))
    await screen.findByTestId('markdown-renderer')
    await waitFor(() => expect(stored()).toBe(0.2))
    scrollPaperTo(400)
    expect(stored()).toBe(0.2)
    await choosePaperAction(user, 'A Review on Large Language Models', 'Delete')
    await user.click(getButton(document.body, 'Delete'))
    await screen.findByText('Moved to Trash')
    expect(stored()).toBe(0.6)
    scrollPaperTo(0)
    await user.click(getButton(document.body, 'Undo'))
    await screen.findByTestId('markdown-renderer')
    const bar = screen.getByRole('progressbar', { name: 'Reading progress' })
    expect(bar).toHaveAttribute('aria-valuenow', '0')
    scrollPaperTo(800)
    expect(bar).toHaveAttribute('aria-valuenow', '100')
    scrollPaperTo(0)
    expect(bar).toHaveAttribute('aria-valuenow', '0')
    expect(stored()).toBe(0.6)
    expect(mockReportPaperReading).toHaveBeenCalledTimes(2)
    unmount()
    expect(stored()).toBe(1)
  }, 15_000)

  it('recovers a failed reading report after Undo of a deletion', async () => {
    const user = userEvent.setup()
    const title = 'A Review on Large Language Models'
    const stored = mockReadingProgressStore()
    const { unmount } = renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    scrollPaperTo(0)
    await waitFor(() => expect(mockReportPaperReading).toHaveBeenCalledWith('task-paper', 0.2, {}))
    let fail!: (error: Error) => void
    mockReportPaperReading.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      fail = reject
    }))
    scrollPaperTo(400)
    await choosePaperAction(user, title, 'Delete')
    await user.click(getButton(document.body, 'Delete'))
    await waitFor(() => expect(mockReportPaperReading).toHaveBeenLastCalledWith('task-paper', 0.6, {}))
    expect(mockDeletePaperReaderDocument).not.toHaveBeenCalled()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await act(async () => fail(new ApiError('Storage unavailable', 503, 'Service Unavailable')))
    } finally {
      warn.mockRestore()
    }
    await screen.findByText('Moved to Trash')
    expect(mockDeletePaperReaderDocument).toHaveBeenCalledWith('task-paper')
    expect(stored()).toBe(0.2)
    window.dispatchEvent(new Event('pagehide'))
    expect(mockReportPaperReading).toHaveBeenCalledTimes(2)
    scrollPaperTo(0)
    await user.click(getButton(document.body, 'Undo'))
    await screen.findByTestId('markdown-renderer')
    expect(mockRestoreTrashItem).toHaveBeenCalledWith('paper', 'task-paper')
    unmount()
    expect(stored()).toBe(0.6)
    expect(mockReportPaperReading).toHaveBeenCalledTimes(3)
    expect(mockReportPaperReading).toHaveBeenLastCalledWith('task-paper', 0.6, expect.any(Object))
  }, 15_000)

  it('leaves a failed paper without reading or writing progress', async () => {
    mockListPaperReaderDocuments.mockResolvedValueOnce([
      {
        task_id: 'failed-paper',
        file_name: 'note.md',
        display_name: 'Failed Paper',
        mtime: 2,
        created_at: '',
        parse_status: 'failed',
        parse_error: 'MinerU download failed',
      },
    ])
    const { unmount } = renderPaperReader()
    await screen.findByText('MinerU download failed')
    unmount()
    expect(mockReportPaperReading).not.toHaveBeenCalled()
    expect(mockGetPaperProgress).not.toHaveBeenCalled()
  })

  it('moves a paper to Trash after saving its browser annotations, then restores it with Undo', async () => {
    // A full PaperReader mount runs several asynchronous readers under coverage.
    // Keep the default waitFor deadline below strict; this only gives constrained
    // CI runners enough time to schedule the complete interaction.
    const user = userEvent.setup()
    const documentId = 'task-paper-paper.md'

    renderPaperReader()

    await findButton(document.body, 'More actions for A Review on Large Language Models')
    await screen.findByTestId('markdown-renderer')
    window.localStorage.setItem(getLegacyPaperReaderLensWorkspaceStorageKey(documentId), '{"notes":{"p1-b1":"keep"}}')
    mockSavePaperReaderLensWorkspace.mockClear()
    mockDeletePaperReaderDocument.mockClear()

    await choosePaperAction(user, 'A Review on Large Language Models', 'Delete')
    expect(screen.getByText('Delete Paper')).toBeInTheDocument()
    expect(screen.getByText(TRASH_RECOVERY)).toBeInTheDocument()

    await user.click(getButton(document.body, 'Delete'))

    await waitFor(() => {
      expect(mockDeletePaperReaderDocument).toHaveBeenCalledWith('task-paper')
      expect(queryButton(document.body, 'More actions for A Review on Large Language Models')).not.toBeInTheDocument()
    })
    expect(mockSavePaperReaderLensWorkspace).toHaveBeenCalledWith(
      'task-paper',
      0,
      '',
      expect.objectContaining({ notes: { 'p1-b1': 'keep' } }),
    )
    expect(mockSavePaperReaderLensWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
      mockDeletePaperReaderDocument.mock.invocationCallOrder[0],
    )
    expect(window.localStorage.getItem(getLegacyPaperReaderLensWorkspaceStorageKey(documentId))).toBeNull()
    expect(screen.getByText('No papers yet. Upload a PDF to start reading here.')).toBeInTheDocument()

    expect(await screen.findByText('Moved to Trash')).toBeInTheDocument()
    await user.click(getButton(document.body, 'Undo'))

    await waitFor(() => expect(mockRestoreTrashItem).toHaveBeenCalledWith('paper', 'task-paper'))
    expect(await findButton(document.body, 'More actions for A Review on Large Language Models')).toBeInTheDocument()
  }, 15_000)

  it('deletes the paper when saving its browser annotations fails and keeps the browser copy', async () => {
    const user = userEvent.setup()
    const documentId = 'task-paper-paper.md'

    renderPaperReader()

    await findButton(document.body, 'More actions for A Review on Large Language Models')
    await screen.findByTestId('markdown-renderer')
    window.localStorage.setItem(getLegacyPaperReaderLensWorkspaceStorageKey(documentId), '{"notes":{"p1-b1":"keep"}}')
    mockSavePaperReaderLensWorkspace.mockRejectedValueOnce(new Error('lens save failed'))

    await choosePaperAction(user, 'A Review on Large Language Models', 'Delete')
    await user.click(getButton(document.body, 'Delete'))

    await waitFor(() => {
      expect(mockDeletePaperReaderDocument).toHaveBeenCalledWith('task-paper')
      expect(queryButton(document.body, 'More actions for A Review on Large Language Models')).not.toBeInTheDocument()
    })
    expect(mockSavePaperReaderLensWorkspace).toHaveBeenCalled()
    expect(window.localStorage.getItem(getLegacyPaperReaderLensWorkspaceStorageKey(documentId))).toContain('keep')
  }, 15_000)

  async function trashAfterFailedReadingReport(user: ReturnType<typeof userEvent.setup>) {
    const paper = {
      task_id: 'task-paper',
      file_name: 'paper.md',
      display_name: 'A Review on Large Language Models',
      mtime: 1,
      created_at: '2026-12-05T09:00:00Z',
    }
    mockListPaperReaderDocuments.mockResolvedValue([paper])
    const first = renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    scrollPaperTo(0)
    await waitFor(() => expect(mockReportPaperReading).toHaveBeenCalledWith('task-paper', 0.2, {}))
    scrollPaperTo(400)
    mockReportPaperReading.mockRejectedValueOnce(new ApiError('Storage unavailable', 503, 'Service Unavailable'))
    await choosePaperAction(user, paper.display_name, 'Delete')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await user.click(getButton(document.body, 'Delete'))
      await screen.findByText('Moved to Trash')
    } finally {
      warn.mockRestore()
    }
    first.unmount()
    expect(mockReportPaperReading.mock.calls.map(([, value]) => value)).toEqual([0.2, 0.6])
    return paper
  }

  it('recovers a failed reading report 8 days after restoring a paper from Trash', async () => {
    const user = userEvent.setup()
    const stored = mockReadingProgressStore()
    const paper = await trashAfterFailedReadingReport(user)
    expect(stored()).toBe(0.2)

    const other = { task_id: 'other', file_name: 'other.md', display_name: 'Other paper', mtime: 2, created_at: '' }
    mockListPaperReaderDocuments.mockResolvedValueOnce([other]).mockResolvedValue([other, paper])
    mockListTrash.mockResolvedValueOnce([
      {
        kind: 'paper',
        id: 'task-paper',
        name: 'A Review on Large Language Models',
        deleted_at: '2026-12-05T10:00:00',
        expires_at: '2026-12-12T10:00:00',
        days_left: 4,
      },
    ])
    const second = renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    expect(mockReportPaperReading).toHaveBeenCalledTimes(2)
    await user.click(getButton(document.body, 'Trash'))
    expect(await screen.findByRole('dialog', { name: 'Trash' })).toBeInTheDocument()

    await user.click(await screen.findByRole('button', { name: 'Restore: A Review on Large Language Models' }))

    await waitFor(() => expect(mockRestoreTrashItem).toHaveBeenCalledWith('paper', 'task-paper'))
    expect(await findButton(document.body, 'More actions for A Review on Large Language Models')).toBeInTheDocument()
    expect(mockListPaperReaderDocuments).toHaveBeenLastCalledWith({ force: true })
    const now = Date.now
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 8 * 24 * 60 * 60 * 1000)
    try {
      expect(screen.getByTestId('chat-interface')).toHaveTextContent('paper/other')
      await user.click(await screen.findByRole('button', { name: /^A Review on Large Language Models/ }))
      await waitFor(() => expect(screen.getByTestId('chat-interface')).toHaveTextContent('paper/task-paper'))
      await screen.findByTestId('markdown-renderer')
      scrollPaperTo(0)
      second.unmount()
    } finally {
      clock.mockRestore()
    }
    expect(stored()).toBe(0.6)
  }, 15_000)

  it('shows a restored course in the filter and shows its papers with the course name', async () => {
    mockListCourses.mockResolvedValueOnce([]).mockResolvedValue([
      { id: 'os', name: 'Operating Systems', sort_order: 0, prerequisite_ids: [], created_at: '', updated_at: '' },
    ])
    mockListPaperReaderDocuments
      .mockResolvedValueOnce([
        {
          task_id: 'task-paper',
          file_name: 'paper.md',
          display_name: 'A Review on Large Language Models',
          mtime: 1,
          created_at: '',
          course_id: null,
        },
      ])
      .mockResolvedValue([
        {
          task_id: 'task-paper',
          file_name: 'paper.md',
          display_name: 'A Review on Large Language Models',
          mtime: 1,
          created_at: '',
          course_id: 'os',
        },
      ])
    mockListTrash.mockResolvedValueOnce([
      {
        kind: 'course',
        id: 'os',
        name: 'Operating Systems',
        deleted_at: '2026-12-05T10:00:00',
        expires_at: '2026-12-12T10:00:00',
        days_left: 4,
      },
    ])
    const user = userEvent.setup()
    renderPaperReader()

    await findButton(document.body, 'More actions for A Review on Large Language Models')
    await user.click(getButton(document.body, 'Filter and search'))
    expect(screen.queryByRole('menuitemradio', { name: 'Operating Systems' })).not.toBeInTheDocument()
    await user.keyboard('{Escape}')

    await user.click(getButton(document.body, 'Trash'))
    expect(await screen.findByRole('dialog', { name: 'Trash' })).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'Restore: Operating Systems' }))

    await waitFor(() => expect(mockRestoreTrashItem).toHaveBeenCalledWith('course', 'os'))
    await user.click(getButton(document.body, 'Filter and search'))
    expect(await screen.findByRole('menuitemradio', { name: 'Operating Systems' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(mockListCourses).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(mockListPaperFolders).toHaveBeenCalledTimes(2))
    expect(mockListPaperReaderDocuments).toHaveBeenLastCalledWith({ force: true })
    expect(screen.getByTestId('chat-interface')).toHaveTextContent('paper/task-paper')

    const paperRow = await screen.findByRole('button', { name: /^A Review on Large Language Models/ })
    expect(within(paperRow).getByText('Operating Systems')).toBeInTheDocument()
  }, 15_000)

  describe('library management', () => {
    const library = [
      { task_id: 'old-paper', file_name: 'note.md', display_name: 'Beta Networks', mtime: 1, created_at: '', course_id: 'os' },
      { task_id: 'new-paper', file_name: 'note.md', display_name: 'Alpha Vision', mtime: 5, created_at: '', course_id: null },
      { task_id: 'mid-paper', file_name: 'note.md', display_name: 'Gamma Attention', mtime: 3, created_at: '', course_id: null },
    ]

    function filesListTitles(): string[] {
      return Array.from(document.querySelectorAll<HTMLElement>('[data-library="paper"] [data-row]')).map(
        (row) => row.querySelector<HTMLElement>('[data-row-open] .truncate')?.textContent ?? '',
      )
    }

    async function chooseFilterItem(user: ReturnType<typeof userEvent.setup>, name: string, role = 'menuitemradio') {
      await user.click(getButton(document.body, 'Filter and search'))
      await user.click(screen.getByRole(role, { name }))
      await user.keyboard('{Escape}')
    }

    beforeEach(() => {
      mockListPaperReaderDocuments.mockResolvedValue(library)
      mockListCourses.mockResolvedValue([
        { id: 'os', name: 'Operating Systems', sort_order: 0, prerequisite_ids: [], created_at: '', updated_at: '' },
      ])
    })

    it('lists papers newest first, filters them by title and sorts them by name', async () => {
      const user = userEvent.setup()
      renderPaperReader()
      await findButton(document.body, 'More actions for Alpha Vision')

      expect(filesListTitles()).toEqual(['Alpha Vision', 'Gamma Attention', 'Beta Networks'])

      await chooseFilterItem(user, 'Name')
      expect(filesListTitles()).toEqual(['Alpha Vision', 'Beta Networks', 'Gamma Attention'])

      await user.click(getButton(document.body, 'Filter and search'))
      const search = screen.getByRole('searchbox', { name: 'Search paper titles' })
      await user.type(search, 'ATTEN')
      await waitFor(() => expect(filesListTitles()).toEqual(['Gamma Attention']))

      await user.clear(search)
      await user.type(search, 'zzz')
      expect(await screen.findByText('No matching items')).toBeInTheDocument()
      expect(search).toHaveValue('zzz')
      await user.click(screen.getByRole('menuitemradio', { name: 'Operating Systems' }))
      await user.keyboard('{Escape}')
      await user.click(getButton(document.body, 'Clear filters and search'))
      await waitFor(() =>
        expect(filesListTitles()).toEqual(['Alpha Vision', 'Gamma Attention', 'Beta Networks']),
      )
      await user.click(getButton(document.body, 'Filter and search'))
      expect(screen.getByRole('searchbox', { name: 'Search paper titles' })).toHaveValue('')
      expect(screen.getByRole('menuitemradio', { name: 'All courses' })).toHaveAttribute('aria-checked', 'true')
    })

    it('opens a note saved from the paper chat in the Notes workspace', async () => {
      const user = userEvent.setup()
      mockNavigate.mockClear()
      renderPaperReader()
      await screen.findByTestId('chat-interface')

      await user.click(getButton(document.body, 'Open saved note'))

      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/html-notes?note=chat-task'))
    })

    it('lists only paper controls in the Files list when it is empty', async () => {
      mockListPaperReaderDocuments.mockResolvedValue([])
      renderPaperReader()

      await screen.findByText('No papers yet. Upload a PDF to start reading here.')
      expect(queryButton(document.body, 'Open Notes')).not.toBeInTheDocument()
      expect(screen.queryByText(/Markdown notes live in Notes/)).not.toBeInTheDocument()
    })

    it('lists only paper controls in the Files list when it has papers', async () => {
      renderPaperReader()

      await findButton(document.body, 'More actions for Alpha Vision')
      expect(queryButton(document.body, 'Open Notes')).not.toBeInTheDocument()
      expect(screen.queryByText(/Markdown notes live in Notes/)).not.toBeInTheDocument()
    })

    it('filters papers by course and shows the course name on assigned papers', async () => {
      const user = userEvent.setup()
      renderPaperReader()
      await findButton(document.body, 'More actions for Beta Networks')
      expect(screen.getByText('Operating Systems')).toBeInTheDocument()

      await chooseFilterItem(user, 'Operating Systems')
      expect(filesListTitles()).toEqual(['Beta Networks'])

      await chooseFilterItem(user, 'Uncategorized')
      expect(filesListTitles()).toEqual(['Alpha Vision', 'Gamma Attention'])
    })

    it('renames a paper inline and reloads the list', async () => {
      const user = userEvent.setup()
      mockRenamePaperReaderDocument.mockResolvedValue({ success: true, new_title: 'Delta', new_file_name: 'note.md' })
      renderPaperReader()
      await findButton(document.body, 'More actions for Alpha Vision')
      mockListPaperReaderDocuments.mockResolvedValue(
        library.map((item) => (item.task_id === 'new-paper' ? { ...item, display_name: 'Delta Vision' } : item)),
      )

      await choosePaperAction(user, 'Alpha Vision', 'Rename')
      const input = screen.getByRole('textbox', { name: 'New name' })
      expect(input).toHaveFocus()
      await user.clear(input)
      await user.type(input, 'Delta Vision{Enter}')

      await waitFor(() => expect(mockRenamePaperReaderDocument).toHaveBeenCalledWith('new-paper', 'Delta Vision'))
      expect(await findButton(document.body, 'More actions for Delta Vision')).toBeInTheDocument()
      expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument()
    })

    it('keeps the editor open with a message when the rename fails', async () => {
      const user = userEvent.setup()
      mockRenamePaperReaderDocument.mockRejectedValue(new Error('server error'))
      renderPaperReader()
      await findButton(document.body, 'More actions for Alpha Vision')

      await choosePaperAction(user, 'Alpha Vision', 'Rename')
      await user.type(screen.getByRole('textbox', { name: 'New name' }), ' v2{Enter}')

      expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the new name. server error')
      expect(screen.getByRole('textbox', { name: 'New name' })).toHaveValue('Alpha Vision v2')
    })

    it('cancels a blank title without calling the server and closes the editor on Escape', async () => {
      const user = userEvent.setup()
      renderPaperReader()
      await findButton(document.body, 'More actions for Alpha Vision')

      await choosePaperAction(user, 'Alpha Vision', 'Rename')
      await user.clear(screen.getByRole('textbox', { name: 'New name' }))
      await user.keyboard('{Enter}')
      expect(mockRenamePaperReaderDocument).not.toHaveBeenCalled()
      expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument()

      await choosePaperAction(user, 'Alpha Vision', 'Rename')
      await user.keyboard(' changed{Escape}')
      expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument()
      expect(mockRenamePaperReaderDocument).not.toHaveBeenCalled()
    })

    it('moves a paper into a course through the submenu', async () => {
      const user = userEvent.setup()
      mockMovePapers.mockResolvedValue([
        { task_id: 'new-paper', ok: true, folder_id: null, course_id: 'os', placement_version: 1 },
      ])
      renderPaperReader()
      await findButton(document.body, 'More actions for Alpha Vision')

      await choosePaperAction(user, 'Alpha Vision', 'Move to course: Alpha Vision')
      expect(screen.getByRole('menuitemradio', { name: 'Uncategorized' })).toHaveAttribute('aria-checked', 'true')
      await user.click(screen.getByRole('menuitemradio', { name: 'Operating Systems' }))

      await waitFor(() =>
        expect(mockMovePapers).toHaveBeenCalledWith([
          { task_id: 'new-paper', base_version: 0, folder_id: null, course_id: 'os' },
        ]),
      )
    })

    it('uploads PDF files dropped on the list', async () => {
      const user = userEvent.setup()
      mockUploadPaperReaderDocument.mockResolvedValueOnce({
        task_id: 'dropped-paper',
        document_id: 'dropped-paper',
        file_name: 'note.md',
        markdown_file_name: 'note.md',
        display_name: 'Dropped Paper',
        mtime: 9,
        created_at: '',
        size: 64,
        note_type: 'markdown',
      })
      renderPaperReader()
      await findButton(document.body, 'More actions for Alpha Vision')
      const root = document.querySelector<HTMLElement>('[data-library="paper"]')
      if (!root) throw new Error('Missing paper library')
      const pdf = new File(['%PDF-1.4'], 'dropped.pdf', { type: 'application/pdf' })
      fireEvent.drop(root, { dataTransfer: { types: ['Files'], files: [pdf] } })

      await waitFor(() =>
        expect(mockUploadPaperReaderDocument).toHaveBeenCalledWith({
          pdfFile: pdf,
          displayName: 'dropped',
          target: { folderId: null, courseId: null },
        }),
      )
      await showDesktopPanel(user, 'files')
      expect(await findButton(document.body, 'More actions for Dropped Paper')).toBeInTheDocument()
    })

    it('deletes selected papers one by one and keeps the failed ones selected', async () => {
      const user = userEvent.setup()
      mockDeletePaperReaderDocument.mockImplementation(async (taskId: string) => {
        if (taskId === 'mid-paper') throw new Error('server error')
        return { success: true, message: 'deleted', task_id: taskId }
      })
      renderPaperReader()
      await findButton(document.body, 'More actions for Alpha Vision')

      await choosePaperAction(user, 'Alpha Vision', 'Select multiple')
      await user.click(screen.getByRole('checkbox', { name: 'Select Gamma Attention' }))
      await user.click(getButton(document.body, 'Actions for selected items'))
      await user.click(screen.getByRole('menuitem', { name: 'Delete 2 papers' }))
      const dialog = screen.getByRole('dialog', { name: 'Delete selected' })
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

      await waitFor(() => {
        expect(mockDeletePaperReaderDocument).toHaveBeenCalledWith('new-paper')
        expect(mockDeletePaperReaderDocument).toHaveBeenCalledWith('mid-paper')
      })
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Could not update these papers: Gamma Attention. Retry the remaining selection.',
      )
      expect(queryButton(document.body, 'More actions for Alpha Vision')).not.toBeInTheDocument()
      expect(screen.getByRole('checkbox', { name: 'Select Gamma Attention' })).toHaveAttribute('aria-checked', 'true')
      expect(screen.getByText('1 selected')).toBeVisible()
    })
  })

  describe('paper folders', () => {
    const folder = (id: string, overrides: Partial<PaperFolder> = {}): PaperFolder => ({
      id,
      name: id,
      sort_order: 0,
      is_collapsed: false,
      course_id: null,
      version: 1,
      created_at: '',
      updated_at: '',
      ...overrides,
    })

    const paperItem = (overrides: Record<string, unknown> = {}) => ({
      task_id: 'new-paper',
      file_name: 'note.md',
      display_name: 'Alpha Vision',
      mtime: 5,
      created_at: '',
      course_id: null,
      folder_id: null,
      placement_version: 0,
      ...overrides,
    })

    const uploadResponse = (overrides: Record<string, unknown> = {}) => ({
      task_id: 'uploaded-paper',
      document_id: 'uploaded-paper',
      file_name: 'note.md',
      markdown_file_name: 'note.md',
      display_name: 'Custom Uploaded Paper',
      mtime: 2,
      created_at: '',
      size: 128,
      note_type: 'markdown',
      storage_prefix: 'users/testuser/PaperReader/custom-uploaded-paper-abc123',
      pdf_file_name: 'paper-a.pdf',
      json_file_name: 'paper-b.json',
      ...overrides,
    })

    const course = (id: string, name: string) => ({
      id,
      name,
      sort_order: 0,
      prerequisite_ids: [],
      created_at: '',
      updated_at: '',
    })

    const folderHead = (id: string): HTMLElement | null =>
      document.querySelector<HTMLElement>(`[data-folder-head="${id}"]`)

    const requireFolderHead = (id: string): HTMLElement => {
      const head = folderHead(id)
      if (!head) throw new Error(`Missing folder head ${id}`)
      return head
    }

    afterEach(() => {
      window.history.replaceState({}, '', '/')
    })

    it('loads paper folders and moves a paper into one through its menu', async () => {
      const user = userEvent.setup()
      mockListPaperReaderDocuments.mockResolvedValue([paperItem()])
      mockListPaperFolders.mockResolvedValue([folder('f1', { name: 'Reading', version: 2 })])
      mockMovePapers.mockResolvedValue([
        { task_id: 'new-paper', ok: true, folder_id: 'f1', course_id: null, placement_version: 3 },
      ])
      renderPaperReader()
      await findButton(document.body, 'More actions for Alpha Vision')
      await waitFor(() => expect(folderHead('f1')).not.toBeNull())
      expect(within(requireFolderHead('f1')).getByText('Reading')).toBeInTheDocument()

      await choosePaperAction(user, 'Alpha Vision', 'Move to folder')
      await user.click(screen.getByRole('menuitemradio', { name: 'Reading' }))

      await waitFor(() =>
        expect(mockMovePapers).toHaveBeenCalledWith([
          { task_id: 'new-paper', base_version: 0, folder_id: 'f1' },
        ]),
      )
      await waitFor(() =>
        expect(document.querySelector('[data-folder="f1"] [data-row]')).not.toBeNull(),
      )
    })

    it('opens the upload dialog with the reading paper’s folder and course-qualified folder labels', async () => {
      const user = userEvent.setup()
      mockListCourses.mockResolvedValue([course('os', 'Operating Systems'), course('ml', 'Machine Learning')])
      mockListPaperFolders.mockResolvedValue([
        folder('f1', { name: 'Reading', course_id: 'os' }),
        folder('f2', { name: 'Reading', course_id: 'ml' }),
        folder('f3', { name: 'Notes', course_id: 'os' }),
      ])
      mockListPaperReaderDocuments.mockResolvedValue([
        paperItem({ task_id: 'task-paper', file_name: 'paper.md', display_name: 'A Review on Large Language Models', folder_id: 'f1', course_id: 'os' }),
      ])
      mockUploadPaperReaderDocument.mockResolvedValueOnce(
        uploadResponse({ task_id: 'uploaded-paper', document_id: 'uploaded-paper', folder_id: 'f1', placement_version: 1 }),
      )
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await waitFor(() => expect(folderHead('f1')).not.toBeNull())

      await user.click(getButton(document.body, 'Upload PDF'))
      const select = await screen.findByLabelText('Save to folder')
      expect(select).toHaveValue('f1')
      expect(within(select).getByRole('option', { name: 'Reading · Operating Systems' })).toBeInTheDocument()
      expect(within(select).getByRole('option', { name: 'Reading · Machine Learning' })).toBeInTheDocument()
      expect(within(select).getByRole('option', { name: 'Notes' })).toBeInTheDocument()

      const pdfFile = new File(['%PDF-1.4'], 'uploaded.pdf', { type: 'application/pdf' })
      await user.upload(screen.getByLabelText('PDF file'), pdfFile)
      await user.click(getButton(document.body, 'Upload'))

      await waitFor(() =>
        expect(mockUploadPaperReaderDocument).toHaveBeenCalledWith({
          pdfFile,
          jsonFile: undefined,
          displayName: 'uploaded',
          target: { folderId: 'f1', courseId: null },
        }),
      )
    })

    it('uploads each dropped PDF into the folder under the pointer and expands a collapsed folder once', async () => {
      const user = userEvent.setup()
      mockListPaperFolders.mockResolvedValue([
        folder('f1', { name: 'Reading', is_collapsed: true, version: 4 }),
      ])
      mockUpdatePaperFolder.mockResolvedValue(
        folder('f1', { name: 'Reading', is_collapsed: false, version: 4 }),
      )
      mockUploadPaperReaderDocument.mockImplementation(async ({ displayName }: { displayName: string }) =>
        uploadResponse({
          task_id: `task-${displayName}`,
          document_id: `task-${displayName}`,
          display_name: displayName,
          folder_id: 'f1',
          placement_version: 0,
        }),
      )
      renderPaperReader()
      await waitFor(() => expect(folderHead('f1')).not.toBeNull())
      const head = requireFolderHead('f1')
      const pdfs = [
        new File(['%PDF-1.4'], 'one.pdf', { type: 'application/pdf' }),
        new File(['%PDF-1.4'], 'two.pdf', { type: 'application/pdf' }),
      ]
      const dataTransfer = { types: ['Files'], files: pdfs }

      fireEvent.dragEnter(head, { dataTransfer })
      fireEvent.dragOver(head, { dataTransfer })
      fireEvent.drop(head, { dataTransfer })

      await waitFor(() => expect(mockUploadPaperReaderDocument).toHaveBeenCalledTimes(2))
      expect(
        mockUploadPaperReaderDocument.mock.calls.map(([options]) => [
          (options as { pdfFile: File }).pdfFile,
          (options as { target: unknown }).target,
        ]),
      ).toEqual([
        [pdfs[0], { folderId: 'f1', courseId: null }],
        [pdfs[1], { folderId: 'f1', courseId: null }],
      ])
      await waitFor(() =>
        expect(mockUpdatePaperFolder).toHaveBeenCalledWith('f1', { base_version: 4, is_collapsed: false }),
      )
      expect(mockUpdatePaperFolder).toHaveBeenCalledTimes(1)
      await showDesktopPanel(user, 'files')
      await waitFor(() =>
        expect(document.querySelectorAll('[data-folder="f1"] [data-row]')).toHaveLength(2),
      )
    })

    it('says an uploaded paper already in the library stays where it was', async () => {
      const user = userEvent.setup()
      mockListPaperFolders.mockResolvedValue([
        folder('f1', { name: 'Reading' }),
        folder('f2', { name: 'Other' }),
      ])
      mockListPaperReaderDocuments.mockResolvedValue([
        paperItem({ task_id: 'task-paper', file_name: 'paper.md', display_name: 'A Review on Large Language Models', folder_id: 'f1' }),
      ])
      mockUploadPaperReaderDocument.mockResolvedValueOnce(
        uploadResponse({ task_id: 'uploaded-paper', document_id: 'uploaded-paper', folder_id: 'f2', placement_version: 1 }),
      )
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await waitFor(() => expect(folderHead('f1')).not.toBeNull())

      await user.click(getButton(document.body, 'Upload PDF'))
      await user.upload(
        screen.getByLabelText('PDF file'),
        new File(['%PDF-1.4'], 'again.pdf', { type: 'application/pdf' }),
      )
      await user.click(getButton(document.body, 'Upload'))

      expect(
        await screen.findByText('This paper is already in your library and stays where it was.'),
      ).toBeInTheDocument()
      expect(mockListPaperFolders).toHaveBeenCalledTimes(2)
    })

    it('keeps the local folder list for the notice when refreshing folders fails', async () => {
      const user = userEvent.setup()
      mockListPaperFolders
        .mockResolvedValueOnce([folder('f1', { name: 'Reading' }), folder('f2', { name: 'Other' })])
        .mockRejectedValueOnce(new Error('Failed to refresh'))
      mockListPaperReaderDocuments.mockResolvedValue([
        paperItem({ task_id: 'task-paper', file_name: 'paper.md', display_name: 'A Review on Large Language Models', folder_id: 'f1' }),
      ])
      mockUploadPaperReaderDocument.mockResolvedValueOnce(
        uploadResponse({ task_id: 'uploaded-paper', document_id: 'uploaded-paper', folder_id: 'f2', placement_version: 1 }),
      )
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await waitFor(() => expect(folderHead('f1')).not.toBeNull())

      await user.click(getButton(document.body, 'Upload PDF'))
      await user.upload(
        screen.getByLabelText('PDF file'),
        new File(['%PDF-1.4'], 'again.pdf', { type: 'application/pdf' }),
      )
      await user.click(getButton(document.body, 'Upload'))

      expect(
        await screen.findByText('This paper is already in your library and stays where it was.'),
      ).toBeInTheDocument()
      expect(mockListPaperFolders).toHaveBeenCalledTimes(2)
      await showDesktopPanel(user, 'files')
      expect(folderHead('f1')).not.toBeNull()
    })

    it('says the selected folder is gone, adds the paper to the top level and refreshes folders', async () => {
      const user = userEvent.setup()
      mockListPaperFolders.mockResolvedValueOnce([folder('f1', { name: 'Reading' })]).mockResolvedValue([])
      mockListPaperReaderDocuments.mockResolvedValue([
        paperItem({ task_id: 'task-paper', file_name: 'paper.md', display_name: 'A Review on Large Language Models', folder_id: 'f1' }),
      ])
      let resolveUpload: ((value: Record<string, unknown>) => void) | undefined
      mockUploadPaperReaderDocument.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveUpload = resolve
        }),
      )
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await waitFor(() => expect(folderHead('f1')).not.toBeNull())

      await user.click(getButton(document.body, 'Upload PDF'))
      expect(await screen.findByLabelText('Save to folder')).toHaveValue('f1')
      await user.upload(
        screen.getByLabelText('PDF file'),
        new File(['%PDF-1.4'], 'late.pdf', { type: 'application/pdf' }),
      )
      await user.click(getButton(document.body, 'Upload'))
      await waitFor(() => expect(mockUploadPaperReaderDocument).toHaveBeenCalled())
      expect(folderHead('f1')).not.toBeNull()

      await act(async () => {
        resolveUpload?.(uploadResponse({ folder_id: null, placement_version: 0 }))
      })

      expect(
        await screen.findByText(
          'The selected folder is no longer available, so the paper was added to the top level.',
        ),
      ).toBeInTheDocument()
      await showDesktopPanel(user, 'files')
      expect(folderHead('f1')).toBeNull()
      await waitFor(() => expect(document.querySelector('[data-row]')).not.toBeNull())
      expect(mockListPaperFolders).toHaveBeenCalledTimes(2)
    })

    it('restores a paper folder by refreshing folders and papers', async () => {
      const user = userEvent.setup()
      mockListPaperFolders.mockResolvedValueOnce([]).mockResolvedValue([folder('f1', { name: 'Reading' })])
      mockListTrash.mockResolvedValueOnce([
        {
          kind: 'paper_folder',
          id: 'f1',
          name: 'Reading',
          deleted_at: '2026-12-05T10:00:00',
          expires_at: '2026-12-12T10:00:00',
          days_left: 4,
        },
      ])
      renderPaperReader()
      await findButton(document.body, 'More actions for A Review on Large Language Models')
      expect(folderHead('f1')).toBeNull()

      await user.click(getButton(document.body, 'Trash'))
      expect(await screen.findByRole('dialog', { name: 'Trash' })).toBeInTheDocument()
      await user.click(await screen.findByRole('button', { name: 'Restore: Reading' }))

      await waitFor(() => expect(mockRestoreTrashItem).toHaveBeenCalledWith('paper_folder', 'f1'))
      await waitFor(() => expect(folderHead('f1')).not.toBeNull())
      expect(mockListPaperReaderDocuments).toHaveBeenLastCalledWith({ force: true })
    })

    it('opens, expands and highlights a paper folder from ?folder= once both lists load', async () => {
      window.history.replaceState({}, '', '/?folder=f1')
      writePaperLayout({
        version: 1,
        slots: {
          left: {
            panels: ['files', 'pdf'],
            view: { kind: 'one', panel: 'files' },
            collapsed: true,
            size: null,
          },
          right: {
            panels: ['chat', 'notes', 'figures'],
            view: { kind: 'one', panel: 'chat' },
            collapsed: false,
            size: null,
          },
          top: { panels: [], view: { kind: 'none' }, collapsed: true, size: null },
        },
      })
      mockListPaperFolders.mockResolvedValue([
        folder('f1', { name: 'Reading', is_collapsed: true, version: 3 }),
      ])
      mockUpdatePaperFolder.mockResolvedValue(
        folder('f1', { name: 'Reading', is_collapsed: false, version: 3 }),
      )
      mockListPaperReaderDocuments.mockResolvedValue([
        paperItem({ task_id: 'task-paper', file_name: 'paper.md', display_name: 'A Review on Large Language Models', folder_id: 'f1' }),
      ])
      mockNavigate.mockClear()

      renderPaperReader()

      await waitFor(() =>
        expect(mockUpdatePaperFolder).toHaveBeenCalledWith('f1', { base_version: 3, is_collapsed: false }),
      )
      await waitFor(() => expect(folderHead('f1')).not.toBeNull())
      expect(requireFolderHead('f1').className).toContain('ring-ring')
      expect(visibleDesktopPanels()).toContain('files')
      fireEvent.pointerDown(document.body)
      await waitFor(() => expect(requireFolderHead('f1').className).not.toContain('ring-ring'))
      expect(mockNavigate).toHaveBeenCalledWith({ search: '' }, { replace: true })
    })

    it('reports a missing folder from ?folder= and removes the parameter', async () => {
      window.history.replaceState({}, '', '/?folder=gone')
      mockListPaperFolders.mockResolvedValue([folder('f1', { name: 'Reading' })])
      mockNavigate.mockClear()

      renderPaperReader()

      expect(await screen.findByText('The target folder no longer exists.')).toBeInTheDocument()
      expect(mockNavigate).toHaveBeenCalledWith({ search: '' }, { replace: true })
    })

    it('ignores a background list refresh that started before a move landed', async () => {
      const user = userEvent.setup()
      mockListPaperReaderDocuments.mockResolvedValue([paperItem()])
      mockListPaperFolders.mockResolvedValue([folder('f1', { name: 'Reading' })])
      mockMovePapers.mockResolvedValue([
        { task_id: 'new-paper', ok: true, folder_id: 'f1', course_id: null, placement_version: 1 },
      ])
      renderPaperReader()
      await findButton(document.body, 'More actions for Alpha Vision')
      const firstOptions = mockListPaperReaderDocuments.mock.calls[0]?.[0] as
        | { onBackgroundRefresh?: (items: Record<string, unknown>[]) => void }
        | undefined
      const staleRefresh = firstOptions?.onBackgroundRefresh
      if (!staleRefresh) throw new Error('Missing background refresh callback')

      await choosePaperAction(user, 'Alpha Vision', 'Move to folder')
      await user.click(screen.getByRole('menuitemradio', { name: 'Reading' }))
      await waitFor(() =>
        expect(document.querySelector('[data-folder="f1"] [data-row]')).not.toBeNull(),
      )

      act(() => staleRefresh([paperItem({ folder_id: null, placement_version: 0 })]))
      expect(document.querySelector('[data-folder="f1"] [data-row]')).not.toBeNull()
    })
  })

  describe('server-side Lens workspace', () => {
    const emptyWorkspace = { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } }

    function seedWorkspace(
      taskId: string,
      workspace: Record<string, unknown>,
      version = 1,
      paperCreatedAt = '',
    ): void {
      lensServer.set(taskId, { version, workspace: { ...emptyWorkspace, ...workspace }, paperCreatedAt })
    }

    async function openNotesTab(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
      await screen.findByTestId('markdown-renderer')
      await showDesktopPanel(user, 'notes')
      return screen.getByTestId('paper-reader-notes-panel')
    }

    let registry: ReturnType<typeof stubHighlightRegistry> | null = null

    afterEach(() => {
      registry?.restore()
      registry = null
    })

    async function settle(): Promise<void> {
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
    }

    function useTwoPapers(): void {
      mockListPaperReaderDocuments.mockResolvedValue([
        { task_id: 'task-paper', file_name: 'paper.md', display_name: 'First Paper', mtime: 2, created_at: '' },
        { task_id: 'task-b', file_name: 'paper.md', display_name: 'Second Paper', mtime: 1, created_at: '' },
      ])
    }

    async function switchPaper(
      user: ReturnType<typeof userEvent.setup>,
      title: string,
      taskId: string,
    ): Promise<void> {
      await showDesktopPanel(user, 'files')
      await user.click(getButton(document.body, title))
      await waitFor(() => {
        expect(screen.getByTestId('chat-interface')).toHaveAttribute(
          'data-resource-scope',
          expect.stringContaining(`"task_id":"${taskId}"`),
        )
      })
    }

    async function highlightParagraph(user: ReturnType<typeof userEvent.setup>): Promise<void> {
      await screen.findByTestId('markdown-renderer')
      const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
      await user.click(getButton(tools, 'Highlight'))
      const paragraph = await screen.findByText('Linked paper paragraph', { selector: 'p' })
      window.getSelection()?.removeAllRanges()
      fireEvent.click(paragraph)
    }

    function annotationAt(text: string, noteText = ''): Record<string, unknown> {
      return {
        id: 'saved-1',
        anchor: anchorIn('p1-b1', text),
        blockIds: ['p1-b1'],
        selectedText: text,
        selectedHtml: `<p>${text}</p>`,
        noteText,
        color: 'yellow',
        createdAt: 1,
      }
    }

    describe('highlight undo', () => {
      const text = 'Linked paper paragraph'
      const yellow = annotationAt(text, 'Original note')
      const blue = { ...yellow, color: 'blue' }
      const words = [
        { ...yellow, anchor: anchorIn('p1-b1', text, { to: 6 }), selectedText: 'Linked' },
        {
          ...blue,
          id: 'saved-2',
          anchor: anchorIn('p1-b1', text, { from: 7 }),
          selectedText: 'paper paragraph',
          noteText: 'Second note',
        },
      ]

      function replyWith(annotations: unknown[], undone = true) {
        mockUndoPaperReaderLensHighlights.mockImplementationOnce(async (taskId: string) => {
          const stored = lensServer.get(taskId)
          if (!stored) throw new Error('Expected a saved workspace before undo')
          const workspace = { ...stored.workspace, annotations }
          const version = stored.version + 1
          lensServer.set(taskId, { ...stored, version, workspace })
          return { version, workspace, paper_created_at: stored.paperCreatedAt ?? '', undone }
        })
      }

      it.each([
        { action: 'add', annotations: [], title: 'Highlight added' },
        { action: 'erase multiple', annotations: words, title: 'Highlight removed' },
        { action: 'delete from Notes', annotations: [yellow], title: 'Highlight removed' },
      ])('restores the original annotations in one step after $action', async ({ action, annotations, title }) => {
        const user = userEvent.setup()
        seedWorkspace('task-paper', { annotations })
        const session = paperReaderLensStore.open('task-paper', 'task-paper-paper.md', '')
        renderPaperReader()

        if (action === 'delete from Notes') {
          const panel = await openNotesTab(user)
          await user.click(
            await within(panel).findByRole('button', {
              name: `Delete annotation and highlight ${text}`,
            }),
          )
          expect(within(panel).queryByText('Original note')).not.toBeInTheDocument()
        } else if (action === 'erase multiple') {
          const paragraph = await screen.findByText(text)
          const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
          await user.click(getButton(tools, 'Highlight'))
          await user.click(screen.getByRole('button', { name: 'Eraser' }))
          window.getSelection()?.removeAllRanges()
          fireEvent.click(paragraph)
        } else {
          await highlightParagraph(user)
        }

        const heading = await screen.findByRole('heading', { name: title })
        expect(heading.parentElement).toHaveTextContent(text)
        const changed = session.getSnapshot().workspace.annotations
        expect(changed.filter((item) => item.color).map((item) => item.color)).toEqual(
          title === 'Highlight added' ? ['yellow'] : [],
        )
        expect(mockSavePaperReaderLensWorkspace).toHaveBeenCalledTimes(1)
        const groupId = mockSavePaperReaderLensWorkspace.mock.calls[0][4]
        expect(groupId).toEqual(expect.any(String))
        replyWith(annotations)
        await user.click(screen.getByRole('button', { name: 'Undo' }))
        expect(mockUndoPaperReaderLensHighlights.mock.calls).toEqual([['task-paper', groupId, '']])
        await waitFor(() => expect(session.getSnapshot().workspace.annotations).toEqual(annotations))
        if (action === 'delete from Notes') {
          expect(screen.getByText('Original note')).toBeInTheDocument()
        }
      })

      it('leaves Ctrl+Z to the annotation editor and keeps later block notes on undo', async () => {
        const user = userEvent.setup()
        seedWorkspace('task-paper', { notes: { 'p1-b1': 'Before' } })
        renderPaperReader()
        await highlightParagraph(user)
        await screen.findByText('Highlight added')
        const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
        await user.click(getButton(tools, 'Annotate'))
        fireEvent.click(within(screen.getByTestId('markdown-renderer')).getByText(text))
        const input = await screen.findByLabelText('Selection note')
        await user.type(input, 'Draft')
        expect(fireEvent.keyDown(input, { key: 'z', ctrlKey: true })).toBe(true)
        await settle()
        expect(mockUndoPaperReaderLensHighlights).not.toHaveBeenCalled()
        await user.click(screen.getByRole('button', { name: 'Close selection note' }))
        const panel = await openNotesTab(user)
        expect(within(panel).getByTestId('paper-reader-selection-annotation')).toBeInTheDocument()
        const editorLabel = 'Edit note for Linked paper paragraph'
        const editor = within(panel).getByLabelText(editorLabel)
        fireEvent.change(editor, { target: { value: 'Later note' } })
        fireEvent.blur(editor)
        await waitFor(() => expect(savedLensWorkspace().notes['p1-b1']).toBe('Later note'))
        replyWith([])
        expect(fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true })).toBe(false)
        await waitFor(() => expect(within(panel).queryByTestId('paper-reader-selection-annotation')).toBeNull())
        expect(within(panel).getByLabelText(editorLabel)).toHaveValue('Later note')
        expect(mockUndoPaperReaderLensHighlights.mock.calls).toEqual([
          ['task-paper', mockSavePaperReaderLensWorkspace.mock.calls[0][4], ''],
        ])
      })

      it('shows the newer annotation and explains an undo conflict', async () => {
        const user = userEvent.setup()
        renderPaperReader()
        await highlightParagraph(user)
        replyWith([{ ...blue, noteText: 'Edited elsewhere' }], false)
        await user.click(await screen.findByRole('button', { name: 'Undo' }))
        expect(await screen.findByText('Newer highlight changes kept')).toBeInTheDocument()
        const panel = await openNotesTab(user)
        const card = within(panel).getByTestId('paper-reader-selection-annotation')
        expect(card).toHaveClass('highlight-blue')
        expect(card).toHaveTextContent('Edited elsewhere')
      })

      it('retries a failed Cmd+Z with the same group', async () => {
        const user = userEvent.setup()
        registry = stubHighlightRegistry()
        renderPaperReader()
        await highlightParagraph(user)
        mockUndoPaperReaderLensHighlights.mockRejectedValueOnce(new Error('Network error'))
        replyWith([])
        expect(fireEvent.keyDown(document.body, { key: 'z', metaKey: true })).toBe(false)
        expect(await screen.findByText(/Failed to undo the highlight change/)).toBeInTheDocument()
        expect(registry.painted('yellow')).toEqual([text])
        await user.click(screen.getByRole('button', { name: 'Retry' }))
        await waitFor(() => expect(registry?.painted('yellow')).toBeUndefined())
        const args = ['task-paper', mockSavePaperReaderLensWorkspace.mock.calls[0][4], '']
        expect(mockUndoPaperReaderLensHighlights.mock.calls).toEqual([args, args])
      })

      it('clears the notification and shortcut when switching papers', async () => {
        useTwoPapers()
        const user = userEvent.setup()
        renderPaperReader()
        await highlightParagraph(user)
        await screen.findByText('Highlight added')
        await switchPaper(user, 'Second Paper', 'task-b')
        expect(screen.queryByText('Highlight added')).not.toBeInTheDocument()
        expect(fireEvent.keyDown(document.body, { key: 'z', metaKey: true })).toBe(true)
        await settle()
        expect(mockUndoPaperReaderLensHighlights).not.toHaveBeenCalled()
      })
    })

    describe('annotation deletion from the selection popover', () => {
      const text = 'Linked paper paragraph'

      it('deletes an existing selection annotation and restores it with undo', async () => {
        const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
        try {
          registry = stubHighlightRegistry()
          const stored = annotationAt(text, 'Existing note')
          seedWorkspace('task-paper', { annotations: [stored] })
          const user = userEvent.setup()
          renderPaperReader()
          await waitFor(() => expect(registry?.painted('yellow')).toEqual([text]))
          const paragraph = await screen.findByText(text, { selector: 'p' })
          selectElementText(paragraph)
          fireEvent.mouseUp(paragraph)
          const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
          await user.click(getButton(toolbar, 'Annotate'))
          const popover = await screen.findByTestId('paper-reader-selection-note-popover')
          const note = within(popover).getByLabelText('Selection note')
          expect(note).toHaveValue('Existing note')

          await user.clear(note)
          await user.click(within(popover).getByRole('button', { name: 'Delete annotation and highlight' }))

          await waitFor(() => expect(savedLensWorkspace().annotations).toEqual([]))
          expect(screen.queryByTestId('paper-reader-selection-note-popover')).not.toBeInTheDocument()
          await waitFor(() => expect(registry?.painted('yellow')).toBeUndefined())
          const groupId = mockSavePaperReaderLensWorkspace.mock.calls[0][4]
          expect(groupId).toEqual(expect.any(String))

          mockUndoPaperReaderLensHighlights.mockImplementationOnce(async (taskId: string) => {
            const current = lensServer.get(taskId)
            if (!current) throw new Error('Expected a saved workspace before undo')
            const version = current.version + 1
            const workspace = { ...current.workspace, annotations: [stored] }
            lensServer.set(taskId, { ...current, version, workspace })
            return { version, workspace, paper_created_at: current.paperCreatedAt ?? '', undone: true }
          })
          await user.click(await screen.findByRole('button', { name: 'Undo' }))

          expect(mockUndoPaperReaderLensHighlights.mock.calls).toEqual([['task-paper', groupId, '']])
          await waitFor(() => expect(savedLensWorkspace().annotations).toEqual([stored]))
          await waitFor(() => expect(registry?.painted('yellow')).toEqual([text]))
        } finally {
          restoreRangeRect()
        }
      })

      it('offers no delete action in the popover of a selection without an annotation', async () => {
        const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
        try {
          const user = userEvent.setup()
          renderPaperReader()
          const paragraph = await screen.findByText(text)
          selectElementText(paragraph)
          fireEvent.mouseUp(paragraph)
          const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
          await user.click(getButton(toolbar, 'Annotate'))

          const popover = await screen.findByTestId('paper-reader-selection-note-popover')
          expect(within(popover).queryByRole('button', { name: /Delete annotation/ })).not.toBeInTheDocument()
        } finally {
          restoreRangeRect()
        }
      })
    })

    describe('block note deletion undo', () => {
      it('restores a deleted block note from the Notes panel with undo', async () => {
        const user = userEvent.setup()
        seedWorkspace('task-paper', { notes: { 'p1-b1': 'Stored block note' } })
        renderPaperReader()
        const panel = await openNotesTab(user)
        expect(await within(panel).findByLabelText('Edit note for Linked paper paragraph')).toHaveValue(
          'Stored block note',
        )

        await user.click(within(panel).getByRole('button', { name: 'Delete note for Linked paper paragraph' }))

        await waitFor(() => expect(savedLensWorkspace().notes).toEqual({}))
        expect(await screen.findByText('Note deleted')).toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: 'Undo' }))
        await waitFor(() => expect(savedLensWorkspace().notes).toEqual({ 'p1-b1': 'Stored block note' }))
        expect(await within(panel).findByLabelText('Edit note for Linked paper paragraph')).toHaveValue(
          'Stored block note',
        )
        expect(mockUndoPaperReaderLensHighlights).not.toHaveBeenCalled()
      })

      it('restores an inline block note cleared with Ctrl+Z', async () => {
        const user = userEvent.setup()
        seedWorkspace('task-paper', { notes: { 'p1-b1': 'Stored block note' } })
        renderPaperReader()
        const inline = await screen.findByLabelText('Edit inline note p1-b1')

        fireEvent.change(inline, { target: { value: '' } })
        fireEvent.blur(inline)

        await waitFor(() => expect(savedLensWorkspace().notes).toEqual({}))
        expect(await screen.findByText('Note deleted')).toBeInTheDocument()
        expect(fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true })).toBe(false)
        await waitFor(() => expect(savedLensWorkspace().notes).toEqual({ 'p1-b1': 'Stored block note' }))
        expect(mockUndoPaperReaderLensHighlights).not.toHaveBeenCalled()
      })

      it('keeps a newer block note when an earlier deletion is undone', async () => {
        const user = userEvent.setup()
        seedWorkspace('task-paper', { notes: { 'p1-b1': 'Stored block note' } }, 1)
        renderPaperReader()
        const panel = await openNotesTab(user)
        const editor = await within(panel).findByLabelText('Edit note for Linked paper paragraph')

        fireEvent.change(editor, { target: { value: '' } })
        fireEvent.blur(editor)

        await waitFor(() => expect(savedLensWorkspace().notes).toEqual({}))
        expect(await screen.findByText('Note deleted')).toBeInTheDocument()

        seedWorkspace('task-paper', { notes: { 'p1-b1': 'New block note' } }, 5)
        const paragraph = await screen.findByText('Linked paper paragraph', { selector: 'p' })
        const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
        await user.click(getButton(tools, 'Annotate'))
        fireEvent.click(paragraph)
        const popover = await screen.findByTestId('paper-reader-selection-note-popover')
        await user.type(within(popover).getByRole('textbox', { name: 'Selection note' }), 'from another tab')
        await user.click(within(popover).getByRole('button', { name: 'Save' }))
        await waitFor(() => expect(savedLensWorkspace().notes).toEqual({ 'p1-b1': 'New block note' }))

        await user.click(screen.getByRole('button', { name: 'Undo' }))

        expect(await screen.findByText('Newer highlight changes kept')).toBeInTheDocument()
        await waitFor(() => expect(savedLensWorkspace().notes).toEqual({ 'p1-b1': 'New block note' }))
        expect(mockUndoPaperReaderLensHighlights).not.toHaveBeenCalled()
      })
    })

    it('removes every board item of a block from its pin badge', async () => {
      const user = userEvent.setup()
      seedWorkspace('task-paper', {
        board: [
          { id: 'board-1', blockId: 'p1-b1', type: 'text', title: 'Pinned', createdAt: 1 },
          { id: 'board-2', blockId: 'p1-b1', type: 'text', title: 'Pinned again', createdAt: 2 },
          { id: 'board-3', blockId: 'p1-b2', type: 'text', title: 'Other block', createdAt: 3 },
        ],
      })
      renderPaperReader()

      const badge = await screen.findByTestId('mock-board-p1-b1')
      await user.click(within(badge).getByRole('button', { name: 'Unpin from paper' }))

      await waitFor(() =>
        expect(savedLensWorkspace().board).toEqual([expect.objectContaining({ id: 'board-3', blockId: 'p1-b2' })]),
      )
    })

    it('shows the workspace stored on the server and saves edits back with the loaded version', async () => {
      const user = userEvent.setup()
      seedWorkspace('task-paper', { notes: { 'p1-b1': 'Stored on the server' } }, 4)
      renderPaperReader()

      const notesPanel = await openNotesTab(user)
      const editor = await within(notesPanel).findByLabelText('Edit note for Linked paper paragraph')
      expect(editor).toHaveValue('Stored on the server')
      await user.clear(editor)
      await user.type(editor, 'Edited here')
      fireEvent.blur(editor)

      await waitFor(() => expect(savedLensWorkspace().notes['p1-b1']).toBe('Edited here'))
      expect(mockSavePaperReaderLensWorkspace).toHaveBeenLastCalledWith(
        'task-paper',
        expect.any(Number),
        '',
        expect.objectContaining({ notes: { 'p1-b1': 'Edited here' } }),
      )
      expect(lensServer.get('task-paper')?.version).toBeGreaterThan(4)
      expect(screen.queryByTestId('paper-reader-lens-status')).not.toBeInTheDocument()
    })

    it('uploads a workspace the browser kept for another paper and clears its key', async () => {
      mockListPaperReaderDocuments.mockResolvedValue([
        { task_id: 'task-paper', file_name: 'paper.md', display_name: 'First Paper', mtime: 2, created_at: '' },
        { task_id: 'task-b', file_name: 'paper.md', display_name: 'Second Paper', mtime: 1, created_at: '' },
      ])
      const legacyKey = getLegacyPaperReaderLensWorkspaceStorageKey('task-b-paper.md')
      window.localStorage.setItem(legacyKey, JSON.stringify({ notes: { 'p1-b1': 'Kept in this browser' } }))

      renderPaperReader()

      await waitFor(() => expect(savedLensWorkspace('task-b').notes).toEqual({ 'p1-b1': 'Kept in this browser' }))
      expect(window.localStorage.getItem(legacyKey)).toBeNull()
    })

    it('merges an edit made when another tab saved first and shows both texts without a status message', async () => {
      const user = userEvent.setup()
      seedWorkspace('task-paper', { notes: { 'p1-b1': 'First' } }, 1)
      renderPaperReader()
      const notesPanel = await openNotesTab(user)
      const editor = await within(notesPanel).findByLabelText('Edit note for Linked paper paragraph')
      await waitFor(() => expect(editor).toHaveValue('First'))
      seedWorkspace('task-paper', { notes: { 'p1-b1': 'From another tab' } }, 7)

      await user.clear(editor)
      await user.type(editor, 'Mine')
      fireEvent.blur(editor)

      await waitFor(() => expect(savedLensWorkspace().notes['p1-b1']).toBe('From another tab\n\nMine'))
      expect(editor).toHaveValue('From another tab\n\nMine')
      expect(screen.queryByTestId('paper-reader-lens-status')).not.toBeInTheDocument()
    })

    it('offers a retry when saving fails and clears the message once the save goes through', async () => {
      const user = userEvent.setup()
      seedWorkspace('task-paper', { notes: { 'p1-b1': 'First' } }, 1)
      renderPaperReader()
      const notesPanel = await openNotesTab(user)
      const editor = await within(notesPanel).findByLabelText('Edit note for Linked paper paragraph')
      mockSavePaperReaderLensWorkspace.mockRejectedValueOnce(Object.assign(new Error('boom'), { statusCode: 503 }))

      await user.clear(editor)
      await user.type(editor, 'Unsaved')
      fireEvent.blur(editor)

      const status = await screen.findByTestId('paper-reader-lens-status')
      expect(status).toHaveTextContent('could not be saved')
      await user.click(getButton(status, 'Retry'))

      await waitFor(() => expect(savedLensWorkspace().notes['p1-b1']).toBe('Unsaved'))
      expect(screen.queryByTestId('paper-reader-lens-status')).not.toBeInTheDocument()
    })

    it('keeps unsaved Lens notes on screen when opening a saved chat note cannot save them', async () => {
      const user = userEvent.setup()
      mockNavigate.mockClear()
      seedWorkspace('task-paper', { notes: { 'p1-b1': 'First' } }, 1)
      mockSavePaperReaderLensWorkspace
        .mockRejectedValueOnce(Object.assign(new Error('boom'), { statusCode: 503 }))
        .mockRejectedValueOnce(Object.assign(new Error('still down'), { statusCode: 503 }))
      renderPaperReader()
      const notesPanel = await openNotesTab(user)
      const editor = await within(notesPanel).findByLabelText('Edit note for Linked paper paragraph')

      await user.clear(editor)
      await user.type(editor, 'Unsaved')
      fireEvent.blur(editor)
      const status = await screen.findByTestId('paper-reader-lens-status')
      expect(status).toHaveTextContent('could not be saved')

      await user.click(getButton(document.body, 'Open saved note'))
      await waitFor(() => expect(mockSavePaperReaderLensWorkspace).toHaveBeenCalledTimes(2))
      expect(mockNavigate).not.toHaveBeenCalled()
      const failedStatus = screen.getByTestId('paper-reader-lens-status')
      expect(failedStatus).toHaveTextContent('could not be saved')

      await user.click(getButton(failedStatus, 'Retry'))
      await waitFor(() => expect(savedLensWorkspace().notes['p1-b1']).toBe('Unsaved'))
      await waitFor(() => expect(screen.queryByTestId('paper-reader-lens-status')).not.toBeInTheDocument())
      await user.click(getButton(document.body, 'Open saved note'))
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/html-notes?note=chat-task'))
    })

    it('keeps unsaved selection annotations when Customize toolbar cannot save them', async () => {
      const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
      const user = userEvent.setup()
      mockNavigate.mockClear()
      seedWorkspace('task-paper', {}, 1)
      mockSavePaperReaderLensWorkspace
        .mockRejectedValueOnce(Object.assign(new Error('boom'), { statusCode: 503 }))
        .mockRejectedValueOnce(Object.assign(new Error('still down'), { statusCode: 503 }))
      renderPaperReader({ withExit: true })

      const paragraph = await screen.findByText('Linked paper paragraph')
      selectElementText(paragraph)
      fireEvent.mouseUp(paragraph)
      const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
      await user.click(within(toolbar).getByRole('button', { name: 'Annotate' }))
      const popover = screen.getByTestId('paper-reader-selection-note-popover')
      await user.type(within(popover).getByLabelText('Selection note'), 'My note to keep')
      await user.click(within(popover).getByRole('button', { name: 'Save' }))
      const status = await screen.findByTestId('paper-reader-lens-status')
      expect(status).toHaveTextContent('could not be saved')
      expect(mockSavePaperReaderLensWorkspace).toHaveBeenCalledTimes(1)

      selectElementText(paragraph)
      fireEvent.mouseUp(paragraph)
      const retryToolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
      await user.click(within(retryToolbar).getByRole('button', { name: 'More toolbar actions' }))
      await user.click(screen.getByRole('menuitem', { name: 'Customize toolbar…' }))
      await waitFor(() => expect(mockSavePaperReaderLensWorkspace).toHaveBeenCalledTimes(2))
      expect(mockNavigate).not.toHaveBeenCalled()
      expect(screen.getByTestId('paper-reader-lens-status')).toHaveTextContent('could not be saved')

      const failedStatus = screen.getByTestId('paper-reader-lens-status')
      await user.click(within(failedStatus).getByRole('button', { name: 'Retry' }))
      await waitFor(() =>
        expect(savedLensWorkspace().annotations).toEqual([
          expect.objectContaining({ noteText: 'My note to keep' }),
        ]),
      )
      await waitFor(() => expect(screen.queryByTestId('paper-reader-lens-status')).not.toBeInTheDocument())

      selectElementText(paragraph)
      fireEvent.mouseUp(paragraph)
      const leaveToolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
      await user.click(within(leaveToolbar).getByRole('button', { name: 'More toolbar actions' }))
      await user.click(screen.getByRole('menuitem', { name: 'Customize toolbar…' }))
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/setting?section=reading#toolbars'))
      restoreRangeRect()
    })

    it('keeps the selection note popover and its text when the annotation is too long', async () => {
      const longText = 'a'.repeat(20_001)
      mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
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
                text: longText,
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
      const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
      const user = userEvent.setup()
      try {
        renderPaperReader()
        const paragraph = await screen.findByText(longText, { selector: 'p' })
        selectElementText(paragraph)
        fireEvent.mouseUp(paragraph)
        const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
        await user.click(within(toolbar).getByRole('button', { name: 'Annotate' }))
        const popover = screen.getByTestId('paper-reader-selection-note-popover')
        const note = within(popover).getByLabelText('Selection note')
        fireEvent.change(note, { target: { value: 'Keep this long note' } })
        await user.click(within(popover).getByRole('button', { name: 'Save' }))

        expect(
          await screen.findByText('This selection is too long to save. Select a shorter passage.'),
        ).toBeInTheDocument()
        expect(screen.getByTestId('paper-reader-selection-note-popover')).toBeInTheDocument()
        expect(within(popover).getByLabelText('Selection note')).toHaveValue('Keep this long note')
        expect(savedLensWorkspace().annotations ?? []).toEqual([])
        expect(mockSavePaperReaderLensWorkspace).not.toHaveBeenCalled()
      } finally {
        restoreRangeRect()
      }
    })

    it('offers a retry when the workspace cannot be loaded', async () => {
      const user = userEvent.setup()
      mockGetPaperReaderLensWorkspace.mockRejectedValueOnce(new Error('offline'))
      renderPaperReader()

      const status = await screen.findByTestId('paper-reader-lens-status')
      expect(status).toHaveTextContent('could not be loaded')
      seedWorkspace('task-paper', { notes: { 'p1-b1': 'Back online' } })
      await user.click(getButton(status, 'Retry'))

      const notesPanel = await openNotesTab(user)
      expect(await within(notesPanel).findByLabelText('Edit note for Linked paper paragraph')).toHaveValue(
        'Back online',
      )
      expect(screen.queryByTestId('paper-reader-lens-status')).not.toBeInTheDocument()
    })

    it('keeps unsaved annotation text across papers and saves it once the connection returns', async () => {
      const highlightRegistry = stubHighlightRegistry()
      registry = highlightRegistry
      const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
      try {
        useTwoPapers()
        seedWorkspace('task-paper', { annotations: [annotationAt('Linked paper paragraph', 'Before edit')] }, 1)
        const save = mockSavePaperReaderLensWorkspace.getMockImplementation()
        if (!save) throw new Error('save implementation missing')
        mockSavePaperReaderLensWorkspace.mockRejectedValue(Object.assign(new Error('offline'), { statusCode: 503 }))
        const user = userEvent.setup()
        renderPaperReader()

        await waitFor(() => expect(highlightRegistry.painted('yellow')).toEqual(['Linked paper paragraph']))
        const paragraph = await screen.findByText('Linked paper paragraph', { selector: 'p' })
        selectElementText(paragraph)
        fireEvent.mouseUp(paragraph)
        await user.click(
          getButton(await screen.findByRole('toolbar', { name: 'Selection toolbar' }), 'Annotate'),
        )
        const popover = screen.getByTestId('paper-reader-selection-note-popover')
        const note = within(popover).getByLabelText('Selection note')
        expect(note).toHaveValue('Before edit')
        await user.clear(note)
        await user.type(note, 'After edit')
        await user.click(getButton(popover, 'Save'))
        const status = await screen.findByTestId('paper-reader-lens-status')
        expect(status).toHaveTextContent('could not be saved')
        expect(savedLensWorkspace().annotations[0].noteText).toBe('Before edit')

        await switchPaper(user, 'Second Paper', 'task-b')
        await waitFor(() =>
          expect(screen.getByTestId('paper-reader-lens-status')).toHaveTextContent(
            'Notes and highlights not saved yet in: First Paper',
          ),
        )
        await switchPaper(user, 'First Paper', 'task-paper')
        await waitFor(() =>
          expect(screen.getByTestId('paper-reader-lens-status')).toHaveTextContent('could not be saved'),
        )
        const notesPanel = await openNotesTab(user)
        const card = await within(notesPanel).findByTestId('paper-reader-selection-annotation')
        expect(within(card).getByText('After edit')).toBeInTheDocument()
        expect(within(card).queryByText('Before edit')).not.toBeInTheDocument()

        await settle()
        mockSavePaperReaderLensWorkspace.mockImplementation(save)
        await act(async () => {
          window.dispatchEvent(new Event('online'))
        })
        await waitFor(() => expect(screen.queryByTestId('paper-reader-lens-status')).not.toBeInTheDocument())
        await waitFor(() => {
          expect(savedLensWorkspace().annotations).toEqual([
            expect.objectContaining({ selectedText: 'Linked paper paragraph', noteText: 'After edit' }),
          ])
        })
      } finally {
        restoreRangeRect()
      }
    })

    it('saves the first paper after the connection returns while reading the second paper', async () => {
      useTwoPapers()
      const save = mockSavePaperReaderLensWorkspace.getMockImplementation()
      if (!save) throw new Error('save implementation missing')
      mockSavePaperReaderLensWorkspace.mockRejectedValue(Object.assign(new Error('offline'), { statusCode: 503 }))
      const user = userEvent.setup()
      renderPaperReader()

      await highlightParagraph(user)
      const status = await screen.findByTestId('paper-reader-lens-status')
      expect(status).toHaveTextContent('could not be saved')
      expect(savedLensWorkspace().annotations ?? []).toEqual([])

      await switchPaper(user, 'Second Paper', 'task-b')
      await waitFor(() =>
        expect(screen.getByTestId('paper-reader-lens-status')).toHaveTextContent(
          'Notes and highlights not saved yet in: First Paper',
        ),
      )

      await settle()
      mockSavePaperReaderLensWorkspace.mockImplementation(save)
      await act(async () => {
        window.dispatchEvent(new Event('online'))
      })
      await waitFor(() => {
        expect(savedLensWorkspace('task-paper').annotations).toEqual([
          expect.objectContaining({ selectedText: 'Linked paper paragraph' }),
        ])
      })
      await waitFor(() => expect(screen.queryByTestId('paper-reader-lens-status')).not.toBeInTheDocument())
      expect(screen.getByTestId('chat-interface')).toHaveAttribute(
        'data-resource-scope',
        expect.stringContaining('"task_id":"task-b"'),
      )
    })

    it('shows a highlight drawn while the workspace is loading and merges it with the stored one', async () => {
      const highlightRegistry = stubHighlightRegistry()
      registry = highlightRegistry
      const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
      try {
        const stored = annotationAt('Linked', 'Existing note')
        seedWorkspace('task-paper', { annotations: [stored] }, 1)
        let resolveWorkspace: (value: {
          task_id: string
          version: number
          workspace: Record<string, unknown>
          paper_created_at: string
        }) => void = () => undefined
        mockGetPaperReaderLensWorkspace.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveWorkspace = resolve
            }),
        )
        const user = userEvent.setup()
        renderPaperReader()
        await waitFor(() => expect(mockGetPaperReaderLensWorkspace).toHaveBeenCalledWith('task-paper'))

        const tools = await screen.findByRole('toolbar', { name: 'Paper tools' })
        await user.click(getButton(tools, 'Highlight'))
        const paragraph = await screen.findByText('Linked paper paragraph', { selector: 'p' })
        selectElementText(paragraph)
        fireEvent.mouseUp(paragraph)
        await waitFor(() => expect(highlightRegistry.painted('yellow')).toEqual(['Linked paper paragraph']))
        expect(savedLensWorkspace().annotations).toHaveLength(1)
        expect(mockSavePaperReaderLensWorkspace).not.toHaveBeenCalled()

        await act(async () => {
          resolveWorkspace({
            task_id: 'task-paper',
            version: 1,
            workspace: { ...emptyWorkspace, annotations: [stored] },
            paper_created_at: '',
          })
          await Promise.resolve()
        })
        await waitFor(() => {
          expect(
            savedLensWorkspace().annotations.map((annotation: { selectedText: string }) => annotation.selectedText),
          ).toEqual(['Linked', 'Linked paper paragraph'])
        })
        const notesPanel = await openNotesTab(user)
        expect(within(notesPanel).getAllByTestId('paper-reader-selection-annotation')).toHaveLength(2)
        expect(screen.queryByTestId('paper-reader-lens-status')).not.toBeInTheDocument()
      } finally {
        restoreRangeRect()
      }
    })

    it('blocks beforeunload while an edit is unsaved and allows it once saved', async () => {
      mockSavePaperReaderLensWorkspace.mockRejectedValueOnce(Object.assign(new Error('offline'), { statusCode: 503 }))
      const user = userEvent.setup()
      renderPaperReader()

      await highlightParagraph(user)
      const status = await screen.findByTestId('paper-reader-lens-status')
      expect(status).toHaveTextContent('could not be saved')
      expect(savedLensWorkspace().annotations ?? []).toEqual([])
      await settle()

      const dirtyUnload = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(dirtyUnload)
      expect(dirtyUnload.defaultPrevented).toBe(true)

      await waitFor(() => {
        expect(savedLensWorkspace().annotations).toEqual([
          expect.objectContaining({ selectedText: 'Linked paper paragraph' }),
        ])
      })
      await waitFor(() => expect(screen.queryByTestId('paper-reader-lens-status')).not.toBeInTheDocument())

      const cleanUnload = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(cleanUnload)
      expect(cleanUnload.defaultPrevented).toBe(false)
    })

    it('keeps a paper unsaved and undeleted when its edits cannot be saved, then deletes it once they save', async () => {
      const save = mockSavePaperReaderLensWorkspace.getMockImplementation()
      if (!save) throw new Error('save implementation missing')
      mockSavePaperReaderLensWorkspace.mockRejectedValue(Object.assign(new Error('offline'), { statusCode: 503 }))
      const user = userEvent.setup()
      renderPaperReader()

      await highlightParagraph(user)
      expect(await screen.findByTestId('paper-reader-lens-status')).toHaveTextContent('could not be saved')

      await choosePaperAction(user, 'A Review on Large Language Models', 'Delete')
      expect(screen.getByText('Delete Paper')).toBeInTheDocument()
      await user.click(getButton(document.body, 'Delete'))

      expect(
        await screen.findByText('The latest notes could not be saved, so the paper was not deleted.'),
      ).toBeInTheDocument()
      expect(mockDeletePaperReaderDocument).not.toHaveBeenCalled()
      expect(screen.getByText('Delete Paper')).toBeInTheDocument()

      mockSavePaperReaderLensWorkspace.mockImplementation(save)
      await user.click(getButton(document.body, 'Delete'))

      await waitFor(() => {
        expect(mockDeletePaperReaderDocument).toHaveBeenCalledWith('task-paper')
        expect(screen.queryByTestId('paper-reader-lens-status')).not.toBeInTheDocument()
      })
      expect(screen.getByText('No papers yet. Upload a PDF to start reading here.')).toBeInTheDocument()
      expect(savedLensWorkspace().annotations).toEqual([
        expect.objectContaining({ selectedText: 'Linked paper paragraph' }),
      ])
      const saveOrders = mockSavePaperReaderLensWorkspace.mock.invocationCallOrder
      expect(saveOrders[saveOrders.length - 1]).toBeLessThan(
        mockDeletePaperReaderDocument.mock.invocationCallOrder[0],
      )
      const savesAfterDelete = mockSavePaperReaderLensWorkspace.mock.calls.length

      await act(async () => {
        window.dispatchEvent(new Event('online'))
        window.dispatchEvent(new Event('pagehide'))
        await Promise.resolve()
      })
      expect(mockSavePaperReaderLensWorkspace).toHaveBeenCalledTimes(savesAfterDelete)
    })

    it('does not delete a background paper when its unsaved edits cannot be saved', async () => {
      useTwoPapers()
      const save = mockSavePaperReaderLensWorkspace.getMockImplementation()
      if (!save) throw new Error('save implementation missing')
      mockSavePaperReaderLensWorkspace.mockRejectedValue(Object.assign(new Error('offline'), { statusCode: 503 }))
      const user = userEvent.setup()
      renderPaperReader()

      await highlightParagraph(user)
      expect(await screen.findByTestId('paper-reader-lens-status')).toHaveTextContent('could not be saved')
      await switchPaper(user, 'Second Paper', 'task-b')
      await waitFor(() =>
        expect(screen.getByTestId('paper-reader-lens-status')).toHaveTextContent(
          'Notes and highlights not saved yet in: First Paper',
        ),
      )

      await showDesktopPanel(user, 'files')
      await choosePaperAction(user, 'First Paper', 'Delete')
      expect(screen.getByText('Delete Paper')).toBeInTheDocument()
      await user.click(getButton(document.body, 'Delete'))

      expect(
        await screen.findByText('The latest notes could not be saved, so the paper was not deleted.'),
      ).toBeInTheDocument()
      expect(mockDeletePaperReaderDocument).not.toHaveBeenCalled()

      await user.click(getButton(document.body, 'Cancel'))
      expect(getButton(document.body, 'More actions for First Paper')).toHaveFocus()
      expect(getButton(document.body, 'More actions for Second Paper')).toBeInTheDocument()

      mockSavePaperReaderLensWorkspace.mockImplementation(save)
      await choosePaperAction(user, 'First Paper', 'Delete')
      await user.click(getButton(document.body, 'Delete'))

      await waitFor(() => expect(mockDeletePaperReaderDocument).toHaveBeenCalledWith('task-paper'))
      expect(await findButton(document.body, 'More actions for Second Paper')).toBeInTheDocument()
      expect(queryButton(document.body, 'More actions for First Paper')).not.toBeInTheDocument()
    })

    it('keeps the same Lens session when the paper list refreshes with the same upload time', async () => {
      const createdAt = '2026-01-01T00:00:00Z'
      const listItem = {
        task_id: 'task-paper',
        file_name: 'paper.md',
        display_name: 'First Paper',
        mtime: 1,
        created_at: createdAt,
      }
      mockListPaperReaderDocuments.mockResolvedValue([listItem])
      seedWorkspace('task-paper', { notes: { 'p1-b1': 'Stored' } }, 1, createdAt)
      const user = userEvent.setup()
      renderPaperReader()
      const notesPanel = await openNotesTab(user)
      const editor = await within(notesPanel).findByLabelText('Edit note for Linked paper paragraph')
      await waitFor(() => expect(editor).toHaveValue('Stored'))
      expect(mockGetPaperReaderLensWorkspace).toHaveBeenCalledTimes(1)

      await act(async () => {
        for (const [options] of mockListPaperReaderDocuments.mock.calls) {
          const refresh = (options as { onBackgroundRefresh?: (items: unknown[]) => void } | undefined)
            ?.onBackgroundRefresh
          refresh?.([{ ...listItem, display_name: 'Renamed', mtime: 2 }])
        }
        await Promise.resolve()
      })

      expect(mockGetPaperReaderLensWorkspace).toHaveBeenCalledTimes(1)
      expect(editor).toHaveValue('Stored')
    })
  })

  describe('annotations across papers', () => {
    const annotation = {
      id: 'selection-1',
      anchor: anchorIn('p1-b1', 'Linked paper'),
      blockIds: ['p1-b1'],
      selectedText: 'Linked paper',
      selectedHtml: '<p>Linked paper</p>',
      noteText: 'Compare with paper B',
      color: 'yellow',
      createdAt: 1,
    }

    beforeEach(() => {
      mockListPaperReaderDocuments.mockResolvedValue([
        { task_id: 'task-paper', file_name: 'paper.md', display_name: 'First Paper', mtime: 2, created_at: '' },
        { task_id: 'task-b', file_name: 'paper.md', display_name: 'Second Paper', mtime: 1, created_at: '' },
      ])
      mockListPaperReaderAnnotations.mockResolvedValue({
        papers: [
          { task_id: 'task-b', file_name: 'paper.md', title: 'Second Paper', annotations: [annotation], notes: {} },
          {
            task_id: 'task-paper',
            file_name: 'paper.md',
            title: 'First Paper',
            annotations: [],
            notes: { 'p1-b2': 'A block note' },
          },
        ],
      })
    })

    async function openAllPapers(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
      await screen.findByTestId('markdown-renderer')
      await showDesktopPanel(user, 'notes')
      await user.click(getButton(document.body, 'All papers'))
      return screen.findByTestId('paper-reader-all-annotations')
    }

    it('lists the annotations of every paper and opens the one at its block', async () => {
      const user = userEvent.setup()
      renderPaperReader()

      const overview = await openAllPapers(user)
      expect(await within(overview).findByText('Compare with paper B')).toBeInTheDocument()
      expect(within(overview).getByText('A block note')).toBeInTheDocument()

      // A block id only identifies a position within one paper.
      let finishLoading!: () => void
      const loading = new Promise<void>((resolve) => {
        finishLoading = resolve
      })
      mockGetPaperReaderMineruLayout.mockImplementationOnce(async () => {
        await loading
        return {
          pages: [
            {
              pageIndex: 2,
              width: 100,
              height: 100,
              blocks: [{ id: 'p1-b1', pageIndex: 2, type: 'text', bbox: [0, 0, 10, 10], text: 'Linked paper' }],
            },
          ],
          source_file: null,
        }
      })
      await user.click(getButton(overview, 'Open in paper Second Paper'))

      await waitFor(() => {
        expect(screen.getByTestId('chat-interface')).toHaveAttribute(
          'data-resource-scope',
          expect.stringContaining('"task_id":"task-b"'),
        )
      })
      await screen.findByText('Loading markdown')
      expect(
        within(screen.getByTestId('paper-reader-markdown-content')).getByRole('heading', { level: 2, name: 'Second Paper' }),
      ).toBeVisible()
      finishLoading()
      await showDesktopPanel(user, 'pdf')
      await waitFor(() => expect(screen.getByTestId('sidebar-pdf-viewer')).toHaveAttribute('data-jump-page', '3'))
    })

    it('reveals the destination paper on mobile when opening an annotation from the drawer', async () => {
      setViewportWidth(390)
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await user.click(getButton(document.body, 'Open panels'))
      let drawer = screen.getByRole('dialog', { name: 'Files' })
      await user.click(getButton(drawer, 'Notes'))
      drawer = screen.getByRole('dialog', { name: 'Notes' })
      await settleLazyContent()
      await user.click(getButton(drawer, 'All papers'))
      const overview = await screen.findByTestId('paper-reader-all-annotations')

      await user.click(await findButton(overview, 'Open in paper Second Paper'))

      expect(screen.queryByRole('dialog', { name: 'Notes' })).not.toBeInTheDocument()
      expect(screen.getByRole('dialog', { name: 'Panels', hidden: true })).toHaveClass('translate-x-full')
      expect(
        within(screen.getByTestId('paper-reader-markdown-statusbar')).getByText('Second Paper'),
      ).toBeInTheDocument()
    })

    it('exports all annotations as one Markdown file and reports a failed load', async () => {
      const user = userEvent.setup()
      const blobs: Blob[] = []
      const createObjectUrl = vi.fn((blob: Blob) => {
        blobs.push(blob)
        return 'blob:annotations'
      })
      Object.defineProperty(window.URL, 'createObjectURL', { configurable: true, value: createObjectUrl })
      Object.defineProperty(window.URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
      renderPaperReader()

      const overview = await openAllPapers(user)
      await user.click(await findButton(overview, 'Export all (Markdown)'))

      const markdown = await readBlobText(blobs[0])
      expect(markdown).toContain('# Paper annotations')
      expect(markdown).toContain('## Second Paper')
      expect(markdown).toContain('> Linked paper')
      expect(markdown).toContain('Compare with paper B')
      expect(markdown).toContain('`p1-b2`: A block note')

      mockListPaperReaderAnnotations.mockRejectedValueOnce(new Error('offline'))
      await user.click(getButton(overview, 'Refresh annotations'))
      expect(await within(overview).findByText('Failed to load annotations.')).toBeInTheDocument()
      clickSpy.mockRestore()
    })

    it('exports the open paper with page labels from its layout', async () => {
      const user = userEvent.setup()
      seedOpenPaperWorkspace()
      const blobs: Blob[] = []
      Object.defineProperty(window.URL, 'createObjectURL', {
        configurable: true,
        value: vi.fn((blob: Blob) => {
          blobs.push(blob)
          return 'blob:annotations'
        }),
      })
      Object.defineProperty(window.URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await showDesktopPanel(user, 'notes')
      await within(await screen.findByTestId('paper-reader-notes-panel')).findByLabelText(
        'Edit note for Linked paper paragraph',
      )

      await user.click(getButton(document.body, 'Export Markdown'))

      await waitFor(() => expect(blobs).toHaveLength(1))
      const markdown = await readBlobText(blobs[0])
      expect(markdown).toContain('# First Paper')
      expect(markdown).toContain('- p. 1 · `p1-b1`: Stored block note')
      expect(markdown).toContain('*p. 1 · yellow*\n\n> Placed passage')
      expect(markdown).toContain('*position lost · yellow*\n\n> Lost passage')
      clickSpy.mockRestore()
    })

    function captureDownloads(): { blobs: Blob[]; restore: () => void } {
      const blobs: Blob[] = []
      Object.defineProperty(window.URL, 'createObjectURL', {
        configurable: true,
        value: vi.fn((blob: Blob) => {
          blobs.push(blob)
          return 'blob:annotations'
        }),
      })
      Object.defineProperty(window.URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
      return { blobs, restore: () => clickSpy.mockRestore() }
    }

    it('exports annotations another page added to the workspace after the reader loaded', async () => {
      const user = userEvent.setup()
      seedOpenPaperWorkspace()
      const { blobs, restore } = captureDownloads()
      try {
        renderPaperReader()
        await screen.findByTestId('markdown-renderer')
        await showDesktopPanel(user, 'notes')
        const notesPanel = await screen.findByTestId('paper-reader-notes-panel')
        await within(notesPanel).findByLabelText('Edit note for Linked paper paragraph')
        const stored = lensServer.get('task-paper')
        if (!stored) throw new Error('Expected the seeded workspace')
        const addedElsewhere = {
          ...annotation,
          id: 'selection-other-page',
          anchor: anchorIn('p1-b2', 'Second paper paragraph'),
          blockIds: ['p1-b2'],
          selectedText: 'Second paper paragraph',
          selectedHtml: '<p>Second paper paragraph</p>',
          noteText: 'Added on another page',
          createdAt: 2,
        }
        lensServer.set('task-paper', {
          ...stored,
          workspace: {
            ...stored.workspace,
            annotations: [...(stored.workspace.annotations as unknown[]), addedElsewhere],
          },
        })

        await user.click(getButton(document.body, 'Export Markdown'))

        await waitFor(() => expect(blobs).toHaveLength(1))
        const markdown = await readBlobText(blobs[0])
        expect(markdown).toContain('> Placed passage')
        expect(markdown).toContain('> Second paper paragraph')
        expect(markdown).toContain('Added on another page')
      } finally {
        restore()
      }
    })

    function seedWorkspaceWithAnnotation(annotations: Record<string, unknown>[]): void {
      lensServer.set('task-paper', {
        version: 1,
        workspace: {
          notes: { 'p1-b1': 'Stored block note' },
          annotations,
          board: [],
          handoff: { tags: [], remarks: '' },
        },
      })
    }

    const annotationOnNewTranslation = {
      ...annotation,
      id: 'selection-retranslated',
      anchor: anchorIn('p1-b1', '新译文已保存', { part: 'translation', from: 0, to: 3 }),
      blockIds: ['p1-b1'],
      selectedText: '新译文',
      selectedHtml: '<p>新译文</p>',
      noteText: 'Added on another page after retranslation',
      createdAt: 2,
    }

    async function openNotesPanel(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
      await showDesktopPanel(user, 'notes')
      const notesPanel = await screen.findByTestId('paper-reader-notes-panel')
      return within(notesPanel).findByLabelText('Edit note for Linked paper paragraph')
    }

    it('exports nothing when a translation anchor cannot be checked, then downloads after a retry', async () => {
      const user = userEvent.setup()
      const { blobs, restore } = captureDownloads()
      let serverTranslations: Record<string, string> = { 'p1-b1': '旧译文' }
      let failTranslationRead = false
      mockGetPaperReaderTranslations.mockImplementation(async () => {
        if (failTranslationRead) throw new Error('offline')
        return { translations: { ...serverTranslations } }
      })
      try {
        seedWorkspaceWithAnnotation([annotationOnNewTranslation])
        renderPaperReader()
        expect(await screen.findByTestId('mock-translation')).toHaveTextContent('旧译文')
        const editor = await openNotesPanel(user)
        await waitFor(() => expect(editor).toHaveValue('Stored block note'))
        fireEvent.change(editor, { target: { value: 'Edited block note' } })
        fireEvent.blur(editor)
        await waitFor(() => expect(mockSavePaperReaderLensWorkspace).toHaveBeenCalledTimes(1))

        serverTranslations = { 'p1-b1': '新译文已保存' }
        failTranslationRead = true
        await user.click(getButton(document.body, 'Export Markdown'))

        expect(
          await screen.findByText(
            'Could not read the translations these annotations belong to, so nothing was exported. Please try again.',
          ),
        ).toBeInTheDocument()
        expect(blobs).toHaveLength(0)
        expect(editor).toHaveValue('Edited block note')

        failTranslationRead = false
        await user.click(getButton(document.body, 'Export Markdown'))
        await waitFor(() => expect(blobs).toHaveLength(1))
        const markdown = await readBlobText(blobs[0])
        expect(markdown).toContain('Edited block note')
        expect(markdown).toContain('*p. 1 · yellow*')
        expect(markdown).not.toContain('position lost')
      } finally {
        restore()
      }
    })

    it('keeps the annotation read message when reading the saved annotations fails', async () => {
      const user = userEvent.setup()
      const { blobs, restore } = captureDownloads()
      try {
        seedWorkspaceWithAnnotation([annotationOnNewTranslation])
        renderPaperReader()
        await screen.findByTestId('markdown-renderer')
        await openNotesPanel(user)

        mockGetPaperReaderLensWorkspace.mockRejectedValueOnce(new Error('offline'))
        await user.click(getButton(document.body, 'Export Markdown'))

        expect(
          await screen.findByText('Could not read the saved annotations, so nothing was exported. Please try again.'),
        ).toBeInTheDocument()
        expect(blobs).toHaveLength(0)
      } finally {
        restore()
      }
    })

    it('stops exporting while saving fails, then downloads once after saving recovers', async () => {
      const user = userEvent.setup()
      seedOpenPaperWorkspace()
      const save = mockSavePaperReaderLensWorkspace.getMockImplementation()
      if (!save) throw new Error('save implementation missing')
      const notice =
        'Some annotations are not saved yet, so nothing was exported. Retry saving, then export again.'
      const { blobs, restore } = captureDownloads()
      try {
        renderPaperReader()
        await screen.findByTestId('markdown-renderer')
        await showDesktopPanel(user, 'notes')
        const notesPanel = await screen.findByTestId('paper-reader-notes-panel')
        const editor = await within(notesPanel).findByLabelText('Edit note for Linked paper paragraph')
        await waitFor(() => expect(editor).toHaveValue('Stored block note'))
        mockSavePaperReaderLensWorkspace.mockRejectedValue(Object.assign(new Error('offline'), { statusCode: 503 }))
        fireEvent.change(editor, { target: { value: 'NEW block note' } })
        fireEvent.blur(editor)
        await screen.findByTestId('paper-reader-lens-status')

        await user.click(getButton(document.body, 'Export Markdown'))
        expect(await screen.findByText(notice)).toBeInTheDocument()
        expect(blobs).toHaveLength(0)

        mockSavePaperReaderLensWorkspace.mockImplementation(save)
        let releaseSave!: () => void
        const pendingSave = new Promise<void>((resolve) => {
          releaseSave = resolve
        })
        mockSavePaperReaderLensWorkspace.mockImplementationOnce(
          async (taskId: string, baseVersion: number, paperCreatedAt: string, workspace: Record<string, unknown>) => {
            await pendingSave
            return save(taskId, baseVersion, paperCreatedAt, workspace)
          },
        )
        await user.click(getButton(document.body, 'Export Markdown'))
        expect(screen.queryByText(notice)).not.toBeInTheDocument()
        await user.click(getButton(document.body, 'Export Markdown'))

        releaseSave()
        await waitFor(() => expect(blobs).toHaveLength(1))
        const markdown = await readBlobText(blobs[0])
        expect(markdown).toContain('NEW block note')
        expect(savedLensWorkspace().notes['p1-b1']).toBe('NEW block note')
        expect(mockSavePaperReaderLensWorkspace).toHaveBeenCalledTimes(3)
      } finally {
        restore()
      }
    })

    it('shows the saved overview when saving fails, then exports the new annotation once saving recovers', async () => {
      mockListPaperReaderDocuments.mockResolvedValue([
        { task_id: 'task-paper', file_name: 'paper.md', display_name: 'First Paper', mtime: 2, created_at: '' },
      ])
      lensServer.set('task-paper', {
        version: 1,
        workspace: {
          notes: { 'p1-b1': 'OLD' },
          annotations: [],
          board: [],
          handoff: { tags: [], remarks: '' },
        },
      })
      mockListPaperReaderAnnotations.mockImplementation(async () => {
        const workspace = lensServer.get('task-paper')?.workspace as
          | { annotations?: unknown[]; notes?: Record<string, string> }
          | undefined
        return {
          papers: workspace
            ? [
                {
                  task_id: 'task-paper',
                  file_name: 'paper.md',
                  title: 'First Paper',
                  annotations: workspace.annotations ?? [],
                  notes: workspace.notes ?? {},
                },
              ]
            : [],
        }
      })
      let rejectSave!: (error: unknown) => void
      const failedSave = new Promise<never>((_, reject) => {
        rejectSave = reject
      })
      mockSavePaperReaderLensWorkspace.mockImplementationOnce(() => failedSave)
      const user = userEvent.setup()
      const { blobs, restore } = captureDownloads()
      try {
        renderPaperReader()
        await screen.findByTestId('markdown-renderer')
        await showDesktopPanel(user, 'notes')
        const notesPanel = await screen.findByTestId('paper-reader-notes-panel')
        const editor = await within(notesPanel).findByLabelText('Edit note for Linked paper paragraph')
        await waitFor(() => expect(editor).toHaveValue('OLD'))
        fireEvent.change(editor, { target: { value: 'NEW' } })
        fireEvent.blur(editor)
        await waitFor(() => expect(mockSavePaperReaderLensWorkspace).toHaveBeenCalledTimes(1))

        await user.click(getButton(document.body, 'All papers'))
        const overview = await screen.findByTestId('paper-reader-all-annotations')
        await act(async () => {
          rejectSave(Object.assign(new Error('offline'), { statusCode: 503 }))
          await Promise.resolve()
        })
        expect(await within(overview).findByText('OLD')).toBeInTheDocument()
        expect(within(overview).queryByText('NEW')).not.toBeInTheDocument()

        await user.click(getButton(overview, 'Export all (Markdown)'))
        await waitFor(() => expect(blobs).toHaveLength(1))
        const markdown = await readBlobText(blobs[0])
        expect(markdown).toContain('NEW')
        expect(markdown).not.toContain('OLD')
        expect(await within(overview).findByText('NEW')).toBeInTheDocument()
      } finally {
        restore()
      }
    })

    function seedOpenPaperWorkspace(): void {
      lensServer.set('task-paper', {
        version: 1,
        workspace: {
          notes: { 'p1-b1': 'Stored block note' },
          annotations: [
            {
              ...annotation,
              anchor: anchorIn('p1-b1', 'Linked paper paragraph'),
              selectedText: 'Placed passage',
            },
            {
              ...annotation,
              id: 'selection-2',
              anchor: anchorIn('p1-b1', 'Text of an earlier parse result'),
              selectedText: 'Lost passage',
            },
          ],
          board: [],
          handoff: { tags: [], remarks: '' },
        },
      })
    }

    it('saves pending edits and reads the saved workspace before exporting the open paper', async () => {
      const user = userEvent.setup()
      seedOpenPaperWorkspace()
      const save = mockSavePaperReaderLensWorkspace.getMockImplementation()
      if (!save) throw new Error('save implementation missing')
      let releaseSave!: () => void
      const pendingSave = new Promise<void>((resolve) => {
        releaseSave = resolve
      })
      mockSavePaperReaderLensWorkspace.mockImplementationOnce(
        async (taskId: string, baseVersion: number, paperCreatedAt: string, workspace: Record<string, unknown>) => {
          await pendingSave
          return save(taskId, baseVersion, paperCreatedAt, workspace)
        },
      )
      const { blobs, restore } = captureDownloads()
      try {
        renderPaperReader()
        await screen.findByTestId('markdown-renderer')
        await showDesktopPanel(user, 'notes')
        const notesPanel = await screen.findByTestId('paper-reader-notes-panel')
        const editor = await within(notesPanel).findByLabelText('Edit note for Linked paper paragraph')
        await waitFor(() => expect(editor).toHaveValue('Stored block note'))
        const readsAfterLoad = mockGetPaperReaderLensWorkspace.mock.calls.length

        fireEvent.change(editor, { target: { value: 'Pending block note' } })
        fireEvent.blur(editor)
        await waitFor(() => expect(mockSavePaperReaderLensWorkspace).toHaveBeenCalledTimes(1))

        await user.click(getButton(document.body, 'Export Markdown'))
        expect(blobs).toHaveLength(0)
        expect(mockGetPaperReaderLensWorkspace).toHaveBeenCalledTimes(readsAfterLoad)

        releaseSave()
        await waitFor(() => expect(blobs).toHaveLength(1))
        const markdown = await readBlobText(blobs[0])
        expect(markdown).toContain('Pending block note')
        expect(savedLensWorkspace().notes['p1-b1']).toBe('Pending block note')
        expect(mockGetPaperReaderLensWorkspace).toHaveBeenCalledTimes(readsAfterLoad + 1)
      } finally {
        restore()
      }
    })

    it('places an annotation another page added on a retranslated passage at its page', async () => {
      const user = userEvent.setup()
      const { blobs, restore } = captureDownloads()
      let serverTranslations: Record<string, string> = { 'p1-b1': '旧译文' }
      mockGetPaperReaderTranslations.mockImplementation(async () => ({ translations: { ...serverTranslations } }))
      try {
        seedWorkspaceWithAnnotation([])
        renderPaperReader()
        expect(await screen.findByTestId('mock-translation')).toHaveTextContent('旧译文')
        await openNotesPanel(user)

        serverTranslations = { 'p1-b1': '新译文已保存' }
        const stored = lensServer.get('task-paper')
        if (!stored) throw new Error('Expected the seeded workspace')
        lensServer.set('task-paper', {
          ...stored,
          workspace: { ...stored.workspace, annotations: [annotationOnNewTranslation] },
        })

        await user.click(getButton(document.body, 'Export Markdown'))

        await waitFor(() => expect(blobs).toHaveLength(1))
        const markdown = await readBlobText(blobs[0])
        expect(markdown).toContain('*p. 1 · yellow*')
        expect(markdown).not.toContain('position lost')
        expect(markdown).toContain('> 新译文')
      } finally {
        restore()
      }
    })

    it('waits for an in-flight retranslation on this page before placing a translation annotation', async () => {
      const user = userEvent.setup()
      const { blobs, restore } = captureDownloads()
      let serverTranslations: Record<string, string> = { 'p1-b1': '旧译文' }
      mockGetPaperReaderTranslations.mockImplementation(async () => ({ translations: { ...serverTranslations } }))
      let finishRetranslation: ((value: { translations: Record<string, string> }) => void) | undefined
      mockRetranslatePaperReaderBlock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRetranslation = resolve
          }),
      )
      try {
        seedWorkspaceWithAnnotation([annotationOnNewTranslation])
        renderPaperReader()
        expect(await screen.findByTestId('mock-translation')).toHaveTextContent('旧译文')
        await openNotesPanel(user)
        const readsAfterLoad = mockGetPaperReaderLensWorkspace.mock.calls.length

        await user.click(getButton(document.body, /Retranslate block/))
        await waitFor(() => expect(mockRetranslatePaperReaderBlock).toHaveBeenCalledOnce())

        await user.click(getButton(document.body, 'Export Markdown'))
        await waitFor(() => expect(mockGetPaperReaderLensWorkspace).toHaveBeenCalledTimes(readsAfterLoad + 1))
        await act(async () => {
          await Promise.resolve()
        })
        expect(blobs).toHaveLength(0)

        await act(async () => {
          serverTranslations = { 'p1-b1': '新译文已保存' }
          finishRetranslation?.({ translations: { 'p1-b1': '新译文已保存' } })
        })
        await waitFor(() => expect(blobs).toHaveLength(1))
        const markdown = await readBlobText(blobs[0])
        expect(markdown).toContain('*p. 1 · yellow*')
        expect(markdown).not.toContain('position lost')
      } finally {
        restore()
      }
    })

    it('exports annotations on source text without reading translations', async () => {
      const user = userEvent.setup()
      seedOpenPaperWorkspace()
      const { blobs, restore } = captureDownloads()
      try {
        renderPaperReader()
        await screen.findByTestId('markdown-renderer')
        await openNotesPanel(user)
        const translationReads = mockGetPaperReaderTranslations.mock.calls.length

        await user.click(getButton(document.body, 'Export Markdown'))

        await waitFor(() => expect(blobs).toHaveLength(1))
        expect(mockGetPaperReaderTranslations).toHaveBeenCalledTimes(translationReads)
      } finally {
        restore()
      }
    })
  })

  it('disables paper download until the layout loads on retry', async () => {
    mockGetPaperReaderMineruLayout.mockRejectedValueOnce(new Error('Failed to fetch'))
    renderPaperReader()

    const alert = await screen.findByRole('alert')
    expect(getButton(document.body, 'Download paper')).toBeDisabled()

    await userEvent.click(getButton(alert, 'Retry'))
    await screen.findByText('Linked paper paragraph')
    expect(getButton(document.body, 'Download paper')).toBeEnabled()
  })

  it('disables paper download while parsing', async () => {
    mockListPaperReaderDocuments.mockResolvedValue([{
      task_id: 'task-paper',
      file_name: 'paper.md',
      display_name: 'Paper',
      mtime: 1,
      created_at: '',
      parse_status: 'parsing',
      parse_task_id: 'parse-task',
    }])
    mockGetTaskStatus.mockResolvedValue({ status: 'processing', current_step: 'parsing', progress: 25 })
    renderPaperReader()

    await screen.findByText('Parsing with MinerU')
    expect(getButton(document.body, 'Download paper')).toBeDisabled()
  })

  it('enables paper download when the loaded layout has no pages', async () => {
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({ pages: [] })
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    expect(getButton(document.body, 'Download paper')).toBeEnabled()
  })

  it('downloads HTML through the self-contained PaperReader export endpoint', async () => {
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 400,
          height: 240,
          blocks: [{ id: 'p1-fig', pageIndex: 0, type: 'image', bbox: [130, 70, 170, 90], text: 'Figure' }],
        },
      ],
    })
    const user = userEvent.setup()
    const createObjectUrl = vi.fn(() => 'blob:paper-export')
    const revokeObjectUrl = vi.fn()
    Object.defineProperty(window.URL, 'createObjectURL', { configurable: true, value: createObjectUrl })
    Object.defineProperty(window.URL, 'revokeObjectURL', { configurable: true, value: revokeObjectUrl })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)

    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await user.click(getButton(document.body, 'Download paper'))
    const dialog = within(screen.getByRole('dialog', { name: 'Download paper' }))
    await user.click(dialog.getByRole('button', { name: 'Markdown', pressed: true }))
    await user.click(dialog.getByRole('button', { name: 'HTML', pressed: false }))
    await user.click(getButton(document.body, 'Download'))

    await waitFor(() => expect(mockExportPaperReaderHtml).toHaveBeenCalledOnce())
    expect(mockExportPaperReaderHtml.mock.calls[0][0]).toMatchObject({
      title: 'A Review on Large Language Models',
      task_id: 'task-paper',
    })
    expect(mockExportPaperReaderHtml.mock.calls[0][0].html).toContain('<!doctype html>')
    const doc = new DOMParser().parseFromString(mockExportPaperReaderHtml.mock.calls[0][0].html, 'text/html')
    expect(doc.querySelector('figure img')?.getAttribute('data-pdf-page-size')).toBe('400,240')
    expect(createObjectUrl).toHaveBeenCalledWith(expect.any(Blob))
    expect(click).toHaveBeenCalledOnce()

    click.mockRestore()
    Reflect.deleteProperty(window.URL, 'revokeObjectURL')
    Reflect.deleteProperty(window.URL, 'createObjectURL')
  })

  describe('paper download with the latest translations and figures', () => {
    function readBlobBytes(blob: Blob): Promise<Uint8Array> {
      return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
        reader.onerror = () => reject(reader.error)
        reader.readAsArrayBuffer(blob)
      })
    }

    function capturePaperDownloads() {
      const created: Array<{ url: string; blob: Blob }> = []
      const downloads: Array<{ fileName: string; blob: Blob }> = []
      const createObjectUrl = vi.fn((blob: Blob) => {
        const url = `blob:paper-export-${created.length + 1}`
        created.push({ url, blob })
        return url
      })
      const revokeObjectUrl = vi.fn()
      Object.defineProperty(window.URL, 'createObjectURL', { configurable: true, value: createObjectUrl })
      Object.defineProperty(window.URL, 'revokeObjectURL', { configurable: true, value: revokeObjectUrl })
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
        const match = created.find((entry) => entry.url === this.getAttribute('href'))
        downloads.push({ fileName: this.download, blob: match?.blob ?? new Blob() })
      })
      return {
        downloads,
        click,
        restore: () => {
          click.mockRestore()
          Reflect.deleteProperty(window.URL, 'revokeObjectURL')
          Reflect.deleteProperty(window.URL, 'createObjectURL')
        },
      }
    }

    async function startDownload(user: ReturnType<typeof userEvent.setup>) {
      await user.click(getButton(document.body, 'Download paper'))
      const dialog = within(screen.getByRole('dialog', { name: 'Download paper' }))
      await user.click(dialog.getByRole('button', { name: 'Download' }))
      return dialog
    }

    it('downloads the server snapshot and drops a translation another page deleted', async () => {
      mockGetPaperReaderTranslations
        .mockResolvedValueOnce({ translations: { 'p1-b1': '旧译文 A' } })
        .mockResolvedValueOnce({ translations: {} })
      const user = userEvent.setup()
      const downloads = capturePaperDownloads()
      renderPaperReader()
      expect(await screen.findByTestId('mock-translation')).toHaveTextContent('旧译文 A')

      await startDownload(user)

      await waitFor(() => expect(downloads.click).toHaveBeenCalledOnce())
      const markdown = await readBlobText(downloads.downloads[0].blob)
      expect(markdown).not.toContain('旧译文 A')
      expect(screen.queryByTestId('mock-translation')).toBeNull()
      expect(screen.queryByRole('dialog', { name: 'Download paper' })).toBeNull()
      downloads.restore()
    })

    it('stops when the latest translations cannot be read and downloads only the source on retry', async () => {
      mockGetPaperReaderTranslations
        .mockResolvedValueOnce({ translations: {} })
        .mockRejectedValueOnce(new Error('network down'))
      const user = userEvent.setup()
      const downloads = capturePaperDownloads()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      const dialog = await startDownload(user)

      expect(await dialog.findByRole('alert')).toHaveTextContent(
        'Could not read the latest translations. Try again, or download only the original language.',
      )
      expect(downloads.click).not.toHaveBeenCalled()
      expect(screen.getByRole('dialog', { name: 'Download paper' })).toBeInTheDocument()

      await user.click(dialog.getByRole('button', { name: 'Translation language', pressed: true }))
      await user.click(dialog.getByRole('button', { name: 'Download' }))

      await waitFor(() => expect(downloads.click).toHaveBeenCalledOnce())
      expect(mockGetPaperReaderTranslations).toHaveBeenCalledTimes(2)
      expect(screen.queryByRole('dialog', { name: 'Download paper' })).toBeNull()
      const markdown = await readBlobText(downloads.downloads[0].blob)
      expect(markdown).toContain('Linked paper paragraph')
      downloads.restore()
    })

    it('waits for an in-flight block translation and includes it in the downloaded file', async () => {
      const server: Record<string, string> = {}
      mockGetPaperReaderTranslations.mockImplementation(async () => ({ translations: { ...server } }))
      let finish: (() => void) | null = null
      mockGeneratePaperReaderTranslations.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => {
              server['p1-b1'] = '在途译文'
              resolve({ translations: { 'p1-b1': '在途译文' } })
            }
          }),
      )
      const user = userEvent.setup()
      const downloads = capturePaperDownloads()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      fireEvent.click(screen.getByText('Linked paper paragraph'))
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledOnce())
      await startDownload(user)
      expect(downloads.click).not.toHaveBeenCalled()

      await act(async () => finish?.())
      await waitFor(() => expect(downloads.click).toHaveBeenCalledOnce())
      const markdown = await readBlobText(downloads.downloads[0].blob)
      expect(markdown).toContain('在途译文')
      downloads.restore()
    })

    it('downloads Markdown with its figures in a zip archive', async () => {
      mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
        pages: [
          {
            pageIndex: 0,
            width: 400,
            height: 240,
            blocks: [
              {
                id: 'p1-b1',
                pageIndex: 0,
                type: 'text',
                bbox: [0, 0, 10, 10],
                text: 'Linked paper paragraph',
                isTranslatableText: true,
              },
              { id: 'p1-fig', pageIndex: 0, type: 'image', bbox: [130, 70, 170, 90], text: 'Figure caption' },
            ],
          },
        ],
        source_file: null,
      })
      const png = new Blob(['png-bytes'], { type: 'image/png' })
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) =>
          String(input).startsWith('blob:')
            ? new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } })
            : new Response('', { status: 200 }),
        ),
      )
      const user = userEvent.setup()
      const downloads = capturePaperDownloads()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      await startDownload(user)

      await waitFor(() => expect(downloads.click).toHaveBeenCalledOnce())
      expect(downloads.downloads[0].fileName).toMatch(/\.zip$/)
      const zip = await JSZip.loadAsync(await readBlobBytes(downloads.downloads[0].blob))
      const names = Object.keys(zip.files)
      expect(names).toContain('images/figure-1.png')
      const markdownName = names.find((name) => name.endsWith('.md'))
      expect(markdownName).toBeDefined()
      const markdown = markdownName ? await zip.file(markdownName)?.async('string') : null
      expect(markdown).toContain('![Figure caption](images/figure-1.png)')
      expect(screen.queryByRole('dialog', { name: 'Download paper' })).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
      downloads.restore()
    })

    it('still downloads Markdown and reports figures that could not be read', async () => {
      mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
        pages: [
          {
            pageIndex: 0,
            width: 400,
            height: 240,
            blocks: [{ id: 'p1-fig', pageIndex: 0, type: 'image', bbox: [130, 70, 170, 90], text: 'Figure caption' }],
          },
        ],
        source_file: null,
      })
      mockCropFigure.mockRejectedValueOnce(new Error('network down'))
      const user = userEvent.setup()
      const downloads = capturePaperDownloads()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      await startDownload(user)

      await waitFor(() => expect(downloads.click).toHaveBeenCalledOnce())
      expect(screen.queryByRole('dialog', { name: 'Download paper' })).toBeNull()
      expect(await screen.findByRole('alert')).toHaveTextContent(
        '1 figures could not be added to the Markdown file. Their places are marked in the text; download again to retry.',
      )
      expect(await readBlobText(downloads.downloads[0].blob)).toContain('could not be included')
      downloads.restore()
    })
  })

  it('uploads one PDF plus one MinerU JSON and lets mismatched names choose a folder name', async () => {
    const user = userEvent.setup()
    renderPaperReader()

    await findButton(document.body, 'Upload PDF')

    await user.click(getButton(document.body, 'Upload PDF'))
    const pdfFile = new File(['%PDF-1.4'], 'paper-a.pdf', { type: 'application/pdf' })
    const jsonFile = new File(['{"pdf_info":[]}'], 'paper-b.json', { type: 'application/json' })
    await user.upload(screen.getByLabelText('PDF file'), pdfFile)
    await user.click(screen.getByText('Already have a parse result?'))
    await user.upload(screen.getByLabelText('MinerU JSON file'), jsonFile)

    expect(screen.getByText(/File names do not match/i)).toBeInTheDocument()
    await user.selectOptions(screen.getByLabelText('Suggested paper name'), 'paper-b')
    await user.clear(screen.getByLabelText('Paper display name'))
    await user.type(screen.getByLabelText('Paper display name'), 'Custom Uploaded Paper')
    await user.click(getButton(document.body, 'Upload'))

    await waitFor(() => {
      expect(mockUploadPaperReaderDocument).toHaveBeenCalledWith({
        pdfFile,
        jsonFile,
        displayName: 'Custom Uploaded Paper',
        target: { folderId: null, courseId: null },
      })
    })
    expect((await screen.findAllByText('Custom Uploaded Paper')).length).toBeGreaterThan(0)
    expect(getButton(document.body, 'PDF')).toHaveAttribute('aria-pressed', 'true')
  }, 15_000)

  it('uploads a PDF without a MinerU JSON and shows parsing progress', async () => {
    const user = userEvent.setup()
    mockUploadPaperReaderDocument.mockResolvedValueOnce({
      task_id: 'parse-task-1',
      document_id: 'uploaded-pdf',
      parse_task_id: 'parse-task-1',
      parse_status: 'parsing',
      parse_error: null,
      status: 'pending',
      file_name: 'note.md',
      markdown_file_name: 'note.md',
      display_name: 'pdf-only',
      mtime: 3,
      created_at: '',
      size: 42,
      note_type: 'markdown',
      pdf_file_name: 'pdf-only.pdf',
      json_file_name: '',
    })
    mockGetTaskStatus.mockResolvedValue({
      task_id: 'parse-task-1',
      type: 'paper_parse',
      status: 'processing',
      progress: 25,
      current_step: 'parsing',
      created_at: '',
      updated_at: '',
      model: 'mineru',
      original_filename: 'pdf-only.pdf',
    })
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    await user.click(getButton(document.body, 'Upload PDF'))
    const pdfFile = new File(['%PDF-1.4'], 'pdf-only.pdf', { type: 'application/pdf' })
    await user.upload(screen.getByLabelText('PDF file'), pdfFile)
    await user.click(getButton(document.body, 'Upload'))

    await waitFor(() => {
      expect(mockUploadPaperReaderDocument).toHaveBeenCalledWith({
        pdfFile,
        jsonFile: undefined,
        displayName: 'pdf-only',
        target: { folderId: null, courseId: null },
      })
    })
    const dialog = screen.getByRole('dialog')
    expect(await within(dialog).findByRole('heading', { name: 'Parsing…' })).toBeInTheDocument()
    expect(within(dialog).getByText('Parsing with MinerU')).toBeInTheDocument()
    expect(within(dialog).getByText('Saving results')).toBeInTheDocument()
    expect(mockGetTaskStatus).toHaveBeenCalledWith('parse-task-1', expect.anything())
    expect(mockGetPaperReaderMarkdownContent).not.toHaveBeenCalledWith('uploaded-pdf', 'note.md')
    expect((await screen.findAllByText('pdf-only')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('Parsing…').length).toBeGreaterThan(0)
  }, 15_000)

  it('shows the parse failure reason and retries the same paper after failure', async () => {
    const user = userEvent.setup()
    mockUploadPaperReaderDocument.mockResolvedValueOnce({
      task_id: 'parse-task-1',
      document_id: 'uploaded-pdf',
      parse_task_id: 'parse-task-1',
      parse_status: 'parsing',
      parse_error: null,
      status: 'pending',
      file_name: 'note.md',
      markdown_file_name: 'note.md',
      display_name: 'Failed Paper',
      mtime: 3,
      created_at: '',
      size: 42,
      note_type: 'markdown',
      pdf_file_name: 'failed.pdf',
      json_file_name: '',
    })
    mockGetTaskStatus.mockImplementation(async (taskId: string) => ({
      task_id: taskId,
      type: 'paper_parse',
      status: taskId === 'parse-task-1' ? 'failed' : 'completed',
      progress: taskId === 'parse-task-1' ? 25 : 100,
      current_step: taskId === 'parse-task-1' ? 'parsing' : 'completed',
      error_message: taskId === 'parse-task-1' ? 'MinerU download failed' : undefined,
      created_at: '',
      updated_at: '',
      model: 'mineru',
      original_filename: 'failed.pdf',
    }))
    mockRetryPaperReaderParse.mockResolvedValueOnce({ task_id: 'parse-task-2', status: 'pending' })
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    await user.click(getButton(document.body, 'Upload PDF'))
    const pdfFile = new File(['%PDF-1.4'], 'failed.pdf', { type: 'application/pdf' })
    await user.upload(screen.getByLabelText('PDF file'), pdfFile)
    await user.click(getButton(document.body, 'Upload'))

    const dialog = screen.getByRole('dialog')
    expect(await within(dialog).findByText('MinerU download failed')).toBeInTheDocument()
    expect(within(dialog).getAllByText('Parsing failed').length).toBeGreaterThan(0)
    expect(screen.getAllByText(/MinerU download failed/).length).toBeGreaterThan(1)

    await user.click(getButton(dialog, 'Retry'))

    await waitFor(() => {
      expect(mockRetryPaperReaderParse).toHaveBeenCalledWith('uploaded-pdf')
      expect(mockGetTaskStatus).toHaveBeenCalledWith('parse-task-2', expect.anything())
    })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(mockGetPaperReaderMarkdownContent).toHaveBeenCalledWith('uploaded-pdf', 'note.md')
    })
  }, 15_000)

  it('backs off polling for an unchanged parsing paper and resets when progress changes', async () => {
    vi.useFakeTimers()
    const callTimes: number[] = []
    const responses = [
      ...Array.from({ length: 5 }, () => ({ status: 'processing', progress: 10, current_step: 'uploading' })),
      ...Array.from({ length: 2 }, () => ({ status: 'processing', progress: 25, current_step: 'parsing' })),
      { status: 'completed', progress: 100, current_step: 'completed' },
    ]
    mockGetTaskStatus.mockImplementation(async () => {
      callTimes.push(Date.now())
      const response = responses.shift() ?? { status: 'completed', progress: 100, current_step: 'completed' }
      return {
        task_id: 'parse-task-backoff',
        type: 'paper_parse',
        created_at: '',
        updated_at: '',
        model: 'mineru',
        original_filename: 'backoff.pdf',
        ...response,
      }
    })
    mockListPaperReaderDocuments.mockResolvedValue([
      {
        task_id: 'backoff-paper',
        file_name: 'note.md',
        display_name: 'Backoff Paper',
        mtime: 2,
        created_at: '',
        parse_status: 'parsing',
        parse_error: null,
        parse_task_id: 'parse-task-backoff',
      },
    ])
    try {
      renderPaperReader()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(callTimes).toHaveLength(1)
      for (const delay of [1500, 3000, 6000, 10000, 10000, 1500, 3000]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(delay)
        })
      }
      expect(callTimes).toHaveLength(8)
      expect(callTimes.slice(1).map((time, index) => time - callTimes[index])).toEqual([
        1500, 3000, 6000, 10000, 10000, 1500, 3000,
      ])
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  }, 15_000)

  it('backs off polling after transient status errors until the task completes', async () => {
    vi.useFakeTimers()
    const callTimes: number[] = []
    let calls = 0
    mockGetTaskStatus.mockImplementation(async () => {
      callTimes.push(Date.now())
      calls += 1
      if (calls <= 3) throw new Error('Status endpoint temporarily unavailable')
      return {
        task_id: 'parse-task-transient-backoff',
        type: 'paper_parse',
        status: 'completed',
        progress: 100,
        current_step: 'completed',
        created_at: '',
        updated_at: '',
        model: 'mineru',
        original_filename: 'transient-backoff.pdf',
      }
    })
    mockListPaperReaderDocuments.mockResolvedValue([
      {
        task_id: 'transient-backoff-paper',
        file_name: 'note.md',
        display_name: 'Transient Backoff Paper',
        mtime: 2,
        created_at: '',
        parse_status: 'parsing',
        parse_error: null,
        parse_task_id: 'parse-task-transient-backoff',
      },
    ])
    try {
      renderPaperReader()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(callTimes).toHaveLength(1)
      for (const delay of [1500, 3000, 6000]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(delay)
        })
      }
      expect(callTimes).toHaveLength(4)
      expect(callTimes.slice(1).map((time, index) => time - callTimes[index])).toEqual([1500, 3000, 6000])
      expect(screen.queryByText('Parsing failed')).not.toBeInTheDocument()
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  }, 15_000)

  it('marks a parsing paper without a task id as failed and lets the user retry', async () => {
    const user = userEvent.setup()
    mockListPaperReaderDocuments.mockResolvedValue([
      {
        task_id: 'missing-task-paper',
        file_name: 'note.md',
        display_name: 'Missing Task Paper',
        mtime: 2,
        created_at: '',
        parse_status: 'parsing',
        parse_error: null,
        parse_task_id: null,
      },
    ])
    mockRetryPaperReaderParse.mockResolvedValueOnce({ task_id: 'parse-task-recovered', status: 'pending' })
    mockGetTaskStatus.mockResolvedValue({
      task_id: 'parse-task-recovered',
      type: 'paper_parse',
      status: 'processing',
      progress: 25,
      current_step: 'parsing',
      created_at: '',
      updated_at: '',
      model: 'mineru',
      original_filename: 'missing-task-paper.pdf',
    })
    renderPaperReader()

    expect(await screen.findByText('Paper parsing task is unavailable.')).toBeInTheDocument()
    expect(mockGetTaskStatus).not.toHaveBeenCalled()

    await user.click(getButton(document.body, 'Retry parsing Missing Task Paper'))

    await waitFor(() => {
      expect(mockRetryPaperReaderParse).toHaveBeenCalledWith('missing-task-paper')
      expect(mockGetTaskStatus).toHaveBeenCalledWith('parse-task-recovered', expect.anything())
    })
  }, 15_000)

  it('stops polling and shows failure when the parse task returns a permanent 404', async () => {
    vi.useFakeTimers()
    mockGetTaskStatus.mockRejectedValue(Object.assign(new Error('Task not found'), { statusCode: 404 }))
    mockListPaperReaderDocuments.mockResolvedValue([
      {
        task_id: 'missing-task-paper',
        file_name: 'note.md',
        display_name: 'Missing Task',
        mtime: 2,
        created_at: '',
        parse_status: 'parsing',
        parse_error: null,
        parse_task_id: 'parse-task-404',
      },
    ])
    try {
      renderPaperReader()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getAllByText(/Task not found\. Refresh the page to see the latest content\./).length).toBeGreaterThan(0)
      expect(getButton(document.body, 'Retry parsing Missing Task')).toBeInTheDocument()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000)
      })
      expect(mockGetTaskStatus).toHaveBeenCalledTimes(1)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  }, 15_000)

  it('allows closing the upload dialog once the submitted paper starts parsing', async () => {
    let resolveUpload: (value: any) => void = () => undefined
    const pendingUpload = new Promise((resolve) => {
      resolveUpload = resolve
    })
    mockUploadPaperReaderDocument.mockReturnValueOnce(pendingUpload)
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    await user.click(getButton(document.body, 'Upload PDF'))
    const pdfFile = new File(['%PDF-1.4'], 'late.pdf', { type: 'application/pdf' })
    await user.upload(screen.getByLabelText('PDF file'), pdfFile)
    await user.click(getButton(document.body, 'Upload'))
    expect(mockUploadPaperReaderDocument).toHaveBeenCalledWith({
      pdfFile,
      jsonFile: undefined,
      displayName: 'late',
      target: { folderId: null, courseId: null },
    })

    const dialog = screen.getByRole('dialog')
    expect(getButton(dialog, 'Close')).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(dialog).toBeVisible()
    mockGetTaskStatus.mockReturnValueOnce(new Promise(() => {}))

    await act(async () => {
      resolveUpload({
        task_id: 'parse-task-late',
        document_id: 'uploaded-late',
        parse_task_id: 'parse-task-late',
        parse_status: 'parsing',
        parse_error: null,
        status: 'pending',
        file_name: 'note.md',
        markdown_file_name: 'note.md',
        display_name: 'late',
        mtime: 3,
        created_at: '',
        size: 42,
        note_type: 'markdown',
        pdf_file_name: 'late.pdf',
        json_file_name: '',
      })
      await pendingUpload
    })
    expect(await within(dialog).findByRole('heading', { name: 'Parsing…' })).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    await showDesktopPanel(user, 'files')
    await user.click(getButton(document.body, 'Upload PDF'))
    const reopened = screen.getByRole('dialog')
    expect(within(reopened).getByLabelText('PDF file')).toBeInTheDocument()
    expect(within(reopened).queryByRole('heading', { name: 'Parsing…' })).not.toBeInTheDocument()
    expect(getButton(reopened, 'Upload')).toBeDisabled()
  }, 15_000)

  it('discards a parse poll response after switching to another paper', async () => {
    let resolveStatus: (value: any) => void = () => undefined
    const pendingStatus = new Promise((resolve) => {
      resolveStatus = resolve
    })
    mockGetTaskStatus.mockReturnValueOnce(pendingStatus)
    mockListPaperReaderDocuments.mockResolvedValue([
      {
        task_id: 'parsing-paper',
        file_name: 'note.md',
        display_name: 'Parsing Paper',
        mtime: 2,
        created_at: '',
        parse_status: 'parsing',
        parse_task_id: 'parse-task-a',
      },
      {
        task_id: 'other-paper',
        file_name: 'note.md',
        display_name: 'Other Paper',
        mtime: 1,
        created_at: '',
      },
    ])
    const user = userEvent.setup()
    renderPaperReader()

    await findButton(document.body, 'Other Paper')
    await waitFor(() => {
      expect(mockGetTaskStatus).toHaveBeenCalledWith('parse-task-a', expect.anything())
    })
    expect(
      within(screen.getByTestId('paper-reader-markdown-content')).getByRole('heading', { level: 2, name: 'Parsing Paper' }),
    ).toBeVisible()

    await user.click(getButton(document.body, 'Other Paper'))
    await waitFor(() => {
      expect(mockGetPaperReaderMarkdownContent).toHaveBeenCalledWith('other-paper', 'note.md')
    })
    expect(mockGetPaperReaderMarkdownContent).not.toHaveBeenCalledWith('parsing-paper', 'note.md')

    await act(async () => {
      resolveStatus({
        task_id: 'parse-task-a',
        type: 'paper_parse',
        status: 'completed',
        progress: 100,
        current_step: 'completed',
        created_at: '',
        updated_at: '',
        model: 'mineru',
        original_filename: 'parsing.pdf',
      })
      await Promise.resolve()
    })

    expect(mockGetPaperReaderMarkdownContent).not.toHaveBeenCalledWith('parsing-paper', 'note.md')
  }, 15_000)

  it('polls every parsing paper at once and updates a paper parsed in the background', async () => {
    let resolveFirst: (value: any) => void = () => undefined
    let resolveSecond: (value: any) => void = () => undefined
    const pendingFirst = new Promise((resolve) => {
      resolveFirst = resolve
    })
    const pendingSecond = new Promise((resolve) => {
      resolveSecond = resolve
    })
    mockGetTaskStatus.mockImplementation((taskId: string) =>
      taskId === 'parse-task-first' ? pendingFirst : pendingSecond,
    )
    mockListPaperReaderDocuments.mockResolvedValue([
      {
        task_id: 'first-paper',
        file_name: 'note.md',
        display_name: 'First Parsing',
        mtime: 2,
        created_at: '',
        parse_status: 'parsing',
        parse_task_id: 'parse-task-first',
      },
      {
        task_id: 'second-paper',
        file_name: 'note.md',
        display_name: 'Second Parsing',
        mtime: 1,
        created_at: '',
        parse_status: 'parsing',
        parse_task_id: 'parse-task-second',
      },
    ])
    const user = userEvent.setup()
    renderPaperReader()

    await waitFor(() => {
      expect(mockGetTaskStatus).toHaveBeenCalledWith('parse-task-first', expect.anything())
      expect(mockGetTaskStatus).toHaveBeenCalledWith('parse-task-second', expect.anything())
    })

    await user.click(await findButton(document.body, /^Second Parsing/))
    await act(async () => {
      resolveFirst({
        task_id: 'parse-task-first',
        type: 'paper_parse',
        status: 'completed',
        progress: 100,
        current_step: 'completed',
        created_at: '',
        updated_at: '',
        model: 'mineru',
        original_filename: 'first.pdf',
      })
      resolveSecond({
        task_id: 'parse-task-second',
        type: 'paper_parse',
        status: 'completed',
        progress: 100,
        current_step: 'completed',
        created_at: '',
        updated_at: '',
        model: 'mineru',
        original_filename: 'second.pdf',
      })
      await Promise.all([pendingFirst, pendingSecond])
    })

    await waitFor(() => {
      expect(mockGetPaperReaderMarkdownContent).toHaveBeenCalledWith('second-paper', 'note.md')
    })
    expect(mockGetPaperReaderMarkdownContent).not.toHaveBeenCalledWith('first-paper', 'note.md')
    await waitFor(() => {
      expect(screen.queryByText('Parsing…')).not.toBeInTheDocument()
    })
  }, 15_000)

  it('keeps the selected paper when a retry response arrives after switching papers', async () => {
    let resolveRetry: (value: any) => void = () => undefined
    const pendingRetry = new Promise((resolve) => {
      resolveRetry = resolve
    })
    mockRetryPaperReaderParse.mockReturnValueOnce(pendingRetry)
    mockListPaperReaderDocuments.mockResolvedValue([
      {
        task_id: 'failed-paper',
        file_name: 'note.md',
        display_name: 'Failed Paper',
        mtime: 2,
        created_at: '',
        parse_status: 'failed',
        parse_error: 'MinerU download failed',
        parse_task_id: 'parse-task-failed',
      },
      {
        task_id: 'other-paper',
        file_name: 'note.md',
        display_name: 'Other Paper',
        mtime: 1,
        created_at: '',
      },
    ])
    const user = userEvent.setup()
    renderPaperReader()

    const retry = await findButton(document.body, 'Retry parsing Failed Paper')
    expect(
      within(screen.getByTestId('paper-reader-markdown-content')).getByRole('heading', { level: 2, name: 'Failed Paper' }),
    ).toBeVisible()
    await user.click(retry)
    await user.click(getButton(document.body, 'Other Paper'))
    await waitFor(() => {
      expect(mockGetPaperReaderMarkdownContent).toHaveBeenCalledWith('other-paper', 'note.md')
    })

    await act(async () => {
      resolveRetry({ task_id: 'parse-task-retried', status: 'pending' })
      await pendingRetry
    })

    expect(mockGetPaperReaderMarkdownContent).not.toHaveBeenCalledWith('failed-paper', 'note.md')
    expect(screen.getByTestId('chat-interface')).toHaveAttribute(
      'data-resource-scope',
      expect.stringContaining('"task_id":"other-paper"'),
    )
    expect(screen.queryByText('Parsing failed: MinerU download failed')).not.toBeInTheDocument()
  }, 15_000)

  it('routes note clicks to the PDF viewer and PDF clicks back to the note block without window-level scrolling', async () => {
    const scrollIntoView = vi.fn()
    window.HTMLElement.prototype.scrollIntoView = scrollIntoView
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await user.click(await screen.findByText('# Paper markdown'))
    await settleLazyContent()
    expect(screen.getByTestId('sidebar-pdf-viewer')).toHaveAttribute('data-jump-page', '1')
    await user.click(screen.getByTestId('sidebar-pdf-viewer'))

    await waitFor(() => {
      expect(scrollIntoView).not.toHaveBeenCalled()
    })
  })

  describe('click-to-translate', () => {
    type Reply = { translations: Record<string, string>; failures?: Record<string, string> }
    let pending: Array<{ resolve: (reply: Reply) => void; reject: (error: Error) => void }>

    beforeEach(() => {
      pending = []
      mockGeneratePaperReaderTranslations.mockImplementation(
        () =>
          new Promise<Reply>((resolve, reject) => {
            pending.push({ resolve, reject })
          }),
      )
    })

    const openPaper = async () => {
      renderPaperReader()
      const paragraph = await screen.findByText('Linked paper paragraph')
      await screen.findByRole('button', { name: 'label p1-b1' })
      return paragraph
    }

    const drag = (element: Element) => {
      selectElementText(element)
      fireEvent.mouseDown(element, { clientX: 10, clientY: 10 })
      fireEvent.mouseUp(element, { clientX: 90, clientY: 10 })
      fireEvent.click(element, { clientX: 90, clientY: 10 })
    }

    it('shows progress at once and sends one request for repeated clicks on the paragraph and its label', async () => {
      const paragraph = await openPaper()

      fireEvent.click(paragraph)
      expect(screen.getByTestId('active-translation-p1-b1')).toBeInTheDocument()
      fireEvent.click(paragraph)
      fireEvent.click(screen.getByRole('button', { name: 'label p1-b1' }))

      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(1)
      await act(async () => pending[0].resolve({ translations: { 'p1-b1': '段落译文' } }))
      expect(screen.getByTestId('mock-translation')).toHaveTextContent('段落译文')
      expect(screen.queryByTestId('active-translation-p1-b1')).toBeNull()
      expect(screen.queryByRole('button', { name: 'label p1-b1' })).toBeNull()
    })

    it('marks a failed block, names the reason and translates again from the label', async () => {
      await openPaper()
      fireEvent.click(screen.getByRole('button', { name: 'label p1-b1' }))

      await act(async () => pending[0].reject(new Error('provider down')))
      expect(screen.getByRole('alert')).toHaveTextContent('network failure: provider down.')
      expect(screen.getByTestId('failed-translation-p1-b1')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'label p1-b1' }))
      expect(screen.queryByTestId('failed-translation-p1-b1')).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(2)
    })

    it('shows a rejected reply reason at the block without repeating it at the top', async () => {
      await openPaper()
      fireEvent.click(screen.getByRole('button', { name: 'label p1-b1' }))

      await act(async () =>
        pending[0].resolve({
          translations: {},
          failures: { 'p1-b1': 'Translation model refused to translate' },
        }),
      )
      expect(screen.getByTestId('failed-translation-p1-b1')).toHaveTextContent('Translation model refused to translate')
      expect(screen.queryByRole('alert')).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'label p1-b1' }))
      expect(screen.queryByTestId('failed-translation-p1-b1')).toBeNull()
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(2)
    })

    it('shows a retranslation rejection reason only beside the old translation', async () => {
      mockGetPaperReaderTranslations.mockResolvedValueOnce({
        translations: { 'p1-b1': '已缓存的论文段落译文' },
      })
      mockRetranslatePaperReaderBlock.mockRejectedValueOnce(
        new ApiError('Translation model refused to translate', 502, 'Bad Gateway', {
          code: 'translation_rejected',
          message: 'Translation model refused to translate',
        }),
      )
      const user = userEvent.setup()
      renderPaperReader()
      expect(await screen.findByTestId('mock-translation')).toHaveTextContent('已缓存的论文段落译文')

      await user.click(getButton(document.body, /Retranslate block/))

      expect(await screen.findByTestId('failed-translation-p1-b1')).toHaveTextContent(
        'Translation model refused to translate',
      )
      expect(screen.getByTestId('mock-translation')).toHaveTextContent('已缓存的论文段落译文')
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('opens in the plain selection state when the reader removed the Translate tool', async () => {
      resetToolbarPreferencesStore('alice')
      window.localStorage.setItem(
        toolbarPreferencesStorageKey('alice'),
        JSON.stringify({ version: 1, top: ['select', 'translate-selection'], floating: [], hidden: ['translate-selection'] }),
      )
      renderPaperReader()

      await screen.findByTestId('markdown-renderer')
      const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
      expect(within(tools).queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()
      expect(
        within(tools).queryAllByRole('button').filter((button) => button.getAttribute('aria-pressed') === 'true'),
      ).toHaveLength(0)
      expect(screen.queryByRole('button', { name: 'label p1-b1' })).toBeNull()
    })

    it('keeps a drag selection for the floating bar while Translate is the tool', async () => {
      const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
      const paragraph = await openPaper()

      drag(paragraph)

      expect(await screen.findByRole('toolbar', { name: 'Selection toolbar' })).toBeInTheDocument()
      expect(mockGeneratePaperReaderTranslations).not.toHaveBeenCalled()
      restoreRangeRect()
    })

    it('applies a drag to the selected text only, without running the tool on the whole block', async () => {
      const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
      const paragraph = await openPaper()
      const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
      fireEvent.click(within(tools).getByRole('button', { name: 'Highlight' }))
      const textNode = paragraph.firstChild!
      const range = document.createRange()
      range.setStart(textNode, 0)
      range.setEnd(textNode, 6)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)

      fireEvent.mouseDown(paragraph, { clientX: 10, clientY: 10 })
      fireEvent.mouseUp(paragraph, { clientX: 60, clientY: 10 })
      fireEvent.click(paragraph, { clientX: 60, clientY: 10 })

      expect(savedLensWorkspace().annotations).toEqual([expect.objectContaining({ selectedText: 'Linked' })])
      restoreRangeRect()
    })

    it('hides and shows translations without another request and remembers the choice', async () => {
      mockGetPaperReaderTranslations.mockResolvedValue({ translations: { 'p1-b1': '已缓存译文' } })
      const user = userEvent.setup()
      const first = renderPaperReader()
      await screen.findByTestId('mock-translation')

      await user.click(getTranslationMenuItem('Hide translation'))

      const surface = screen.getByTestId('markdown-renderer').parentElement!
      expect(surface).toHaveAttribute('data-translations', 'hidden')
      expect(screen.getByTestId('mock-translation')).toHaveTextContent('已缓存译文')
      first.unmount()
      renderPaperReader()
      expect(await findTranslationMenuItem('Show translation')).toBeInTheDocument()
      await user.click(await findTranslationMenuItem('Show translation'))
      expect(screen.getByTestId('markdown-renderer').parentElement).toHaveAttribute('data-translations', 'shown')
      expect(mockGeneratePaperReaderTranslations).not.toHaveBeenCalled()
    })

    it('shows progress while a full-text run prepares, starts it once and lets Stop cancel it', async () => {
      await openPaper()
      let release: (value: { translations: Record<string, string> }) => void = () => undefined
      mockGetPaperReaderTranslations.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve
          }),
      )
      const fullText = getTranslationMenuItem('Full-text translation')
      const reads = mockGetPaperReaderTranslations.mock.calls.length

      act(() => {
        fireEvent.click(fullText)
        fireEvent.click(fullText)
      })
      expect(mockGetPaperReaderTranslations).toHaveBeenCalledTimes(reads + 1)
      const translateButton = getButton(document.body, 'Translate')
      expect(translateButton).toHaveAttribute('data-translation-state', 'running')
      expect(translateButton).toHaveAttribute('data-translation-progress', '0/2')
      fireEvent.click(getTranslationMenuItem('Stop translation'))
      await act(async () => release({ translations: {} }))

      expect(mockGeneratePaperReaderTranslations).not.toHaveBeenCalled()
      expect(getTranslationMenuItem('Full-text translation')).toBeInTheDocument()
    })
  })

  describe('paper title row', () => {
    it('renders one band with a screen-reader title, shared tools and direct title actions', async () => {
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      const row = screen.getByTestId('paper-reader-markdown-statusbar')
      expect(row).toHaveClass('h-11')
      expect(row).toHaveAttribute('data-panel-header')
      expect(screen.getByRole('heading', { level: 1, name: 'A Review on Large Language Models' })).toHaveClass('sr-only')
      expect(screen.queryByText('paper.md')).not.toBeInTheDocument()
      expect(screen.queryByTestId('paper-toolbar-row')).not.toBeInTheDocument()
      const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
      expect(within(tools).queryByRole('button', { name: 'Translate' })).not.toBeInTheDocument()
      expect(getButton(tools, 'Highlight')).toBeInTheDocument()
      expect(getButton(row, 'Search')).toBeInTheDocument()
      expect(getButton(row, 'Font size')).toBeInTheDocument()
      expect(getButton(row, 'Download paper')).toBeInTheDocument()
      expect(getButton(row, 'More actions')).toBeInTheDocument()
      const translate = getButton(row, 'Translate')
      expect(translate).toHaveAttribute('aria-pressed', 'true')
      await user.click(translate)
      expect(translate).toHaveAttribute('aria-pressed', 'false')
      expect(openTranslationMenu()).toBeVisible()
    })

    it('lists every translation action in the single translation menu', async () => {
      mockGetPaperReaderTranslations.mockResolvedValue({ translations: { 'p1-b1': '已缓存译文' } })
      renderPaperReader()
      await screen.findByTestId('mock-translation')

      const menu = openTranslationMenu()
      expect(menuItem(menu, 'Translate on click')).toHaveAttribute('aria-checked', 'true')
      expect(menuItem(menu, 'Continue translation')).toHaveTextContent('1/2')
      expect(menuItem(menu, 'Hide translation')).toBeInTheDocument()
      expect(menuItem(menu, 'Translation model')).toBeInTheDocument()
      expect(menuItem(menu, 'Translation settings…')).toBeInTheDocument()
      expect(menuItem(menu, 'Delete translation')).toBeEnabled()
    })

    it('opens translation settings from the translation menu', async () => {
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      await user.click(getTranslationMenuItem('Translation settings…'))
      expect(mockNavigate).toHaveBeenCalledWith('/setting?section=reading#translation')
    })

    it('disables translation controls when no paper is open', async () => {
      mockListPaperReaderDocuments.mockResolvedValue([])
      renderPaperReader()
      const row = await screen.findByTestId('paper-reader-markdown-statusbar')
      await waitFor(() => expect(getButton(row, 'Translate')).toBeDisabled())
      expect(getButton(row, 'Translation menu')).toBeDisabled()
      expect(screen.getByRole('heading', { level: 1, name: 'Paper Reader' })).toBeInTheDocument()
    })

    it('disables translation while the selected paper is still parsing', async () => {
      mockGetTaskStatus.mockImplementation(() => new Promise(() => undefined))
      mockListPaperReaderDocuments.mockResolvedValue([
        {
          task_id: 'task-paper',
          file_name: 'paper.md',
          display_name: 'Parsing Paper',
          mtime: 1,
          created_at: '',
          parse_status: 'parsing',
          parse_task_id: 'parse-task',
        },
      ])
      renderPaperReader()
      await screen.findByTestId('paper-reader-markdown-statusbar')
      await waitFor(() => expect(getButton(document.body, 'Translate')).toBeDisabled())
      expect(getTranslationMenuItem('Full-text translation')).toBeDisabled()
      expect(getTranslationMenuItem('Translate on click')).toBeDisabled()
    })

    it('disables translation when the paper has no translatable blocks', async () => {
      mockGetPaperReaderMineruLayout.mockResolvedValue({
        pages: [
          {
            pageIndex: 0,
            width: 100,
            height: 100,
            blocks: [
              {
                id: 'p1-fig',
                pageIndex: 0,
                type: 'image',
                bbox: [0, 0, 10, 10],
                text: 'Figure',
                imagePath: '/figure.png',
                isTranslatableText: false,
              },
            ],
          },
        ],
        source_file: null,
      })
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await waitFor(() => expect(getButton(document.body, 'Translate')).toBeDisabled())
      expect(getTranslationMenuItem('Full-text translation')).toBeDisabled()
      expect(getTranslationMenuItem('Translate on click')).toBeDisabled()
    })

    it('shows why translation needs a model and offers Retry in the menu', async () => {
      mockSelectedModels = []
      mockExtraChatModels = []
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      expect(getTranslationMenuItem('Full-text translation')).toBeDisabled()
      expect(getTranslationMenuItem('Translate on click')).toBeEnabled()
      fireEvent.click(screen.getByRole('button', { name: 'label p1-b1' }))

      await waitFor(() =>
        expect(getButton(document.body, 'Translate')).toHaveAttribute('data-translation-state', 'failed'),
      )
      const menu = openTranslationMenu()
      expect(menuItem(menu, 'Choose a model to translate.')).toBeDisabled()
      expect(menuItem(menu, 'Retry')).toBeEnabled()
    })

    it('shows progress on the translation button and n/m in its menu while running', async () => {
      mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      await user.click(await findTranslationMenuItem('Full-text translation'))
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled())

      const translate = getButton(document.body, 'Translate')
      expect(translate).toHaveAttribute('data-translation-state', 'running')
      expect(translate).toHaveAttribute('data-translation-progress', '0/2')
      expect(translate).toHaveTextContent('0%')
      const menu = openTranslationMenu()
      const stop = menuItem(menu, 'Stop translation')
      expect(stop).toHaveTextContent('0/2')
      await user.click(stop!)
      await waitFor(() => expect(getButton(document.body, 'Translate')).not.toHaveAttribute('data-translation-state'))
    })

    it('shows the failure reason and retries missing blocks from the menu', async () => {
      let failed = false
      mockGeneratePaperReaderTranslations.mockImplementation(
        (_taskId: string, request: { blocks: Array<{ id: string }> }) => {
          if (request.blocks[0].id === 'p1-b1') return Promise.resolve({ translations: { 'p1-b1': '第一段译文' } })
          if (!failed) {
            failed = true
            return Promise.resolve({
              translations: {},
              failures: { 'p1-b2': 'Translation model refused to translate' },
            })
          }
          return Promise.resolve({ translations: { 'p1-b2': '第二段译文' } })
        },
      )
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      await user.click(await findTranslationMenuItem('Full-text translation'))
      expect(await screen.findByTestId('failed-translation-p1-b2')).toHaveTextContent(
        'Translation model refused to translate',
      )
      await waitFor(() =>
        expect(getButton(document.body, 'Translate')).toHaveAttribute('data-translation-state', 'failed'),
      )
      const menu = openTranslationMenu()
      expect(menuItem(menu, /Translation model refused to translate/)).toBeDisabled()
      await user.click(requireMenuItem(menu, 'Retry'))
      expect(await screen.findByTestId('mock-translation-2')).toHaveTextContent('第二段译文')
      await waitFor(() => expect(screen.queryByTestId('failed-translation-p1-b2')).toBeNull())
    })

    it('opens the translation menu and model submenu with the keyboard', async () => {
      mockSelectedModels = ['gpt-4o-mini', 'second-model']
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      const trigger = getButton(document.body, 'Translation menu')
      trigger.focus()
      await user.keyboard('{ArrowDown}')
      const menu = await screen.findByRole('menu', { name: 'Translation menu' })
      expect(menu).toBeVisible()
      const modelItem = requireMenuItem(menu, 'Translation model')
      modelItem.focus()
      await user.keyboard('{ArrowRight}')
      const submenu = await screen.findByRole('menu', { name: 'Translation model' })
      expect(within(submenu).getByRole('menuitemradio', { name: 'second-model · OpenAI' })).toBeInTheDocument()
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('menu', { name: 'Translation model' })).not.toBeInTheDocument()
      expect(screen.getByRole('menu', { name: 'Translation menu' })).toBeVisible()
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('menu', { name: 'Translation menu' })).not.toBeInTheDocument()
      expect(trigger).toHaveFocus()
    })

    it('switches to an available translation model before translating a clicked block', async () => {
      mockSelectedModels = ['gone-model']
      mockChatModelsOverride = [{ id: 'gpt-4o-mini', name: 'gpt-4o-mini', endpoint_id: 'openai' }]
      modelDefaultsState.current = {
        defaults: {
          translation: {
            endpoint_id: 'openai',
            model: 'gone-model',
            thinking: '',
            source: 'saved',
            invalidated: null,
          },
        },
        loading: false,
        error: null,
        savingPurpose: null,
        refreshDefaults: vi.fn(),
        saveDefault: vi.fn(),
      }
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByRole('button', { name: 'label p1-b1' })
      expect(await findTranslationMenuItem('Translation model')).toBeInTheDocument()
      await user.click(getTranslationMenuItem('Translation model'))
      await user.keyboard('{ArrowRight}')
      const submenu = await screen.findByRole('menu', { name: 'Translation model' })
      await user.click(requireMenuItem(submenu, 'gpt-4o-mini · OpenAI'))
      await waitFor(() => expect(getButton(document.body, 'Translate')).toBeEnabled())

      fireEvent.click(screen.getByRole('button', { name: 'label p1-b1' }))

      await waitFor(() => {
        expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledWith(
          'task-paper',
          expect.objectContaining({ model: 'gpt-4o-mini', provider: 'openai' }),
          { signal: expect.any(AbortSignal) },
        )
      })
    })

    it('keeps an Agent default distinct from an endpoint offering the same translation model', async () => {
      mockAdditionalCatalogSources = [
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
          models: [{ id: 'gpt-4o-mini', label: 'gpt-4o-mini', thinking_options: [], blocked: {} }],
        },
      ]
      modelDefaultsState.current = {
        defaults: {
          translation: { endpoint_id: 'agent:codex', model: 'gpt-4o-mini', source: 'saved', invalidated: null },
        },
        loading: false,
        error: null,
        savingPurpose: null,
        refreshDefaults: vi.fn(),
        saveDefault: vi.fn(),
      }
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      const modelItem = getTranslationMenuItem('Translation model')
      modelItem.focus()
      await user.keyboard('{ArrowRight}')
      const submenu = await screen.findByRole('menu', { name: 'Translation model' })
      expect(modelItem).toHaveTextContent('gpt-4o-mini')
      expect(requireMenuItem(submenu, 'gpt-4o-mini · Codex')).toHaveAttribute('aria-checked', 'true')
      const option = requireMenuItem(submenu, 'gpt-4o-mini · OpenAI')
      expect(option).toHaveAttribute('aria-checked', 'false')
      await user.click(option)
      fireEvent.click(screen.getByRole('button', { name: 'label p1-b1' }))
      await waitFor(() => {
        expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledWith(
          'task-paper',
          expect.objectContaining({ model: 'gpt-4o-mini', provider: 'openai' }),
          { signal: expect.any(AbortSignal) },
        )
      })
    })

    it('names a disabled endpoint in the translation model menu', async () => {
      mockEndpoints = [{ endpoint_id: 'openai', display_name: 'OpenAI', enabled: false }]
      modelDefaultsState.current = {
        defaults: {
          translation: { endpoint_id: 'openai', model: 'gpt-4o-mini', source: 'saved', invalidated: null },
        },
        loading: false,
        error: null,
        savingPurpose: null,
        refreshDefaults: vi.fn(),
        saveDefault: vi.fn(),
      }
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      const menu = openTranslationMenu()
      const modelItem = requireMenuItem(menu, 'Translation model')
      expect(modelItem).toHaveTextContent('Source disabled')
      modelItem.focus()
      await user.keyboard('{ArrowRight}')
      const submenu = await screen.findByRole('menu', { name: 'Translation model' })
      const unavailable = menuItem(submenu, /Source disabled/)
      expect(unavailable).toHaveTextContent('Choose another model.')
      expect(unavailable).toBeDisabled()
    })

    it('offers Retry in the translation model menu when the model list fails to load', async () => {
      mockCatalogStatus = 'failed'
      mockCatalogError = 'Failed to load model catalog.'
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      const menu = openTranslationMenu()
      const modelItem = requireMenuItem(menu, 'Translation model')
      modelItem.focus()
      await user.keyboard('{ArrowRight}')
      const submenu = await screen.findByRole('menu', { name: 'Translation model' })
      expect(menuItem(submenu, /Failed to load model catalog/)).toBeInTheDocument()
      await user.click(requireMenuItem(submenu, 'Retry'))
      expect(mockRefreshCatalog).toHaveBeenCalledTimes(1)
    })

    it('marks the translation model as default after saving it', async () => {
      mockSelectedModels = ['gpt-4o-mini', 'second-model']
      const saveDefault = vi.fn(async (_purpose: string, provider: string, model: string, _thinking?: string) => {
        const current = modelDefaultsState.current
        if (!current) return false
        modelDefaultsState.current = {
          ...current,
          defaults: {
            translation: { endpoint_id: provider, model, thinking: '', source: 'saved', invalidated: null },
          },
        }
        return true
      })
      modelDefaultsState.current = {
        defaults: {
          translation: {
            endpoint_id: 'openai',
            model: 'gpt-4o-mini',
            thinking: '',
            source: 'fallback',
            invalidated: null,
          },
        },
        loading: false,
        error: null,
        savingPurpose: null,
        refreshDefaults: vi.fn(),
        saveDefault,
      }
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      const menu = openTranslationMenu()
      const modelItem = requireMenuItem(menu, 'Translation model')
      modelItem.focus()
      await user.keyboard('{ArrowRight}')
      const submenu = await screen.findByRole('menu', { name: 'Translation model' })
      await user.click(requireMenuItem(submenu, 'Set as default'))

      await waitFor(() =>
        expect(saveDefault).toHaveBeenCalledWith('translation', 'openai', 'gpt-4o-mini', ''),
      )
      await waitFor(() => {
        const option = menuItem(
          screen.getByRole('menu', { name: 'Translation model' }),
          'gpt-4o-mini · OpenAI',
        )
        expect(option).toHaveTextContent('Default')
      })
      expect(screen.getByRole('menu', { name: 'Translation model' })).toBeVisible()
    })

    it('explains a failed default save and keeps the menu open', async () => {
      mockSelectedModels = ['gpt-4o-mini']
      const saveDefault = vi.fn(async () => {
        const current = modelDefaultsState.current
        if (current) modelDefaultsState.current = { ...current, error: 'Storage is full' }
        return false
      })
      modelDefaultsState.current = {
        defaults: {
          translation: {
            endpoint_id: 'openai',
            model: 'gpt-4o-mini',
            thinking: '',
            source: 'fallback',
            invalidated: null,
          },
        },
        loading: false,
        error: null,
        savingPurpose: null,
        refreshDefaults: vi.fn(),
        saveDefault,
      }
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      const menu = openTranslationMenu()
      const modelItem = requireMenuItem(menu, 'Translation model')
      modelItem.focus()
      await user.keyboard('{ArrowRight}')
      const submenu = await screen.findByRole('menu', { name: 'Translation model' })
      await user.click(requireMenuItem(submenu, 'Set as default'))

      await waitFor(() => expect(saveDefault).toHaveBeenCalled())
      await waitFor(() => {
        const currentSubmenu = screen.getByRole('menu', { name: 'Translation model' })
        expect(menuItem(currentSubmenu, /Storage is full/)).toBeTruthy()
      })
      expect(screen.getByRole('menu', { name: 'Translation model' })).toBeVisible()
      expect(screen.getByRole('menu', { name: 'Translation menu' })).toBeVisible()
    })

    it('keeps translation progress with its own paper when switching papers', async () => {
      mockListPaperReaderDocuments.mockResolvedValue([
        { task_id: 'task-paper', file_name: 'paper.md', display_name: 'First paper', mtime: 2, created_at: '' },
        { task_id: 'task-other', file_name: 'other.md', display_name: 'Other paper', mtime: 1, created_at: '' },
      ])
      mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      await user.click(await findTranslationMenuItem('Full-text translation'))
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled())
      expect(getButton(document.body, 'Translate')).toHaveAttribute('data-translation-state', 'running')

      await user.click(screen.getByRole('button', { name: 'Other paper' }))
      await waitFor(() =>
        expect(screen.getByRole('heading', { level: 1, name: 'Other paper' })).toBeInTheDocument(),
      )
      await waitFor(() =>
        expect(getButton(document.body, 'Translate')).not.toHaveAttribute('data-translation-state'),
      )
      expect(queryTranslationMenuItem('Stop translation')).not.toBeInTheDocument()

      await showDesktopPanel(user, 'files')
      await user.click(screen.getByRole('button', { name: 'First paper' }))
      await waitFor(() => expect(getButton(document.body, 'Translate')).toHaveAttribute('data-translation-state', 'running'))
      expect(getButton(document.body, 'Translate')).toHaveAttribute('data-translation-progress', '0/2')
      expect(getTranslationMenuItem('Stop translation')).toBeInTheDocument()
    })
  })

  it('triggers registry tool shortcuts on the reading surface and ignores inputs and modifiers', async () => {
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
    const highlight = getButton(tools, 'Highlight')
    const translate = getButton(document.body, 'Translate')

    fireEvent.keyDown(document.body, { key: 'h' })
    expect(highlight).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Filter and search' }))
    fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Search paper titles' }), { key: 't' })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(translate).toHaveAttribute('aria-pressed', 'false')
    fireEvent.keyDown(document.body, { key: 't', ctrlKey: true })
    fireEvent.keyDown(document.body, { key: 't', metaKey: true })
    fireEvent.keyDown(document.body, { key: 't', altKey: true })
    fireEvent.keyDown(document.body, { key: 't', shiftKey: true })
    expect(translate).toHaveAttribute('aria-pressed', 'false')
    fireEvent.keyDown(document.body, { key: 't' })
    expect(translate).toHaveAttribute('aria-pressed', 'true')
    expect(highlight).toHaveAttribute('aria-pressed', 'false')
  })

  it('applies the top Highlight tool color to a drag selection and returns to the plain selection state on Escape', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
    renderPaperReader()

    const paragraph = await screen.findByText('Linked paper paragraph')
    const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
    const highlightTool = getButton(tools, 'Highlight')
    fireEvent.click(highlightTool)
    expect(highlightTool).toHaveAttribute('aria-pressed', 'true')
    expect(within(tools).queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()
    const eraser = getButton(document.body, 'Eraser')
    expect(eraser).toHaveAttribute('aria-pressed', 'false')

    selectElementText(paragraph)
    fireEvent.mouseUp(paragraph)

    expect(savedLensWorkspace().annotations).toEqual([
      expect.objectContaining({ color: 'yellow', selectedText: 'Linked paper paragraph' }),
    ])
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(highlightTool).toHaveAttribute('aria-pressed', 'false')
    expect(within(tools).queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()

    restoreRangeRect()
  })

  it('shows the shared floating selection toolbar with palette, actions and eraser', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
    const user = userEvent.setup()

    renderPaperReader()

    const paragraph = await screen.findByText('Linked paper paragraph')
    selectElementText(paragraph)
    fireEvent.mouseUp(paragraph)

    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    expect(getButton(toolbar, 'Translate passage')).toBeInTheDocument()
    expect(getButton(toolbar, 'Annotate')).toBeInTheDocument()
    expect(getButton(toolbar, 'Add to Chat')).toBeInTheDocument()
    expect(getButton(toolbar, 'Copy')).toBeInTheDocument()
    expect(screen.queryByTestId('mock-quoted-context-popup')).not.toBeInTheDocument()
    expect(screen.queryByTestId('paper-reader-selection-note-popover')).not.toBeInTheDocument()

    const palette = within(toolbar).getByRole('group', { name: 'Highlight colors' })
    expect(getButton(palette, 'Highlight')).toBeInTheDocument()
    for (const color of ['Yellow', 'Green', 'Blue', 'Pink', 'Purple']) {
      expect(getButton(palette, `${color} highlight`)).toBeInTheDocument()
    }
    expect(getButton(palette, 'Eraser')).toBeInTheDocument()
    expect(getButton(palette, 'Yellow highlight')).toHaveAttribute('aria-pressed', 'true')

    await user.click(getButton(palette, 'Green highlight'))
    expect(savedLensWorkspace().annotations).toEqual([
      expect.objectContaining({ color: 'green', selectedText: 'Linked paper paragraph' }),
    ])

    restoreRangeRect()
  })

  it('floats the selection toolbar above the final selected line in a fixed viewport layer', async () => {
    const restoreRangeRect = mockRangeRects(() => [
      createDomRect(100, 120, 100, 500),
      createDomRect(124, 144, 100, 280),
    ])

    renderPaperReader()

    const paragraph = await screen.findByText('Linked paper paragraph')
    selectElementText(paragraph)
    fireEvent.mouseUp(paragraph)

    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    expect(toolbar).toHaveStyle({ position: 'fixed' })
    expect(toolbar.getAttribute('style')).toMatch(/top: \d+px/)
    expect(toolbar.getAttribute('style')).toMatch(/left: \d+px/)

    restoreRangeRect()
  })

  it('persists one highlight per selection and switches or toggles its color', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
    const user = userEvent.setup()

    renderPaperReader()

    const paragraph = await screen.findByText('Linked paper paragraph')
    const chooseHighlight = async (color: string) => {
      selectElementText(paragraph)
      fireEvent.mouseUp(paragraph)
      const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
      await user.click(getButton(toolbar, `${color} highlight`))
    }

    await chooseHighlight('Yellow')
    expect(savedLensWorkspace().annotations).toEqual([
      expect.objectContaining({ color: 'yellow', selectedText: 'Linked paper paragraph' }),
    ])

    await chooseHighlight('Blue')
    expect(savedLensWorkspace().annotations).toEqual([
      expect.objectContaining({ color: 'blue', selectedText: 'Linked paper paragraph' }),
    ])

    await chooseHighlight('Blue')
    expect(savedLensWorkspace().annotations).toEqual([])

    restoreRangeRect()
  })

  it('toggles and switches only the selected portion of an overlapping highlight', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
    const user = userEvent.setup()

    renderPaperReader()

    const paragraph = await screen.findByText('Linked paper paragraph')
    const textNode = paragraph.firstChild!
    const chooseRangeHighlight = async (start: number, end: number, color: string) => {
      const range = document.createRange()
      range.setStart(textNode, start)
      range.setEnd(textNode, end)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      fireEvent.mouseUp(paragraph)
      const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
      await user.click(getButton(toolbar, `${color} highlight`))
    }

    await chooseRangeHighlight(0, textNode.textContent?.length ?? 0, 'Yellow')
    await chooseRangeHighlight(7, 12, 'Yellow')

    let saved = savedLensWorkspace()
    expect(saved.annotations).toHaveLength(2)
    expect(saved.annotations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ color: 'yellow', selectedText: 'Linked' }),
        expect.objectContaining({ color: 'yellow', selectedText: 'paragraph' }),
      ]),
    )

    await chooseRangeHighlight(7, 12, 'Blue')
    saved = savedLensWorkspace()
    expect(saved.annotations).toHaveLength(3)
    expect(saved.annotations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ color: 'yellow', selectedText: 'Linked' }),
        expect.objectContaining({ color: 'blue', selectedText: 'paper' }),
        expect.objectContaining({ color: 'yellow', selectedText: 'paragraph' }),
      ]),
    )

    await chooseRangeHighlight(7, 12, 'Green')
    saved = savedLensWorkspace()
    expect(saved.annotations).toHaveLength(3)
    expect(saved.annotations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ color: 'yellow', selectedText: 'Linked' }),
        expect.objectContaining({ color: 'green', selectedText: 'paper' }),
        expect.objectContaining({ color: 'yellow', selectedText: 'paragraph' }),
      ]),
    )

    restoreRangeRect()
  })

  it('lists highlight-only annotations as notes with their selected content and color', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
    const user = userEvent.setup()

    renderPaperReader()

    const paragraph = await screen.findByText('Linked paper paragraph')
    selectElementText(paragraph)
    fireEvent.mouseUp(paragraph)
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    await user.click(getButton(toolbar, 'Green highlight'))
    await showDesktopPanel(user, 'notes')

    const notesPanel = screen.getByTestId('paper-reader-notes-panel')
    const card = within(notesPanel).getByTestId('paper-reader-selection-annotation')
    expect(within(card).getByText('Linked paper paragraph')).toBeInTheDocument()
    expect(card).toHaveClass('highlight-green')
    await user.click(getButton(card, 'Locate selection note'))
    await waitFor(() => {
      expect(within(screen.getByTestId('markdown-renderer')).getByText('Linked paper paragraph')).toHaveClass(
        'mineru-block-clicked',
      )
    })

    restoreRangeRect()
  })

  describe('highlights in the rendered paper', () => {
    let registry: ReturnType<typeof stubHighlightRegistry>
    let restoreRangeRect: () => void

    beforeEach(() => {
      registry = stubHighlightRegistry()
      restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
    })

    afterEach(() => {
      unmountPaperReader()
      registry.restore()
      restoreRangeRect()
    })

    function select(from: Node, fromOffset: number, to: Node, toOffset: number): void {
      const range = document.createRange()
      range.setStart(from, fromOffset)
      range.setEnd(to, toOffset)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
      fireEvent.mouseUp(to.parentElement!)
    }

    const paragraphs = async () => [
      await screen.findByText('Linked paper paragraph', { selector: 'p' }),
      await screen.findByText('Second paper paragraph', { selector: 'p' }),
    ]

    function seedAnnotations(...annotations: Array<Record<string, unknown>>): void {
      lensServer.set('task-paper', {
        version: 1,
        workspace: {
          notes: {},
          board: [],
          handoff: { tags: [], remarks: '' },
          annotations: annotations.map((annotation, index) => ({
            id: `saved-${index + 1}`,
            blockIds: ['p1-b1'],
            selectedText: `saved passage ${index + 1}`,
            selectedHtml: `<p>saved passage ${index + 1}</p>`,
            noteText: '',
            color: 'yellow',
            createdAt: index + 1,
            ...annotation,
          })),
        },
      })
    }

    async function openNotesPanel(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
      await showDesktopPanel(user, 'notes')
      return screen.findByTestId('paper-reader-notes-panel')
    }

    it('restores a highlight across blocks to the same text after remount', async () => {
      const user = userEvent.setup()
      const firstRender = renderPaperReader()
      const [first, second] = await paragraphs()
      select(first.firstChild!, 7, second.firstChild!, 6)
      const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
      await user.click(getButton(toolbar, 'Yellow highlight'))

      await waitFor(() => expect(registry.painted('yellow')).toEqual(['paper paragraphSecond']))
      expect(savedLensWorkspace().annotations[0].anchor).toEqual({
        start: { blockId: 'p1-b1', part: 'source', offset: 7, text: 'paper paragraph' },
        end: { blockId: 'p1-b2', part: 'source', offset: 6, text: 'Second' },
      })
      firstRender.unmount()
      expect(registry.painted('yellow')).toBeUndefined()

      renderPaperReader()
      await waitFor(() => expect(registry.painted('yellow')).toEqual(['paper paragraphSecond']))
    })

    it('keeps highlights in place when a translation and a note box appear', async () => {
      rendererState.inlineTranslations = true
      mockGetPaperReaderTranslations.mockResolvedValue({ translations: { 'p1-b1': '第一段论文译文内容' } })
      seedAnnotations(
        { anchor: anchorIn('p1-b2', 'Second paper paragraph', { from: 7 }), blockIds: ['p1-b2'] },
        { anchor: anchorIn('p1-b1', '第一段论文译文内容', { part: 'translation', from: 3, to: 5 }), color: 'blue' },
      )
      const user = userEvent.setup()
      renderPaperReader()
      const [first, second] = await paragraphs()
      const expectInPlace = () =>
        waitFor(() => {
          expect(registry.painted('yellow')).toEqual(['paper paragraph'])
          expect(registry.painted('blue')).toEqual(['论文'])
        })
      await expectInPlace()

      const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
      await user.click(within(tools).getByRole('button', { name: 'Annotate' }))
      for (const [paragraph, blockId] of [[first, 'p1-b1'], [second, 'p1-b2']] as const) {
        window.getSelection()?.removeAllRanges()
        fireEvent.click(paragraph)
        const popover = await screen.findByTestId('paper-reader-selection-note-popover')
        await user.type(within(popover).getByRole('textbox', { name: 'Selection note' }), 'pinned')
        await user.click(within(popover).getByRole('button', { name: 'Pin' }))
        await screen.findByTestId(`mock-board-${blockId}`)
      }
      await expectInPlace()

      await user.click(getTranslationMenuItem('Continue translation'))
      await screen.findByText('第二段论文译文')
      await expectInPlace()
    })

    it('paints around a pin badge that appears inside a highlight across blocks', async () => {
      const anchor = {
        start: anchorIn('p1-b1', 'Linked paper paragraph', { from: 7 }).start,
        end: anchorIn('p1-b2', 'Second paper paragraph', { to: 6 }).end,
      }
      seedAnnotations({ anchor, blockIds: ['p1-b1', 'p1-b2'] })
      const user = userEvent.setup()
      renderPaperReader()
      const [first] = await paragraphs()
      await waitFor(() => expect(registry.painted('yellow')).toEqual(['paper paragraphSecond']))

      const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
      await user.click(within(tools).getByRole('button', { name: 'Annotate' }))
      fireEvent.click(first)
      const popover = await screen.findByTestId('paper-reader-selection-note-popover')
      await user.type(within(popover).getByRole('textbox', { name: 'Selection note' }), 'pinned')
      await user.click(within(popover).getByRole('button', { name: 'Pin' }))
      await screen.findByTestId('mock-board-p1-b1')
      await waitFor(() => expect(registry.painted('yellow')).toEqual(['paper paragraph', 'Second']))
      expect(savedLensWorkspace().annotations[0].anchor).toEqual(anchor)
    })

    it('marks annotations whose text changed as lost, leaves them unpainted and deletes them on request', async () => {
      seedAnnotations(
        { anchor: anchorIn('p1-b1', 'Text of an earlier parse result') },
        { anchor: anchorIn('p1-b1', 'Linked paper paragraph', { to: 6 }) },
        { anchor: null },
      )
      const user = userEvent.setup()
      renderPaperReader()
      await waitFor(() => expect(registry.painted('yellow')).toEqual(['Linked']))

      const panel = await openNotesPanel(user)
      const cards = within(panel).getAllByTestId('paper-reader-selection-annotation')
      expect(cards.map((card) => within(card).queryAllByText('Position lost').length)).toEqual([1, 0, 1])

      await user.click(within(cards[0]).getByRole('button', { name: /^Delete annotation/ }))
      await waitFor(() =>
        expect(savedLensWorkspace().annotations.map(({ id }: { id: string }) => id)).toEqual(['saved-2', 'saved-3']),
      )
      expect(within(panel).getAllByTestId('paper-reader-selection-annotation')).toHaveLength(2)
    })

    it('keeps lost annotations through highlighting and erasing the text now at their place', async () => {
      seedAnnotations({ anchor: anchorIn('p1-b1', 'Text of an earlier parse result') }, { anchor: null })
      const user = userEvent.setup()
      renderPaperReader()
      const [first] = await paragraphs()
      const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
      await user.click(within(tools).getByRole('button', { name: 'Highlight' }))
      const savedTexts = () =>
        savedLensWorkspace().annotations.map(({ selectedText }: { selectedText: string }) => selectedText)

      window.getSelection()?.removeAllRanges()
      fireEvent.click(first)
      await waitFor(() =>
        expect(savedTexts()).toEqual(['saved passage 1', 'saved passage 2', 'Linked paper paragraph']),
      )
      await user.click(screen.getByRole('button', { name: 'Eraser' }))
      fireEvent.click(first)
      await waitFor(() => expect(savedTexts()).toEqual(['saved passage 1', 'saved passage 2']))
    })

    it('starts an empty note on a replaced translation although a lost note has the same offsets', async () => {
      rendererState.inlineTranslations = true
      mockGetPaperReaderTranslations.mockResolvedValue({ translations: { 'p1-b1': '新的论文译文' } })
      seedAnnotations({
        anchor: anchorIn('p1-b1', '旧的论文译文', { part: 'translation' }),
        noteText: 'about the earlier translation',
      })
      const user = userEvent.setup()
      renderPaperReader()
      const translation = await screen.findByText('新的论文译文')
      const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
      await user.click(within(tools).getByRole('button', { name: 'Annotate' }))
      select(translation.firstChild!, 0, translation.firstChild!, 6)

      expect(await screen.findByRole('textbox', { name: 'Selection note' })).toHaveValue('')
    })

    it('calls no annotation lost while the layout is unavailable', async () => {
      mockGetPaperReaderMineruLayout.mockRejectedValue(new Error('offline'))
      seedAnnotations({ anchor: anchorIn('p1-b1', 'Linked paper paragraph') }, { anchor: null })
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      const panel = await openNotesPanel(user)
      const cards = await within(panel).findAllByTestId('paper-reader-selection-annotation')
      expect(cards.map((card) => within(card).queryAllByText('Position lost').length)).toEqual([0, 1])
    })

    it('removes separately highlighted words with one click on the whole paragraph', async () => {
      const user = userEvent.setup()
      renderPaperReader()
      const [first] = await paragraphs()
      const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
      await user.click(within(tools).getByRole('button', { name: 'Highlight' }))
      select(first.firstChild!, 0, first.firstChild!, 6)
      select(first.firstChild!, 7, first.firstChild!, 22)
      await waitFor(() => expect(savedLensWorkspace().annotations).toHaveLength(2))

      window.getSelection()?.removeAllRanges()
      fireEvent.click(first)
      await waitFor(() => expect(savedLensWorkspace().annotations).toEqual([]))
    })

    it('explains that text outside the parse result cannot be annotated, while it can still be quoted', async () => {
      const notice = 'This text is not part of the parse result, so it cannot be annotated.'
      const user = userEvent.setup()
      renderPaperReader()
      const [first] = await paragraphs()
      const outside = document.createElement('p')
      outside.textContent = '圖表說明'
      first.parentElement!.prepend(outside)
      const selectOutside = async () => {
        select(outside.firstChild!, 0, outside.firstChild!, 4)
        return screen.findByRole('toolbar', { name: 'Selection toolbar' })
      }

      await user.click(getButton(await selectOutside(), 'Yellow highlight'))
      expect(screen.getByRole('alert')).toHaveTextContent(notice)

      // The next operation that works clears the notice.
      select(first.firstChild!, 0, first.firstChild!, 6)
      await user.click(getButton(await screen.findByRole('toolbar', { name: 'Selection toolbar' }), 'Green highlight'))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()

      await user.click(getButton(await selectOutside(), 'Annotate'))
      expect(screen.getByRole('alert')).toHaveTextContent(notice)
      expect(screen.queryByTestId('paper-reader-selection-note-popover')).not.toBeInTheDocument()
      expect(savedLensWorkspace().annotations).toEqual([expect.objectContaining({ selectedText: 'Linked' })])

      await user.click(getButton(await selectOutside(), 'Add to Chat'))
      expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-auto-confirm', 'true')
      outside.remove()
    })
  })

  it('opens a draggable note popover only after the Note selection action', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
    const user = userEvent.setup()

    renderPaperReader()

    const paragraph = await screen.findByText('Linked paper paragraph')
    selectElementText(paragraph)
    fireEvent.mouseUp(paragraph)
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    await user.click(getButton(toolbar, 'Annotate'))

    expect(screen.queryByRole('toolbar', { name: 'Selection toolbar' })).not.toBeInTheDocument()
    const popover = screen.getByTestId('paper-reader-selection-note-popover')
    const dragHandle = within(popover).getByLabelText('Drag selection note')
    fireEvent.mouseDown(dragHandle, { clientX: 210, clientY: 140 })
    fireEvent.mouseMove(document, { clientX: 260, clientY: 200 })
    fireEvent.mouseUp(document)

    expect(popover).toHaveStyle({ top: '190px', left: '250px' })

    restoreRangeRect()
  })

  it('saves a selection note as one annotation without overwriting legacy block notes', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
    const user = userEvent.setup()
    const storageKey = getLegacyPaperReaderLensWorkspaceStorageKey('task-paper-paper.md')
    window.localStorage.setItem(storageKey, JSON.stringify({ notes: { 'p1-b1': 'Legacy block note' } }))

    renderPaperReader()

    const paragraph = await screen.findByText('Linked paper paragraph')
    selectElementText(paragraph)
    fireEvent.mouseUp(paragraph)
    await user.click(
      getButton(await screen.findByRole('toolbar', { name: 'Selection toolbar' }), 'Annotate'),
    )
    const popover = screen.getByTestId('paper-reader-selection-note-popover')
    await user.type(within(popover).getByLabelText('Selection note'), 'Selection-specific note')
    await user.click(getButton(popover, 'Save'))

    const saved = savedLensWorkspace()
    expect(saved.notes).toEqual({ 'p1-b1': 'Legacy block note' })
    expect(saved.annotations).toEqual([
      expect.objectContaining({
        blockIds: ['p1-b1'],
        selectedText: 'Linked paper paragraph',
        noteText: 'Selection-specific note',
      }),
    ])

    restoreRangeRect()
  })

  it('stores a cross-block table-cell selection as one annotation', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 140))
    const user = userEvent.setup()
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            { id: 'p1-b1', pageIndex: 0, type: 'text', bbox: [0, 0, 10, 10], text: 'Opening paragraph' },
            { id: 'p1-table', pageIndex: 0, type: 'table', bbox: [0, 10, 10, 20], text: 'Result cell' },
          ],
        },
      ],
      source_file: null,
    })

    renderPaperReader()

    const firstBlock = await screen.findByText('Opening paragraph')
    const tableCell = screen.getByText('Result cell')
    const range = document.createRange()
    range.setStart(firstBlock.firstChild!, 8)
    range.setEnd(tableCell.firstChild!, 6)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    fireEvent.mouseUp(screen.getByTestId('markdown-renderer'))
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    await user.click(getButton(toolbar, 'Annotate'))
    const popover = screen.getByTestId('paper-reader-selection-note-popover')
    await user.type(within(popover).getByLabelText('Selection note'), 'Cross-boundary note')
    await user.click(getButton(popover, 'Save'))

    const saved = savedLensWorkspace()
    expect(saved.annotations).toHaveLength(1)
    expect(saved.annotations[0]).toEqual(
      expect.objectContaining({ blockIds: ['p1-b1', 'p1-table'], noteText: 'Cross-boundary note' }),
    )
    expect(saved.annotations[0].selectedHtml).toContain('<table')

    restoreRangeRect()
  })

  it('maximizes a scrollable selection note card into a compact scrolling modal', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
    const user = userEvent.setup()

    renderPaperReader()

    const paragraph = await screen.findByText('Linked paper paragraph')
    selectElementText(paragraph)
    fireEvent.mouseUp(paragraph)
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    await user.click(getButton(toolbar, 'Purple highlight'))
    await showDesktopPanel(user, 'notes')

    const card = screen.getByTestId('paper-reader-selection-annotation')
    expect(card.querySelector('.paper-reader-selection-preview')).toHaveClass('overflow-y-auto')
    await user.click(getButton(card, 'Maximize selection note'))

    const modal = screen.getByRole('dialog', { name: 'Selection note' })
    expect(modal).toHaveClass('overflow-y-auto')
    expect(within(modal).getByText('Linked paper paragraph')).toBeInTheDocument()
    await user.click(getButton(modal, 'Close selection note preview'))
    expect(screen.queryByRole('dialog', { name: 'Selection note' })).not.toBeInTheDocument()

    restoreRangeRect()
  })

  it('closes the maximized selection note overlay after explaining an image from its preview', async () => {
    const user = userEvent.setup()
    lensServer.set('task-paper', {
      version: 1,
      workspace: {
        notes: {},
        board: [],
        handoff: { tags: [], remarks: '' },
        annotations: [
          {
            id: 'selection-image',
            anchor: anchorIn('p1-b1', 'Linked paper paragraph'),
            blockIds: ['p1-b1'],
            selectedText: '[Image: diagram]',
            selectedHtml: '<img src="/diagram.png" alt="diagram">',
            noteText: 'Inspect this figure',
            color: 'yellow',
            createdAt: 1,
          },
        ],
      },
    })
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await showDesktopPanel(user, 'notes')
    const notesPanel = await screen.findByTestId('paper-reader-notes-panel')
    await user.click(within(notesPanel).getByRole('button', { name: 'Maximize selection note' }))

    const noteDialog = screen.getByRole('dialog', { name: 'Selection note' })
    await user.click(within(noteDialog).getByRole('button', { name: 'Zoom image: diagram' }))
    const preview = await screen.findByRole('dialog', { name: 'Image preview' })
    await user.click(
      within(within(preview).getByRole('toolbar', { name: 'Image actions' })).getByRole('button', {
        name: 'Close image preview',
      }),
    )
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())
    expect(screen.getByRole('dialog', { name: 'Selection note' })).toBeInTheDocument()

    await user.click(within(noteDialog).getByRole('button', { name: 'Zoom image: diagram' }))
    const reopenedPreview = await screen.findByRole('dialog', { name: 'Image preview' })
    await user.click(
      within(within(reopenedPreview).getByRole('toolbar', { name: 'Image actions' })).getByRole('button', {
        name: 'Explain this image',
      }),
    )
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())
    expect(screen.queryByRole('dialog', { name: 'Selection note' })).not.toBeInTheDocument()
    expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-auto-confirm', 'true')
  })

  it('captures image-only and mixed text-image selections as single annotations', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 140))
    const user = userEvent.setup()
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            { id: 'p1-b1', pageIndex: 0, type: 'text', bbox: [0, 0, 10, 10], text: 'Text before figure' },
            {
              id: 'p1-image',
              pageIndex: 0,
              type: 'image',
              bbox: [0, 10, 10, 20],
              text: 'Architecture diagram',
              imagePath: '/diagram.png',
            },
          ],
        },
      ],
      source_file: null,
    })

    renderPaperReader()

    const textBlock = await screen.findByText('Text before figure')
    const image = screen.getByRole('img', { name: 'Architecture diagram' })
    const chooseColor = async (range: Range, color: string) => {
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      fireEvent.mouseUp(screen.getByTestId('markdown-renderer'))
      const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
      await user.click(getButton(toolbar, `${color} highlight`))
    }

    const imageRange = document.createRange()
    imageRange.selectNode(image)
    await chooseColor(imageRange, 'Pink')

    let saved = savedLensWorkspace()
    expect(saved.annotations).toHaveLength(1)
    expect(saved.annotations[0]).toEqual(
      expect.objectContaining({
        blockIds: ['p1-image'],
        color: 'pink',
        selectedText: '[Image: Architecture diagram]',
      }),
    )
    expect(saved.annotations[0].selectedHtml).toContain('<img')

    const mixedRange = document.createRange()
    mixedRange.setStart(textBlock.firstChild!, 0)
    mixedRange.setEndAfter(image)
    await chooseColor(mixedRange, 'Blue')

    saved = savedLensWorkspace()
    expect(saved.annotations).toHaveLength(1)
    expect(saved.annotations[0]).toEqual(expect.objectContaining({ blockIds: ['p1-b1', 'p1-image'], color: 'blue' }))
    expect(saved.annotations[0].selectedHtml).toContain('<img')

    restoreRangeRect()
  })

  it('keeps a failed paper figure in a highlight annotation across surrounding paragraphs', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 140))
    const user = userEvent.setup()
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            { id: 'p1-b1', pageIndex: 0, type: 'text', bbox: [0, 0, 10, 10], text: 'Opening paragraph' },
            {
              id: 'p1-image',
              pageIndex: 0,
              type: 'image',
              bbox: [0, 10, 10, 20],
              text: 'Broken figure',
              imagePath: '/api/paper_reader/task/task-paper/file/figures/broken.png',
              failedImage: true,
            },
            { id: 'p1-b2', pageIndex: 0, type: 'text', bbox: [0, 20, 10, 30], text: 'Closing paragraph' },
          ],
        },
      ],
      source_file: null,
    })

    renderPaperReader()

    const before = await screen.findByText('Opening paragraph')
    const after = await screen.findByText('Closing paragraph')
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load image')
    const range = document.createRange()
    range.setStart(before.firstChild!, 0)
    range.setEnd(after.firstChild!, after.firstChild!.textContent!.length)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    fireEvent.mouseUp(screen.getByTestId('markdown-renderer'))
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    await user.click(within(toolbar).getByRole('button', { name: 'Yellow highlight' }))

    const saved = savedLensWorkspace()
    expect(saved.annotations).toHaveLength(1)
    expect(saved.annotations[0].selectedText).toBe('Opening paragraph[Image: Broken figure]Closing paragraph')
    expect(saved.annotations[0].selectedText).not.toContain('Failed to load image')
    expect(saved.annotations[0].selectedHtml).toContain(
      '<img src="/api/paper_reader/task/task-paper/file/figures/broken.png" alt="Broken figure" data-mineru-block-id="p1-image" data-pdf-crop-page="1" data-pdf-crop-bbox="10,20,110,120">',
    )
    expect(saved.annotations[0].selectedHtml).not.toContain('Failed to load image')

    restoreRangeRect()
  })

  it('persists the canonical source instead of a temporary authenticated image blob URL', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 140))
    const user = userEvent.setup()
    const canonicalSrc = 'https://api.example.test/api/paper_reader/task/task-paper/file/diagram.png'
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            {
              id: 'p1-image',
              pageIndex: 0,
              type: 'image',
              bbox: [0, 10, 10, 20],
              text: 'Authenticated architecture diagram',
              imagePath: canonicalSrc,
            },
          ],
        },
      ],
      source_file: null,
    })

    renderPaperReader()

    const image = await screen.findByRole('img', { name: 'Authenticated architecture diagram' })
    expect(image).toHaveAttribute('src', 'blob:temporary-auth-image')
    const range = document.createRange()
    range.selectNode(image)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    fireEvent.mouseUp(screen.getByTestId('markdown-renderer'))
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    await user.click(getButton(toolbar, 'Yellow highlight'))

    const saved = savedLensWorkspace()
    expect(saved.annotations[0].selectedHtml).toContain(canonicalSrc)
    expect(saved.annotations[0].selectedHtml).not.toContain('blob:temporary-auth-image')

    restoreRangeRect()
  })

  it('auto-confirms Add to context through the ChatInterface contract', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
    const user = userEvent.setup()

    renderPaperReader()

    const paragraph = await screen.findByText('Linked paper paragraph')
    selectElementText(paragraph)
    fireEvent.mouseUp(paragraph)
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    await user.click(getButton(toolbar, 'Add to Chat'))

    expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-auto-confirm', 'true')
    expect(screen.queryByTestId('mock-quoted-context-popup')).not.toBeInTheDocument()

    restoreRangeRect()
  })

  it('dismisses the selection toolbar when the markdown selection disappears', async () => {
    const rangeRect = createDomRect(100, 120)
    const restoreRangeRect = mockRangeRect(() => rangeRect)

    renderPaperReader()

    const paragraph = await screen.findByText('Linked paper paragraph')
    selectElementText(paragraph)
    fireEvent.mouseUp(paragraph)

    expect(await screen.findByRole('toolbar', { name: 'Selection toolbar' })).toBeInTheDocument()

    fireEvent.pointerDown(document.body)
    window.getSelection()?.removeAllRanges()
    fireEvent(document, new Event('selectionchange'))

    await waitFor(() => {
      expect(screen.queryByRole('toolbar', { name: 'Selection toolbar' })).not.toBeInTheDocument()
    })

    restoreRangeRect()
  })

  it.each(['Annotate', 'Add to Chat'])(
    'clears the selection toolbar after the "%s" action is chosen',
    async (buttonName) => {
      const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
      const user = userEvent.setup()

      renderPaperReader()

      const paragraph = await screen.findByText('Linked paper paragraph')
      selectElementText(paragraph)
      fireEvent.mouseUp(paragraph)

      const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
      await user.click(getButton(toolbar, buttonName))

      await waitFor(() => {
        expect(screen.queryByRole('toolbar', { name: 'Selection toolbar' })).not.toBeInTheDocument()
      })
      if (buttonName === 'Annotate') {
        expect(screen.getByTestId('paper-reader-selection-note-popover')).toBeInTheDocument()
      } else {
        expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-auto-confirm', 'true')
      }

      restoreRangeRect()
    },
  )

  it('keeps the selection Notes popup attached to the selected text while scrolling', async () => {
    let rangeRect = createDomRect(100, 120)
    const restoreRangeRect = mockRangeRect(() => rangeRect)

    renderPaperReader()

    const paragraph = await screen.findByText('Linked paper paragraph')
    selectElementText(paragraph)
    fireEvent.mouseUp(paragraph)
    fireEvent.click(
      getButton(await screen.findByRole('toolbar', { name: 'Selection toolbar' }), 'Annotate'),
    )

    const notePopover = await screen.findByTestId('paper-reader-selection-note-popover')
    expect(notePopover).toHaveStyle({ top: '130px', left: '200px' })

    rangeRect = createDomRect(40, 60)
    fireEvent.scroll(screen.getByTestId('paper-reader-markdown-scroll'))

    await waitFor(() => {
      expect(screen.getByTestId('paper-reader-selection-note-popover')).toHaveStyle({ top: '70px', left: '200px' })
    })

    restoreRangeRect()
  })

  it('keeps the selection Notes popup inside the reader pane when the chat panel is open', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(120, 140, 790, 860))
    const originalGetBoundingClientRect = window.HTMLElement.prototype.getBoundingClientRect
    const elementRectSpy = vi
      .spyOn(window.HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function getBoundingClientRectMock(this: HTMLElement) {
        if (this.dataset.testid === 'paper-reader-markdown-scroll') {
          return createDomRect(100, 720, 434, 876)
        }
        return originalGetBoundingClientRect.call(this)
      })

    renderPaperReader()

    const paragraph = await screen.findByText('Linked paper paragraph')
    selectElementText(paragraph)
    fireEvent.mouseUp(paragraph)
    fireEvent.click(
      getButton(await screen.findByRole('toolbar', { name: 'Selection toolbar' }), 'Annotate'),
    )

    await waitFor(() => {
      expect(screen.getByTestId('paper-reader-selection-note-popover')).toHaveStyle({ left: '544px' })
    })
    expect(screen.queryByRole('toolbar', { name: 'Selection toolbar' })).not.toBeInTheDocument()

    elementRectSpy.mockRestore()
    restoreRangeRect()
  })

  it('shows resize handles for the side panels and collapses and reopens Chat', async () => {
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await showDesktopPanel(user, 'pdf')

    expect(screen.getByRole('separator', { name: 'Resize sidebar' })).toBeInTheDocument()
    expect(screen.getByRole('separator', { name: 'Resize chat panel' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Chat' })).toBeVisible()

    await user.click(paperPanelIcon('chat'))

    expect(screen.getByTestId('chat-interface')).not.toBeVisible()
    expect(paperPanelIcon('chat')).toHaveAttribute('aria-pressed', 'false')
    await user.click(paperPanelIcon('chat'))
    expect(screen.getByTestId('chat-interface')).toBeVisible()
    expect(paperPanelIcon('chat')).toHaveAttribute('aria-pressed', 'true')
  })

  it('collapses and expands the PDF panel slot on desktop', async () => {
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await showDesktopPanel(user, 'pdf')
    expect(panelSection('pdf')).toBeVisible()

    await user.click(paperPanelIcon('pdf'))
    expect(paperPanelIcon('pdf')).toHaveAttribute('aria-pressed', 'false')
    expect(panelSection('pdf')).not.toBeVisible()
    expect(screen.queryByRole('separator', { name: 'Resize sidebar' })).not.toBeInTheDocument()

    await user.click(getButton(document.body, 'Expand left panel'))
    expect(paperPanelIcon('pdf')).toHaveAttribute('aria-pressed', 'true')
    expect(panelSection('pdf')).toBeVisible()
  })

  it('keeps both side panels visible and narrows them on narrow desktop widths', async () => {
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await showDesktopPanel(user, 'pdf')
    expect(panelSection('pdf')).toBeVisible()
    expect(panelSection('chat')).toBeVisible()

    setViewportWidth(1100)
    fireEvent.resize(window)

    await waitFor(() => {
      expect(document.querySelector<HTMLElement>('[data-slot="left"]')?.style.width).toBe('320px')
      expect(document.querySelector<HTMLElement>('[data-slot="right"]')?.style.width).toBe('250px')
    })
    expect(panelSection('pdf')).toBeVisible()
    expect(panelSection('chat')).toBeVisible()
    expect(paperPanelIcon('pdf')).toHaveAttribute('aria-pressed', 'true')
    expect(paperPanelIcon('chat')).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps download direct and puts font size and layout in the font size menu', async () => {
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    const statusBar = screen.getByTestId('paper-reader-markdown-statusbar')
    expect(getButton(statusBar, 'Download paper')).toBeInTheDocument()
    expect(getButton(statusBar, 'Font size')).toBeInTheDocument()
    expect(getButton(statusBar, 'Search')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'A Review on Large Language Models' })).toHaveClass('sr-only')
    expect(within(statusBar).queryByText('A Review on Large Language Models')).toBeInTheDocument()

    await user.click(getButton(statusBar, 'More actions'))
    const more = screen.getByRole('menu', { name: 'Paper Reader' })
    expect(within(more).getByRole('menuitem', { name: 'Paper information' })).toBeInTheDocument()
    expect(within(more).queryByRole('menuitem', { name: 'Download paper' })).not.toBeInTheDocument()
    expect(within(more).queryByRole('menuitem', { name: 'Full-text translation' })).not.toBeInTheDocument()
    await user.keyboard('{Escape}')

    await user.click(getButton(statusBar, 'Font size'))
    const fontMenu = screen.getByRole('menu', { name: 'Font size' })
    const content = screen.getByTestId('paper-reader-markdown-content')
    const size = Number(content.getAttribute('data-font-size'))
    await user.click(within(fontMenu).getByRole('menuitem', { name: 'Increase font size' }))
    expect(Number(content.getAttribute('data-font-size'))).toBe(size + 1)
    await user.click(getButton(statusBar, 'Font size'))
    await user.click(getFontMenuItem('Use full-width markdown layout'))
    expect(content).toHaveAttribute('data-layout', 'full')
  })

  it('hides the full-text translation action in the translation menu when preferences hide it', async () => {
    resetToolbarPreferencesStore('alice')
    window.localStorage.setItem(
      toolbarPreferencesStorageKey('alice'),
      JSON.stringify({
        version: 1,
        top: ['select', 'full-text-translation'],
        floating: ['highlight'],
        hidden: ['full-text-translation'],
      }),
    )
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    expect(queryTranslationMenuItem('Full-text translation')).not.toBeInTheDocument()
    expect(getTranslationMenuItem('Translation settings…')).toBeInTheDocument()
  })

  it('keeps the stop control for a running translation when preferences hide the action', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    seedTranslationRun()
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
    resetToolbarPreferencesStore('alice')
    window.localStorage.setItem(
      toolbarPreferencesStorageKey('alice'),
      JSON.stringify({
        version: 1,
        top: ['select', 'full-text-translation'],
        floating: ['highlight'],
        hidden: ['full-text-translation'],
      }),
    )
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled())

    expect(queryTranslationMenuItem('Full-text translation')).not.toBeInTheDocument()
    expect(getTranslationMenuItem('Stop translation')).toBeInTheDocument()
  })

  it('folds download and font size into More actions on a phone', async () => {
    setViewportWidth(390)
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    const statusBar = screen.getByTestId('paper-reader-markdown-statusbar')
    expect(within(statusBar).queryByRole('button', { name: 'Font size' })).not.toBeInTheDocument()
    expect(within(statusBar).queryByRole('button', { name: 'Download paper' })).not.toBeInTheDocument()
    await user.click(getButton(statusBar, 'More actions'))
    const menu = screen.getByRole('menu', { name: 'Paper Reader' })
    expect(within(menu).getByRole('menuitem', { name: 'Download paper' })).toBeInTheDocument()
    const before = Number(screen.getByTestId('paper-reader-markdown-content').getAttribute('data-font-size'))
    await user.click(within(menu).getByRole('menuitem', { name: 'Increase font size' }))
    expect(Number(screen.getByTestId('paper-reader-markdown-content').getAttribute('data-font-size'))).toBe(before + 1)
  })

  it('uses a single mobile panel drawer for PDF and chat panels', async () => {
    setViewportWidth(390)
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')

    expect(screen.queryByTestId('workbench')).not.toBeInTheDocument()
    expect(screen.queryByRole('separator', { name: 'Resize sidebar' })).not.toBeInTheDocument()
    expect(screen.queryByRole('separator', { name: 'Resize chat panel' })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Panels', hidden: true })).toHaveClass('translate-x-full')

    await user.click(getButton(document.body, 'Open panels'))
    const filesDialog = screen.getByRole('dialog', { name: 'Files' })
    expect(filesDialog).toHaveClass('translate-x-0')
    expect(getButton(filesDialog, 'PDF')).toBeInTheDocument()
    await user.click(getButton(filesDialog, 'PDF'))
    const pdfDialog = screen.getByRole('dialog', { name: 'PDF' })
    expect(pdfDialog).toHaveClass('translate-x-0')
    expect(getButton(pdfDialog, 'Chat')).toBeInTheDocument()

    await user.click(getButton(pdfDialog, 'Close'))
    expect(screen.getByRole('dialog', { name: 'Panels', hidden: true })).toHaveClass('translate-x-full')

    await user.click(getButton(document.body, 'Open Chat'))
    const chatDialog = screen.getByRole('dialog', { name: 'Chat' })
    expect(chatDialog).toHaveClass('translate-x-0')
  })

  it('resizes the PDF slot by dragging its divider while keeping the note column minimum width', async () => {
    setViewportWidth(1920)
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await showDesktopPanel(user, 'pdf')
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.matches('[data-slot="left"]')) {
        return {
          left: 0,
          top: 0,
          width: 720,
          height: 600,
          right: 720,
          bottom: 600,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect
      }
      return {
        left: 0,
        top: 0,
        width: 0,
        height: 0,
        right: 0,
        bottom: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect
    })
    try {
      const resizeHandle = screen.getByRole('separator', { name: 'Resize sidebar' })
      fireEvent.pointerDown(resizeHandle, { button: 0, isPrimary: true, pointerId: 1, clientX: 720 })
      fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, clientX: 1500 })
      fireEvent.pointerUp(window, { pointerId: 1, isPrimary: true, clientX: 1500 })
    } finally {
      rectSpy.mockRestore()
    }

    // 1920px viewport - 88px rails - 560px note column - 360px Chat slot.
    await waitFor(() => {
      expect(document.querySelector<HTMLElement>('[data-slot="left"]')?.style.width).toBe('912px')
    })
  })

  it('reveals the selected figure in the current paper after a mobile drawer jump', async () => {
    setViewportWidth(390)
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 1,
          width: 100,
          height: 100,
          blocks: [{ id: 'p1-fig', pageIndex: 1, type: 'image', bbox: [0, 0, 80, 80], text: 'Workflow' }],
        },
      ],
      source_file: null,
    })
    const user = userEvent.setup()
    renderPaperReader()
    const paper = await screen.findByTestId('markdown-renderer')
    await user.click(getButton(document.body, 'Open panels'))
    let drawer = screen.getByRole('dialog', { name: 'Files' })
    await user.click(getButton(drawer, 'Figures'))
    drawer = screen.getByRole('dialog', { name: 'Figures' })
    await settleLazyContent()
    await user.click(getButton(drawer, 'Locate'))

    expect(screen.queryByRole('dialog', { name: 'Figures' })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Panels', hidden: true })).toHaveClass('translate-x-full')
    await waitFor(() => expect(within(paper).getByRole('figure')).toHaveClass('mineru-block-clicked'))
  })

  it('shows figure overview with jump navigation, image preview, and pin persistence', async () => {
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            {
              id: 'p1-title',
              pageIndex: 0,
              type: 'title',
              bbox: [0, 0, 10, 10] as [number, number, number, number],
              text: '1 Introduction',
            },
            {
              id: 'p1-subtitle',
              pageIndex: 0,
              type: 'text',
              bbox: [0, 10, 10, 20] as [number, number, number, number],
              text: '1.1 Background',
            },
            {
              id: 'p1-fig1',
              pageIndex: 0,
              type: 'chart',
              bbox: [0, 20, 80, 80] as [number, number, number, number],
              text: 'Figure 1 workflow',
              imagePath: 'fig1.png',
            },
            {
              id: 'p1-table1',
              pageIndex: 0,
              type: 'table',
              bbox: [0, 80, 80, 100] as [number, number, number, number],
              text: 'Table 1 Results',
              html: '<table><tr><th>Model</th></tr></table>',
            },
          ],
        },
      ],
      source_file: null,
    })
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')

    await showDesktopPanel(user, 'figures')
    const figuresPanel = screen.getByTestId('paper-reader-figures-panel')
    expect(within(figuresPanel).getByText('Figure 1 workflow')).toBeInTheDocument()
    expect(await within(figuresPanel).findByRole('img', { name: 'Figure 1 workflow' })).toHaveAttribute(
      'src',
      'blob:cropped-paper-figure',
    )
    expect(mockCropFigure).toHaveBeenCalledWith({
      pageIndex: 0,
      bbox: [0, 20, 80, 80],
      pageSize: { width: 100, height: 100 },
    })
    expect(within(figuresPanel).getAllByText('Table 1 Results').length).toBeGreaterThan(0)

    await user.click(getButton(figuresPanel, 'Preview Figure 1 workflow'))
    expect(screen.getByRole('dialog', { name: 'Image preview' })).toBeInTheDocument()
    await user.click(getButton(document.body, 'Close image preview'))

    await user.click(getAllButtons(figuresPanel, 'Pin')[0])
    await waitFor(() => {
      const saved = savedLensWorkspace()
      expect(saved.board).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            blockId: 'p1-fig1',
            title: 'Figure 1 workflow',
            kind: 'figure',
          }),
        ]),
      )
    })
  })

  it('stores and edits selection notes from the Notes panel and inline note box', async () => {
    const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
    const user = userEvent.setup()
    const storageKey = getLegacyPaperReaderLensWorkspaceStorageKey('task-paper-paper.md')
    window.localStorage.setItem(storageKey, JSON.stringify({ notes: { 'p1-b2': 'Legacy block note' } }))
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    const paragraph = screen.getByText('Linked paper paragraph')
    selectElementText(paragraph)
    fireEvent.mouseUp(screen.getByTestId('markdown-renderer'))
    fireEvent.click(
      getButton(await screen.findByRole('toolbar', { name: 'Selection toolbar' }), 'Annotate'),
    )

    const notePopover = await screen.findByTestId('paper-reader-selection-note-popover')
    expect(within(notePopover).getByLabelText('Selection note')).toHaveAttribute('rows', '1')
    fireEvent.change(within(notePopover).getByLabelText('Selection note'), {
      target: { value: 'Important reading note' },
    })
    fireEvent.click(getButton(notePopover, 'Save'))

    await showDesktopPanel(user, 'notes')

    const notesPanel = screen.getByTestId('paper-reader-notes-panel')
    expect(within(notesPanel).getByText('Important reading note')).toBeInTheDocument()
    expect(within(notesPanel).getByText('Linked paper paragraph')).toBeInTheDocument()
    const notesEditor = within(notesPanel).getByLabelText('Edit note for Second paper paragraph')
    expect(notesEditor).toHaveAttribute('rows', '1')
    fireEvent.change(notesEditor, {
      target: { value: 'Line 1\nLine 2\nLine 3\nLine 4' },
    })
    expect(notesEditor).toHaveAttribute('rows', '3')
    await user.clear(notesEditor)
    await user.type(notesEditor, 'Edited in Notes')
    fireEvent.blur(notesEditor)
    await user.click(getAllButtons(notesPanel, 'Pin')[0])

    const inlineNote = screen.getByLabelText('Edit inline note p1-b2')
    await user.clear(inlineNote)
    await user.type(inlineNote, 'Edited inline')
    fireEvent.blur(inlineNote)

    await waitFor(() => {
      const saved = savedLensWorkspace()
      expect(saved.notes['p1-b2']).toBe('Edited inline')
    })
    const saved = savedLensWorkspace()
    expect(saved.annotations).toEqual([
      expect.objectContaining({ selectedText: 'Linked paper paragraph', noteText: 'Important reading note' }),
    ])
    expect(saved.board).toHaveLength(1)
    expect(saved.board[0]).toEqual(expect.objectContaining({ blockId: 'p1-b2' }))

    restoreRangeRect()
  })

  it('loads persisted translations and lazily generates visible MinerU text translations', async () => {
    mockGetPaperReaderTranslations
      .mockResolvedValueOnce({
        translations: { 'p1-b1': '已缓存的论文段落译文' },
      })
      .mockResolvedValueOnce({
        translations: { 'p1-b1': '已缓存的论文段落译文' },
      })
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('mock-translation')
    expect(screen.getByTestId('mock-translation')).toHaveTextContent('已缓存的论文段落译文')
    expect(mockGetPaperReaderTranslations).toHaveBeenCalledWith('task-paper', 'paper.md')

    const fullText = getTranslationMenuItem('Continue translation')
    expect(fullText).toHaveAttribute('data-menu-item-id', 'full-text-translation')
    expect(fullText).toHaveTextContent('1/2')
    await user.click(fullText)

    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledWith(
        'task-paper',
        {
          file_name: 'paper.md',
          model: 'gpt-4o-mini',
          provider: 'openai',
          target_language: 'zh-CN',
          blocks: [{ id: 'p1-b2', text: 'Second paper paragraph' }],
        },
        { signal: expect.any(AbortSignal) },
      )
    })
    expect(screen.getByTestId('mock-translation')).toHaveTextContent('已缓存的论文段落译文')
    expect(screen.getByTestId('mock-translation-2')).toHaveTextContent('第二段论文译文')
  })

  it('retranslates one translated block and replaces only that block', async () => {
    mockGetPaperReaderTranslations.mockResolvedValueOnce({
      translations: { 'p1-b1': '已缓存的论文段落译文' },
    })
    let finish: (value: { translations: Record<string, string> }) => void = () => undefined
    mockRetranslatePaperReaderBlock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const user = userEvent.setup()
    renderPaperReader()
    expect(await screen.findByTestId('mock-translation')).toHaveTextContent('已缓存的论文段落译文')
    const control = getButton(document.body, /Retranslate block/)

    await user.click(control)

    expect(mockRetranslatePaperReaderBlock).toHaveBeenCalledWith('task-paper', {
      file_name: 'paper.md',
      model: 'gpt-4o-mini',
      provider: 'openai',
      target_language: 'zh-CN',
      block: { id: 'p1-b1', text: 'Linked paper paragraph' },
    })
    expect(control).toHaveAttribute('aria-disabled', 'true')
    await act(async () => finish({ translations: { 'p1-b1': '重新翻译的论文段落译文', 'p1-b2': '不应出现的译文' } }))

    expect(await screen.findByTestId('mock-translation')).toHaveTextContent('重新翻译的论文段落译文')
    expect(screen.queryByTestId('mock-translation-2')).toBeNull()
    expect(getButton(document.body, /Retranslate block/)).not.toHaveAttribute('aria-disabled')
  })

  it('keeps the old block translation and reports the error when retranslation fails', async () => {
    mockGetPaperReaderTranslations.mockResolvedValueOnce({
      translations: { 'p1-b1': '已缓存的论文段落译文' },
    })
    mockRetranslatePaperReaderBlock.mockRejectedValueOnce(new Error('provider down'))
    const user = userEvent.setup()
    renderPaperReader()
    expect(await screen.findByTestId('mock-translation')).toHaveTextContent('已缓存的论文段落译文')
    const control = getButton(document.body, /Retranslate block/)

    await user.click(control)

    expect(await screen.findByRole('alert')).toHaveTextContent('network failure: provider down.')
    expect(screen.getByTestId('mock-translation')).toHaveTextContent('已缓存的论文段落译文')
    expect(control).not.toHaveAttribute('aria-disabled')
  })

  it('moves the whole translation to Trash after confirmation and restores it with Undo', async () => {
    mockGetPaperReaderTranslations
      .mockResolvedValueOnce({ translations: { 'p1-b1': '待删译文' } })
      .mockResolvedValueOnce({ translations: { 'p1-b1': '恢复后的译文' } })
    mockDeletePaperReaderTranslations.mockResolvedValueOnce({ success: true, trash_id: 'task-paper:1' })
    const user = userEvent.setup()
    renderPaperReader()
    expect(await screen.findByTestId('mock-translation')).toHaveTextContent('待删译文')

    await user.click(getTranslationMenuItem('Delete translation'))
    expect(screen.getByRole('heading', { name: 'Delete translation' })).toBeInTheDocument()
    await user.click(getButton(document.body, 'Delete'))

    await waitFor(() => expect(mockDeletePaperReaderTranslations).toHaveBeenCalledWith('task-paper', 'paper.md'))
    await waitFor(() => expect(screen.queryByTestId('mock-translation')).toBeNull())
    expect(await screen.findByText('Moved to Trash')).toBeInTheDocument()
    await user.click(getButton(document.body, 'Undo'))

    await waitFor(() => expect(mockRestoreTrashItem).toHaveBeenCalledWith('translation', 'task-paper:1'))
    expect(await screen.findByTestId('mock-translation')).toHaveTextContent('恢复后的译文')
  })

  it('ignores stale saved translation settings and uses the purpose default', async () => {
    mockSelectedModels = ['active-model', 'second-model']
    modelDefaultsState.current = {
      defaults: {
        translation: {
          endpoint_id: 'openai',
          model: 'active-model',
          thinking: '',
          source: 'saved',
          invalidated: null,
        },
      },
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    const translationSettings = {
      provider: 'translation-provider',
      model: 'translation-model',
      translateTables: true,
      translateMineruNonTranslatableText: true,
      tableSkipWordThreshold: 3,
      forceTranslateTableHeaderEdges: true,
    }
    window.localStorage.setItem(PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY, JSON.stringify(translationSettings))
    mockGetPaperReaderTranslationSettings.mockResolvedValue({
      provider: 'translation-provider',
      model: 'translation-model',
      translate_tables: true,
      translate_mineru_non_translatable_text: true,
      table_skip_word_threshold: 3,
      force_translate_table_header_edges: true,
    })
    const user = userEvent.setup()

    renderPaperReader()

    await screen.findByTestId('chat-interface')
    await user.click(getTranslationMenuItem('Full-text translation'))

    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledWith(
        'task-paper',
        expect.objectContaining({
          model: 'active-model',
          provider: 'openai',
        }),
        { signal: expect.any(AbortSignal) },
      )
    })
  })

  it('opens Chat with the saved Chat purpose default', async () => {
    mockSelectedModels = ['active-model']
    mockExtraChatModels = [{ id: 'qwen3.8:27b', name: 'qwen3.8:27b', endpoint_id: 'lab' }]
    modelDefaultsState.current = {
      defaults: {
        chat: { endpoint_id: 'lab', model: 'qwen3.8:27b', source: 'saved', invalidated: null },
      },
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }

    renderPaperReader()

    expect(await screen.findByTestId('chat-interface')).toHaveAttribute('data-selected-model', 'qwen3.8:27b')
    modelDefaultsState.current = null
    mockExtraChatModels = []
  })

  it('translates with the purpose default model through its provider', async () => {
    mockSelectedModels = ['active-model']
    mockExtraChatModels = [{ id: 'qwen3.8:27b', name: 'qwen3.8:27b', endpoint_id: 'lab' }]
    modelDefaultsState.current = {
      defaults: {
        translation: {
          endpoint_id: 'lab',
          model: 'qwen3.8:27b',
          source: 'saved',
          invalidated: null,
        },
      },
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    const user = userEvent.setup()

    renderPaperReader()
    await screen.findByTestId('chat-interface')
    await user.click(getTranslationMenuItem('Full-text translation'))

    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledWith(
        'task-paper',
        expect.objectContaining({ model: 'qwen3.8:27b', provider: 'lab' }),
        { signal: expect.any(AbortSignal) },
      )
    })
    modelDefaultsState.current = null
    mockExtraChatModels = []
  })

  it('refreshes cached translations when translate is clicked before queueing work', async () => {
    mockGetPaperReaderTranslations.mockResolvedValueOnce({ translations: {} }).mockResolvedValueOnce({
      translations: {
        'p1-b1': '第一段缓存译文',
        'p1-b2': '第二段缓存译文',
      },
    })
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))

    await screen.findByTestId('mock-translation')
    expect(screen.getByTestId('mock-translation')).toHaveTextContent('第一段缓存译文')
    expect(screen.getByTestId('mock-translation-2')).toHaveTextContent('第二段缓存译文')
    expect(mockGeneratePaperReaderTranslations).not.toHaveBeenCalled()
  })

  it('replaces the translation command with one visibility switch once every block is translated', async () => {
    mockGetPaperReaderTranslations.mockResolvedValue({
      translations: {
        'p1-b1': '第一段缓存译文',
        'p1-b2': '第二段缓存译文',
      },
    })
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('mock-translation')
    expect(getTranslationMenuItem('Hide translation')).toBeInTheDocument()
    expect(queryTranslationMenuItem('Full-text translation')).not.toBeInTheDocument()
    expect(queryTranslationMenuItem('Continue translation')).not.toBeInTheDocument()

    const reads = mockGetPaperReaderTranslations.mock.calls.length
    await user.click(getTranslationMenuItem('Hide translation'))
    const surface = screen.getByTestId('markdown-renderer').parentElement!
    expect(surface).toHaveAttribute('data-translations', 'hidden')
    expect(screen.getByTestId('mock-translation')).toHaveTextContent('第一段缓存译文')
    expect(screen.getByTestId('mock-translation-2')).toHaveTextContent('第二段缓存译文')
    expect(getTranslationMenuItem('Show translation')).toBeInTheDocument()
    expect(queryTranslationMenuItem('Hide translation')).not.toBeInTheDocument()

    await user.click(getTranslationMenuItem('Show translation'))
    expect(surface).toHaveAttribute('data-translations', 'shown')
    expect(getTranslationMenuItem('Hide translation')).toBeInTheDocument()
    expect(mockGeneratePaperReaderTranslations).not.toHaveBeenCalled()
    expect(mockRetranslatePaperReaderBlock).not.toHaveBeenCalled()
    expect(mockGetPaperReaderTranslations).toHaveBeenCalledTimes(reads)
  })

  it('keeps Continue translation with its percentage beside the visibility switch while blocks are missing', async () => {
    mockGetPaperReaderTranslations.mockResolvedValue({ translations: { 'p1-b1': '第一段缓存译文' } })
    renderPaperReader()

    const resume = await findTranslationMenuItem('Continue translation')
    expect(resume).toHaveTextContent('1/2')
    expect(getTranslationMenuItem('Hide translation')).toBeInTheDocument()
    expect(queryTranslationMenuItem('Full-text translation')).not.toBeInTheDocument()
  })

  it('caps visible lazy translation startup at three concurrent short text requests', async () => {
    const blocks = Array.from({ length: 12 }, (_, index) => ({
      id: `p1-b${index + 1}`,
      pageIndex: 0,
      type: 'text',
      bbox: [0, index * 10, 10, index * 10 + 10] as [number, number, number, number],
      text: `Short visible paragraph ${index + 1}.`,
      isTranslatableText: true,
    }))
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks,
        },
      ],
      source_file: null,
    })
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))

    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(3)
    })
  })

  it('runs an oversized visible block as an exclusive translation request', async () => {
    const oversizedText = 'Oversized visible paragraph. '.repeat(90)
    const blocks = [
      {
        id: 'p1-b1',
        pageIndex: 0,
        type: 'text',
        bbox: [0, 0, 10, 10] as [number, number, number, number],
        text: oversizedText,
        isTranslatableText: true,
      },
      ...Array.from({ length: 4 }, (_, index) => ({
        id: `p1-b${index + 2}`,
        pageIndex: 0,
        type: 'text',
        bbox: [0, (index + 1) * 10, 10, (index + 2) * 10] as [number, number, number, number],
        text: `Short visible paragraph ${index + 1}.`,
        isTranslatableText: true,
      })),
    ]
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks,
        },
      ],
      source_file: null,
    })
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))

    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(1)
    })
    expect(mockGeneratePaperReaderTranslations).toHaveBeenLastCalledWith(
      'task-paper',
      expect.objectContaining({
        blocks: [{ id: 'p1-b1', text: oversizedText }],
      }),
      { signal: expect.any(AbortSignal) },
    )
  })

  it('translates long text blocks even when MinerU marked them non-translatable', async () => {
    const longCitationParagraph =
      'ChatGPT exhibits a strong capability for arithmetic reasoning [159]. However, mathematical reasoning still requires improvement [6, 45, 263]. '.repeat(
        25,
      )
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            {
              id: 'p8-b5',
              pageIndex: 8,
              type: 'text',
              bbox: [0, 0, 10, 10] as [number, number, number, number],
              text: longCitationParagraph,
              isTranslatableText: false,
              translationSkipKind: 'soft',
              translationSkipReason: 'reference_list',
            },
          ],
        },
      ],
      source_file: null,
    })
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))

    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledWith(
        'task-paper',
        expect.objectContaining({
          blocks: [{ id: 'p8-b5', text: longCitationParagraph }],
        }),
        { signal: expect.any(AbortSignal) },
      )
    })
  })

  it('skips layout-marked reference blocks when bypass is disabled', async () => {
    mockGetPaperReaderTranslationSettings.mockResolvedValueOnce({
      translate_tables: true,
      translate_mineru_non_translatable_text: false,
      table_skip_word_threshold: 3,
      force_translate_table_header_edges: true,
    })
    window.localStorage.setItem(
      PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        translateTables: true,
        translateMineruNonTranslatableText: false,
        tableSkipWordThreshold: 3,
        forceTranslateTableHeaderEdges: true,
      }),
    )
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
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
              bbox: [0, 0, 10, 10] as [number, number, number, number],
              text: 'Body paragraph that should be translated.',
              isTranslatableText: true,
            },
            {
              id: 'p1-b2',
              pageIndex: 0,
              type: 'ref_text',
              bbox: [0, 10, 10, 20] as [number, number, number, number],
              text: '[1] A. Author, Title of a cited paper, Journal, 2020.',
              isTranslatableText: false,
            },
          ],
        },
      ],
      source_file: null,
    })
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))

    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled()
    })
    const sentIds = mockGeneratePaperReaderTranslations.mock.calls.flatMap((call) =>
      (call[1] as { blocks: { id: string }[] }).blocks.map((block) => block.id),
    )
    expect(sentIds).toEqual(['p1-b1'])
  })

  it('keeps hard-skipped empty and reference blocks out when bypass is enabled', async () => {
    mockGetPaperReaderTranslationSettings.mockResolvedValueOnce({
      translate_tables: true,
      translate_mineru_non_translatable_text: true,
      table_skip_word_threshold: 3,
      force_translate_table_header_edges: true,
    })
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            {
              id: 'p1-empty',
              pageIndex: 0,
              type: 'text',
              bbox: [0, 0, 10, 10] as [number, number, number, number],
              text: '',
              isTranslatableText: false,
              translationSkipKind: 'hard',
              translationSkipReason: 'empty_text',
            },
            {
              id: 'p1-ref',
              pageIndex: 0,
              type: 'ref_text',
              bbox: [0, 10, 10, 20] as [number, number, number, number],
              text: '[1] A. Author, Title of a cited paper, Journal, 2020.',
              isTranslatableText: false,
              translationSkipKind: 'hard',
              translationSkipReason: 'reference_block',
            },
            {
              id: 'p1-url',
              pageIndex: 0,
              type: 'text',
              bbox: [0, 20, 10, 30] as [number, number, number, number],
              text: 'https://example.org/paper.pdf',
              isTranslatableText: false,
              translationSkipKind: 'soft',
              translationSkipReason: 'link_or_contact',
            },
            {
              id: 'p1-body',
              pageIndex: 0,
              type: 'text',
              bbox: [0, 30, 10, 40] as [number, number, number, number],
              text: 'Body paragraph that should be translated.',
              isTranslatableText: true,
            },
          ],
        },
      ],
      source_file: null,
    })
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))

    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled()
    })
    const sentIds = mockGeneratePaperReaderTranslations.mock.calls.flatMap((call) =>
      (call[1] as { blocks: { id: string }[] }).blocks.map((block) => block.id),
    )
    expect([...sentIds].sort()).toEqual(['p1-body', 'p1-url'])
  })

  it('stops translation on a failure, names the reason and retries only when the reader asks again', async () => {
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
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
              bbox: [0, 0, 10, 10] as [number, number, number, number],
              text: 'Retryable visible paragraph.',
              isTranslatableText: true,
            },
          ],
        },
      ],
      source_file: null,
    })
    let rejectFirst!: (reason: Error) => void
    let resolveRetry!: (value: { translations: Record<string, string> }) => void
    mockGeneratePaperReaderTranslations
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRetry = resolve
          }),
      )

    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))

    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(1)
    })
    await act(async () => {
      rejectFirst(new Error('temporary provider failure'))
    })
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/temporary provider failure/)
    })
    expect(screen.getByRole('alert')).toHaveTextContent(
      /Retry with "Full-text translation" or "Continue translation" in the title row/,
    )

    // The failed block never requeues itself; the reader retries explicitly.
    await waitFor(() => {
      expect(getTranslationMenuItem('Full-text translation')).toBeInTheDocument()
    })
    await user.click(getTranslationMenuItem('Full-text translation'))
    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(2)
    })
    await act(async () => {
      resolveRetry({ translations: { 'p1-b1': '可重试的可见段落。' } })
    })
    await screen.findByTestId('mock-translation')
  })

  it('translates table headers, first column, and non-trivial middle cells while logging skipped cells', async () => {
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            {
              id: 'p1-table',
              pageIndex: 0,
              type: 'table',
              bbox: [0, 0, 100, 100] as [number, number, number, number],
              text: '',
              html: `
                <table>
                  <tr><th>A</th><th>Model</th><th>S</th></tr>
                  <tr><td>X</td><td>OK</td><td>Score</td></tr>
                  <tr><td>Y</td><td>AI</td><td>100</td></tr>
                </table>
              `,
            },
          ],
        },
      ],
      source_file: null,
    })
    mockGeneratePaperReaderTranslations.mockImplementation(
      (_taskId: string, request: { blocks: Array<{ id: string }> }) =>
        Promise.resolve({ translations: { [request.blocks[0].id]: `translated ${request.blocks[0].id}` } }),
    )
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))

    const expectedIds = [
      'p1-table:cell:0:0',
      'p1-table:cell:0:1',
      'p1-table:cell:0:2',
      'p1-table:cell:1:0',
      'p1-table:cell:2:0',
    ]
    await waitFor(() => {
      const translatedIds = mockGeneratePaperReaderTranslations.mock.calls.map(([, request]) => request.blocks[0].id)
      expect(expectedIds.every((id) => translatedIds.includes(id))).toBe(true)
      expect(translatedIds).not.toContain('p1-table:cell:1:1')
      expect(translatedIds).not.toContain('p1-table:cell:2:1')
      expect(translatedIds).not.toContain('p1-table:cell:1:2')
      expect(translatedIds).not.toContain('p1-table:cell:2:2')
    })
    expect(consoleInfo).toHaveBeenCalledWith(
      '[PaperReader] Skipping translation unit',
      'p1-table:cell:1:1 (table_cell_below_word_threshold)',
      expect.objectContaining({ id: 'p1-table:cell:1:1', reason: 'table_cell_below_word_threshold' }),
    )
    expect(consoleInfo).toHaveBeenCalledWith(
      '[PaperReader] Skipping translation unit',
      'p1-table:cell:2:1 (table_cell_below_word_threshold)',
      expect.objectContaining({ id: 'p1-table:cell:2:1', reason: 'table_cell_below_word_threshold' }),
    )
    consoleInfo.mockRestore()
  })

  it('does not queue table cells when table translation is disabled', async () => {
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    mockGetPaperReaderTranslationSettings.mockResolvedValueOnce({
      translate_tables: false,
      translate_mineru_non_translatable_text: true,
      table_skip_word_threshold: 3,
      force_translate_table_header_edges: true,
    })
    window.localStorage.setItem(
      PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        translateTables: false,
        translateMineruNonTranslatableText: true,
        tableSkipWordThreshold: 3,
        forceTranslateTableHeaderEdges: true,
      }),
    )
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            {
              id: 'p1-table',
              pageIndex: 0,
              type: 'table',
              bbox: [0, 0, 100, 100] as [number, number, number, number],
              text: '',
              html: '<table><tr><th>Model</th><th>Accuracy</th></tr></table>',
            },
          ],
        },
      ],
      source_file: null,
    })
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')

    expect(getTranslationMenuItem('Full-text translation')).toBeDisabled()
    expect(mockGeneratePaperReaderTranslations).not.toHaveBeenCalled()
    consoleInfo.mockRestore()
  })

  it('translates the block markdown with formula delimiters when the layout provides it', async () => {
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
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
              text: 'Energy is E = mc2.',
              markdown: 'Energy is $E = mc^2$.',
              isTranslatableText: true,
            },
          ],
        },
      ],
      source_file: null,
    })
    mockGeneratePaperReaderTranslations.mockImplementation(
      async (_taskId: string, request: { blocks: Array<{ id: string }> }) => ({
        translations: { [request.blocks[0].id]: '能量是 $E = mc^2$。' },
      }),
    )
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))

    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledWith(
        'task-paper',
        expect.objectContaining({ blocks: [{ id: 'p1-b1', text: 'Energy is $E = mc^2$.' }] }),
        { signal: expect.any(AbortSignal) },
      )
    })
  })

  it('starts a local full-text run when browser storage refuses the shared record', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    const originalSetItem = Storage.prototype.setItem
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === paperReaderTranslationRunStorageKey(DEFAULT_PAPER_DOCUMENT_ID)) {
        throw new Error('storage denied')
      }
      originalSetItem.call(this, key, value)
    })
    try {
      mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await user.click(getTranslationMenuItem('Full-text translation'))

      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled())
      expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).toBeNull()
    } finally {
      setItemSpy.mockRestore()
    }
  })

  it.each(['on screen', 'after leaving the page'])(
    'sends nothing more in local mode when a full-text run fails %s',
    async (when) => {
      vi.stubEnv('VITE_AUTH_MODE', 'local')
      let reject: (reason: Error) => void = () => undefined
      mockGeneratePaperReaderTranslations.mockImplementation(
        () =>
          new Promise((_resolve, rejectRequest) => {
            reject = rejectRequest
          }),
      )
      const user = userEvent.setup()
      const view = renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await user.click(getTranslationMenuItem('Full-text translation'))
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled())
      const sent = mockGeneratePaperReaderTranslations.mock.calls.length

      if (when === 'after leaving the page') view.unmount()
      await act(async () => reject(new Error('temporary provider failure')))
      if (when === 'after leaving the page') renderPaperReader()

      expect(await screen.findByRole('alert')).toHaveTextContent(/temporary provider failure/)
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(sent)
      expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).toBeNull()
    },
  )

  it('keeps the local run record while a refresh aborted its in-flight requests', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    const rejections: Array<(reason: Error) => void> = []
    mockGeneratePaperReaderTranslations.mockImplementation(
      () => new Promise((_resolve, reject) => rejections.push(reject)),
    )
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))
    await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(2))
    const run = readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)
    expect(run).not.toBeNull()

    window.dispatchEvent(new Event('beforeunload'))
    await act(async () => {
      rejections.forEach((reject) => reject(new TypeError('Failed to fetch')))
      await new Promise((resolve) => setTimeout(resolve, 50))
    })

    expect(paperReaderTranslationRunner.getSnapshot(DEFAULT_PAPER_DOCUMENT_ID)).toMatchObject({
      isTranslating: true,
    })
    expect(Object.keys(paperReaderTranslationRunner.getSnapshot(DEFAULT_PAPER_DOCUMENT_ID).blockFailures)).toEqual([])
    expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).toEqual(run)
    expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(2)
    resetPaperReaderTranslationRunHostForTest()
    paperReaderTranslationRunner.resetForTest()
  })

  it('keeps the local run record when the page closes and resumes that run on reload', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
    const user = userEvent.setup()
    const view = renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))
    await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled())
    const run = readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)
    expect(run).not.toBeNull()

    view.unmount()
    expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).toEqual(run)

    resetPaperReaderTranslationRunHostForTest()
    paperReaderTranslationRunner.resetForTest()
    mockGeneratePaperReaderTranslations.mockClear()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled())
    expect(mockGeneratePaperReaderTranslations.mock.calls[0][1]).toEqual(
      expect.objectContaining({ model: run?.model, provider: run?.provider }),
    )
    expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)?.runId).toBe(run?.runId)
  })

  it.each(['local', 'hosted'])(
    'finishes a full-text run after the page leaves in %s mode',
    async (mode) => {
      if (mode === 'local') vi.stubEnv('VITE_AUTH_MODE', 'local')
      const blocks = Array.from({ length: 6 }, (_, index) => ({
        id: `p1-b${index + 1}`,
        pageIndex: 0,
        type: 'text',
        bbox: [0, index * 10, 10, index * 10 + 10] as [number, number, number, number],
        text: `Paragraph ${index + 1}.`,
        isTranslatableText: true,
      }))
      mockGetPaperReaderMineruLayout.mockResolvedValue({
        pages: [{ pageIndex: 0, width: 100, height: 100, blocks }],
        source_file: null,
      })
      const pending: Array<{ id: string; resolve: () => void }> = []
      mockGeneratePaperReaderTranslations.mockImplementation(
        (_taskId: string, request: { blocks: Array<{ id: string }> }) =>
          new Promise((resolve) => {
            const id = request.blocks[0].id
            pending.push({ id, resolve: () => resolve({ translations: { [id]: `译文 ${id}` } }) })
          }),
      )
      const user = userEvent.setup()
      const view = renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await user.click(getTranslationMenuItem('Full-text translation'))
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(3))
      if (mode === 'local') expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).not.toBeNull()

      view.unmount()
      for (let resolved = 0; resolved < 6; resolved += 1) {
        await waitFor(() => expect(pending.length).toBeGreaterThan(resolved))
        await act(async () => pending[resolved].resolve())
      }
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(6))
      expect(new Set(pending.map((call) => call.id)).size).toBe(6)
      if (mode === 'local') {
        await waitFor(() => expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).toBeNull())
      }
      const saved = Object.fromEntries(pending.map((call) => [call.id, `译文 ${call.id}`]))
      mockGetPaperReaderTranslations.mockResolvedValue({ translations: saved })

      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await waitFor(() => expect(screen.getByTestId('mock-translation')).toHaveTextContent('译文 p1-b1'))
    },
  )

  it.each(['local', 'hosted'])(
    'stops a full-text run after leaving and returning in %s mode',
    async (mode) => {
      if (mode === 'local') vi.stubEnv('VITE_AUTH_MODE', 'local')
      const signals: AbortSignal[] = []
      mockGeneratePaperReaderTranslations.mockImplementation(
        (_taskId: string, _request: unknown, options?: { signal?: AbortSignal }) => {
          if (options?.signal) signals.push(options.signal)
          return new Promise(() => undefined)
        },
      )
      const user = userEvent.setup()
      const view = renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await user.click(getTranslationMenuItem('Full-text translation'))
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(2))

      view.unmount()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await user.click(await findTranslationMenuItem('Stop translation'))

      await waitFor(() => expect(queryTranslationMenuItem('Stop translation')).toBeNull())
      expect(signals).toHaveLength(2)
      expect(signals.every((signal) => signal.aborted)).toBe(true)
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(2)
      expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).toBeNull()
    },
  )

  it('clears the local resume marker after a full-text run ends with a rejected block', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    mockGeneratePaperReaderTranslations.mockImplementation(
      async (_taskId: string, request: { blocks: Array<{ id: string }> }) => {
        const id = request.blocks[0].id
        if (id === 'p1-b1') return { translations: {}, failures: { 'p1-b1': 'Translation model refused to translate' } }
        return { translations: { [id]: `译文 ${id}` } }
      },
    )
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))

    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(2)
      expect(screen.getByTestId('failed-translation-p1-b1')).toHaveTextContent('Translation model refused to translate')
    })
    await waitFor(() => expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).toBeNull())
    expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(2)
  })

  it('resumes local-mode translation when the page reloads with a running record', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    seedTranslationRun()
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))

    renderPaperReader()

    await screen.findByTestId('markdown-renderer')

    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled()
    })
  })

  it('resumes local-mode translation with the recorded model before the translation default resolves', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    mockExtraChatModels = [{ id: 'saved-translation', name: 'saved-translation', endpoint_id: 'prov-2' }]
    seedTranslationRun({ model: 'saved-translation', provider: 'prov-2' })
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
    modelDefaultsState.current = {
      defaults: null,
      loading: true,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    const start = vi.spyOn(paperReaderTranslationRunner, 'start')
    try {
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'saved-translation', provider: 'prov-2' }),
      )
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled())
      expect(mockGeneratePaperReaderTranslations.mock.calls[0][1]).toEqual(
        expect.objectContaining({ model: 'saved-translation', provider: 'prov-2' }),
      )
    } finally {
      start.mockRestore()
      modelDefaultsState.current = null
    }
  })

  it('keeps a running translation on its model when the default changes and uses an explicit choice for later blocks', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    mockChatModelsOverride = [
      { id: 'saved-translation', name: 'saved-translation', endpoint_id: 'prov-2' },
      { id: 'gpt-4o-mini', name: 'gpt-4o-mini', endpoint_id: 'openai' },
    ]
    modelDefaultsState.current = {
      defaults: {
        translation: {
          endpoint_id: 'prov-2',
          model: 'saved-translation',
          source: 'saved',
          invalidated: null,
        },
      },
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    mockGetPaperReaderMineruLayout.mockResolvedValue({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: Array.from({ length: 5 }, (_, index) => ({
            id: `p1-b${index + 1}`,
            pageIndex: 0,
            type: 'text',
            bbox: [0, index * 10, 10, index * 10 + 10] as [number, number, number, number],
            text: `Paper paragraph ${index + 1}.`,
            isTranslatableText: true,
          })),
        },
      ],
      source_file: null,
    })
    const resolveBlock = new Map<string, () => void>()
    mockGeneratePaperReaderTranslations.mockImplementation((_taskId: string, request: { blocks: Array<{ id: string }> }) => {
      const blockId = request.blocks[0].id
      return new Promise((resolve) => {
        resolveBlock.set(blockId, () => resolve({ translations: { [blockId]: `译文 ${blockId}` } }))
      })
    })
    const updateConfig = vi.spyOn(paperReaderTranslationRunner, 'updateExecutionConfig')
    try {
      const user = userEvent.setup()
      const view = renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await user.click(getTranslationMenuItem('Full-text translation'))
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(3))
      for (const [, request] of mockGeneratePaperReaderTranslations.mock.calls.slice(0, 3)) {
        expect(request).toEqual(expect.objectContaining({ model: 'saved-translation', provider: 'prov-2' }))
      }

      updateConfig.mockClear()
      modelDefaultsState.current = {
        defaults: {
          translation: {
            endpoint_id: 'openai',
            model: 'gpt-4o-mini',
            source: 'saved',
            invalidated: null,
          },
        },
        loading: false,
        error: null,
        savingPurpose: null,
        refreshDefaults: vi.fn(),
        saveDefault: vi.fn(),
      }
      view.rerender()
      await waitFor(() => expect(getTranslationMenuItem('Translation model')).toHaveTextContent('gpt-4o-mini'))
      await act(async () => {
        await resolveBlock.get('p1-b1')?.()
      })
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(4))
      expect(mockGeneratePaperReaderTranslations.mock.calls[3][1]).toEqual(
        expect.objectContaining({ model: 'saved-translation', provider: 'prov-2' }),
      )
      expect(updateConfig).not.toHaveBeenCalled()

      const menu = openTranslationMenu()
      const modelItem = requireMenuItem(menu, 'Translation model')
      modelItem.focus()
      await user.keyboard('{ArrowRight}')
      const submenu = await screen.findByRole('menu', { name: 'Translation model' })
      await user.click(requireMenuItem(submenu, 'gpt-4o-mini · OpenAI'))
      expect(updateConfig).toHaveBeenCalledWith(DEFAULT_PAPER_DOCUMENT_ID, {
        model: 'gpt-4o-mini',
        provider: 'openai',
      })
      expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).toEqual(
        expect.objectContaining({ model: 'gpt-4o-mini', provider: 'openai' }),
      )

      await act(async () => {
        await resolveBlock.get('p1-b2')?.()
      })
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(5))
      expect(mockGeneratePaperReaderTranslations.mock.calls[4][1]).toEqual(
        expect.objectContaining({ model: 'gpt-4o-mini', provider: 'openai' }),
      )
    } finally {
      updateConfig.mockRestore()
      modelDefaultsState.current = null
    }
  })

  it('waits for the model catalog before resuming a recorded run', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    mockCatalogStatus = 'loading'
    seedTranslationRun()
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
    const view = renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await act(async () => {
      await Promise.resolve()
    })
    expect(mockGeneratePaperReaderTranslations).not.toHaveBeenCalled()
    expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).not.toBeNull()

    mockCatalogStatus = 'ready'
    view.rerender()
    await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled())
    expect(mockGeneratePaperReaderTranslations.mock.calls[0][1]).toEqual(
      expect.objectContaining({ model: 'gpt-4o-mini', provider: 'openai' }),
    )
  })

  it('keeps a recorded source that is no longer available unsent until the reader continues', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    mockGetPaperReaderTranslations.mockResolvedValue({ translations: { 'p1-b1': '第一段已有译文' } })
    seedTranslationRun({ model: 'removed-model', provider: 'openai' })
    mockGeneratePaperReaderTranslations.mockResolvedValue({ translations: { 'p1-b2': '第二段论文译文' } })
    const user = userEvent.setup()
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    await waitFor(() => expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).toBeNull())
    expect(mockGeneratePaperReaderTranslations).not.toHaveBeenCalled()

    await user.click(await findTranslationMenuItem('Continue translation'))
    await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled())
    expect(mockGeneratePaperReaderTranslations.mock.calls[0][1]).toEqual(
      expect.objectContaining({ model: 'gpt-4o-mini', provider: 'openai' }),
    )
  })

  it('resumes a recorded run on a non-active endpoint offering the same model id', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    mockEndpoints = [
      { endpoint_id: 'openai', display_name: 'OpenAI', enabled: true },
      { endpoint_id: 'lab', display_name: 'Lab', enabled: true },
    ]
    mockChatModelsOverride = [
      { id: 'shared-model', name: 'shared-model', endpoint_id: 'openai' },
      { id: 'shared-model', name: 'shared-model', endpoint_id: 'lab' },
    ]
    seedTranslationRun({ model: 'shared-model', provider: 'lab' })
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')

    await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled())
    expect(mockGeneratePaperReaderTranslations.mock.calls[0][1]).toEqual(
      expect.objectContaining({ model: 'shared-model', provider: 'lab' }),
    )
    expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).not.toBeNull()
  })

  it('keeps a failed paragraph unsent across a reload and sends it again only on retry', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    mockGetPaperReaderTranslations.mockResolvedValue({ translations: {} })
    let failedRequests = 0
    let blockOneRequests = 0
    let resolveResumedBlock: (() => void) | null = null
    mockGeneratePaperReaderTranslations.mockImplementation(
      (_taskId: string, request: { blocks: Array<{ id: string }>; model: string; provider: string }) => {
        if (request.blocks[0].id === 'p1-b2') {
          failedRequests += 1
          if (failedRequests === 1) {
            return Promise.resolve({
              translations: {},
              failures: { 'p1-b2': 'Translation model refused to translate' },
            })
          }
          return Promise.resolve({ translations: { 'p1-b2': '重试译文' } })
        }
        blockOneRequests += 1
        if (blockOneRequests === 1) return new Promise(() => undefined)
        return new Promise((resolve) => {
          resolveResumedBlock = () => resolve({ translations: { 'p1-b1': '第一段论文译文' } })
        })
      },
    )
    const user = userEvent.setup()
    const view = renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))

    expect(await screen.findByTestId('failed-translation-p1-b2')).toHaveTextContent(
      'Translation model refused to translate',
    )
    expect(failedRequests).toBe(1)
    await waitFor(() =>
      expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)?.failures).toHaveProperty('p1-b2'),
    )
    fireEvent.scroll(screen.getByTestId('paper-reader-markdown-scroll'))
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(failedRequests).toBe(1)

    reloadPaperReader(view)
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    await waitFor(() => expect(blockOneRequests).toBe(2))
    expect(failedRequests).toBe(1)
    expect(await screen.findByTestId('failed-translation-p1-b2')).toHaveTextContent(
      'Translation model refused to translate',
    )
    expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)?.failures).toHaveProperty('p1-b2')

    await act(async () => resolveResumedBlock?.())
    await waitFor(() => expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).toBeNull())
    await user.click(await findTranslationMenuItem('Retry'))
    await waitFor(() => expect(failedRequests).toBe(2))
    expect(await screen.findByTestId('mock-translation-2')).toHaveTextContent('重试译文')
  })

  it('explains a failed default model read above translation errors', async () => {
    modelDefaultsState.current = {
      defaults: null,
      loading: false,
      error: 'defaults unavailable',
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    try {
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your default model.')
    } finally {
      modelDefaultsState.current = null
    }
  })

  it('selects the marked running paper before resuming local-mode translation after reload', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    seedTranslationRun({}, 'task-b-paper.md')
    mockListPaperReaderDocuments.mockResolvedValueOnce([
      {
        task_id: 'task-a',
        file_name: 'paper.md',
        display_name: 'Paper A',
        mtime: 2,
        created_at: '',
      },
      {
        task_id: 'task-b',
        file_name: 'paper.md',
        display_name: 'Paper B',
        mtime: 1,
        created_at: '',
      },
    ])
    mockGetPaperReaderMarkdownContent.mockImplementation((taskId: string) =>
      Promise.resolve(taskId === 'task-b' ? 'Paper B markdown' : 'Paper A markdown'),
    )
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))

    renderPaperReader()

    await screen.findByText('Paper B markdown')
    await waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledWith(
        'task-b',
        expect.objectContaining({
          blocks: expect.arrayContaining([expect.objectContaining({ id: 'p1-b1' })]),
        }),
        expect.any(Object),
      )
    })
    expect(screen.getByTestId('chat-interface')).toHaveTextContent('paper/task-b')
  })

  it('keeps same block id translations isolated when switching between papers', async () => {
    mockListPaperReaderDocuments.mockResolvedValueOnce([
      {
        task_id: 'task-a',
        file_name: 'paper.md',
        display_name: 'Paper A',
        mtime: 2,
        created_at: '',
      },
      {
        task_id: 'task-b',
        file_name: 'paper.md',
        display_name: 'Paper B',
        mtime: 1,
        created_at: '',
      },
    ])
    mockGetPaperReaderMarkdownContent.mockImplementation((taskId: string) =>
      Promise.resolve(taskId === 'task-a' ? 'Paper A markdown' : 'Paper B markdown'),
    )
    mockGetPaperReaderTranslations.mockImplementation((taskId: string) =>
      Promise.resolve({
        translations: {
          'p1-b1': taskId === 'task-a' ? 'A 的译文' : 'B 的译文',
        },
      }),
    )
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByText('A 的译文')
    expect(screen.queryByText('B 的译文')).not.toBeInTheDocument()

    await user.click(getButton(document.body, 'Paper B'))

    await screen.findByText('B 的译文')
    expect(screen.queryByText('A 的译文')).not.toBeInTheDocument()
  })

  it('shows the active block ids in progress and marks active blocks inline', async () => {
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
    const user = userEvent.setup()
    renderPaperReader()

    await screen.findByTestId('markdown-renderer')
    await user.click(getTranslationMenuItem('Full-text translation'))

    await waitFor(() => {
      expect(getButton(document.body, 'Translate')).toHaveAttribute('data-translation-state', 'running')
      expect(getButton(document.body, 'Translate')).toHaveAttribute('data-translation-progress', '0/2')
    })
    expect(screen.getByTestId('active-translation-p1-b1')).toBeInTheDocument()
    expect(screen.getByTestId('active-translation-p1-b2')).toBeInTheDocument()
  })

  it('passes pdfFigureCropper and mineruPageSizes and renders figures without stored imagePath', async () => {
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 612,
          height: 792,
          blocks: [
            {
              id: 'p0-fig-live',
              pageIndex: 0,
              type: 'image',
              bbox: [40, 80, 320, 240],
              text: 'Figure without stored image',
            },
          ],
        },
      ],
      source_file: null,
    })

    const user = userEvent.setup()
    const { unmount } = renderPaperReader()

    const markdown = await screen.findByTestId('markdown-renderer')
    await waitFor(() => {
      expect(markdown).toHaveAttribute('data-has-pdf-cropper', 'true')
      expect(markdown).toHaveAttribute('data-mineru-page-sizes', JSON.stringify({ 0: { width: 612, height: 792 } }))
    })
    expect(mockCreatePdfFigureCropper).toHaveBeenCalledWith('/api/paper_reader/task/task-paper/file/pdfhash.pdf')

    await showDesktopPanel(user, 'figures')
    const figuresPanel = screen.getByTestId('paper-reader-figures-panel')
    const figImg = await within(figuresPanel).findByRole('img', { name: 'Figure without stored image' })
    expect(figImg).toHaveAttribute('src', 'blob:cropped-paper-figure')
    expect(mockCropFigure).toHaveBeenCalledWith({
      pageIndex: 0,
      bbox: [40, 80, 320, 240],
      pageSize: { width: 612, height: 792 },
    })

    unmount()
    expect(mockDestroyCropper).toHaveBeenCalled()
  })

  it('keeps the page and does not reload it when a background refresh returns the same paper', async () => {
    let refreshDocuments!: (items: Array<Record<string, unknown>>) => void
    mockListPaperReaderDocuments.mockImplementation(
      (options?: { onBackgroundRefresh?: (items: Array<Record<string, unknown>>) => void }) => {
        refreshDocuments = options!.onBackgroundRefresh!
        return Promise.resolve([{ task_id: 'task-paper', file_name: 'paper.md', display_name: 'A Review', mtime: 1, created_at: '' }])
      },
    )
    renderPaperReader()
    await waitFor(() => {
      expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('# Paper markdown')
    })
    expect(mockGetPaperReaderTranslations).toHaveBeenCalledTimes(1)

    act(() => {
      refreshDocuments([{ task_id: 'task-paper', file_name: 'paper.md', display_name: 'A Review (renamed)', mtime: 2, created_at: '' }])
    })

    await waitFor(() => {
      expect(screen.getAllByText('A Review (renamed)').length).toBeGreaterThan(0)
    })
    expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('# Paper markdown')
    expect(mockGetPaperReaderMarkdownContent).toHaveBeenCalledTimes(1)
    expect(mockGetPaperReaderPdfManifest).toHaveBeenCalledTimes(1)
    expect(mockGetPaperReaderMineruLayout).toHaveBeenCalledTimes(1)
    expect(mockGetPaperReaderTranslations).toHaveBeenCalledTimes(1)
  })

  it('updates the paper list failure when the language changes without reloading the list', async () => {
    const locale = createLocaleI18n('zh')
    mockListPaperReaderDocuments.mockRejectedValueOnce(new Error('Failed to fetch'))
    renderPaperReader({ locale })
    const alerts = await screen.findAllByRole('alert')
    const alert = alerts.find((element) => element.textContent?.includes('论文列表加载失败'))
    if (!alert) throw new Error('Missing list load alert')
    expect(alert).toHaveTextContent('论文列表加载失败。网络请求失败。请检查网络连接后重试。')
    await act(async () => { await locale.changeLanguage('en') })
    expect(alert).toHaveTextContent('Failed to load papers. Failed to fetch. Check your network connection, then try again.')
    expect(mockListPaperReaderDocuments).toHaveBeenCalledTimes(1)
  })

  it.each(errorCases)('shows paper body load errors in Chinese for %s', async (message, expected) => {
    mockGetPaperReaderMarkdownContent.mockRejectedValueOnce(new Error(message))
    renderPaperReader({ locale: createLocaleI18n('zh') })
    expect(await screen.findByRole('alert')).toHaveTextContent(`论文正文加载失败。${expected}`)
  })

  it('shows an error panel with a retry button when the paper body fails to load', async () => {
    const reader = registerPaperReaderApi(new ApiClient())
    mockGetPaperReaderMarkdownContent.mockImplementation(reader.getPaperReaderMarkdownContent)
    mockGetPaperReaderMineruLayout.mockRejectedValueOnce(new Error('layout down'))
    const read = vi.fn().mockImplementation(async () => new Response('{}', { status: 503 }))
    vi.stubGlobal('fetch', (url: string) => url.includes('/markdown/') ? read() : Promise.resolve(new Response()))
    renderPaperReader()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Failed to load paper')
    expect(
      within(screen.getByTestId('paper-reader-markdown-content')).getByRole('heading', { level: 2, name: 'A Review on Large Language Models' }),
    ).toBeVisible()
    expect(screen.queryByTestId('markdown-renderer')).not.toBeInTheDocument()
    expect(read).toHaveBeenCalledTimes(2)
    read.mockResolvedValueOnce(new Response('# Paper markdown'))

    await userEvent.click(getButton(alert, 'Retry'))

    await waitFor(() => {
      expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('# Paper markdown')
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(mockGetPaperReaderMarkdownContent).toHaveBeenCalledTimes(2)
    await screen.findByText('Linked paper paragraph')
    expect(mockGetPaperReaderMineruLayout).toHaveBeenCalledTimes(2)
    expect(mockGetPaperReaderPdfManifest).toHaveBeenCalledTimes(1)
  })

  it('still renders the paper body when the manifest and layout requests fail', async () => {
    mockGetPaperReaderPdfManifest.mockRejectedValueOnce(new Error('manifest down'))
    mockGetPaperReaderMineruLayout.mockRejectedValueOnce(new Error('layout down'))
    renderPaperReader()

    await waitFor(() => {
      expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('# Paper markdown')
    })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Some materials could not be loaded.')
    await userEvent.click(getButton(alert, 'Retry'))
    await screen.findByText('Linked paper paragraph')
    expect(mockGetPaperReaderPdfManifest).toHaveBeenCalledTimes(2)
    expect(mockGetPaperReaderMineruLayout).toHaveBeenCalledTimes(2)
    expect(mockGetPaperReaderMarkdownContent).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  afterEach(() => {
    unmountPaperReader()
    setAccountSession(null)
    vi.unstubAllEnvs()
    setViewportWidth(originalInnerWidth)
    clearPaperLayoutStorage()
  })
  it('translates only the clicked MinerU block in the active Translate tool mode', async () => {
    mockGeneratePaperReaderTranslations.mockResolvedValueOnce({
      task_id: 'task-paper',
      file_name: 'paper.md',
      target_language: 'zh-CN',
      translations: { 'p1-b1': 'Translated paragraph' },
    })
    renderPaperReader()
    await screen.findByTestId('markdown-renderer')
    const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
    expect(getButton(document.body, 'Translate')).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByText('Linked paper paragraph'))
    await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(1))
    expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledWith(
      'task-paper',
      expect.objectContaining({
        file_name: 'paper.md',
        blocks: [expect.objectContaining({ id: 'p1-b1', text: 'Linked paper paragraph' })],
      }),
      { signal: expect.any(AbortSignal) },
    )
    expect(await screen.findByTestId('mock-translation')).toHaveTextContent('Translated paragraph')
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(getButton(document.body, 'Translate')).toHaveAttribute('aria-pressed', 'false')
    expect(within(tools).queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()
  })

  it('selects paper figures and tables from the MinerU model and runs contextual and lightbox actions', async () => {
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            { id: 'p1-text', pageIndex: 0, type: 'text', bbox: [0, 0, 10, 10], text: 'Body text' },
            {
              id: 'p1-figure',
              pageIndex: 0,
              type: 'image',
              bbox: [0, 10, 10, 20],
              text: 'Architecture diagram',
              imagePath: '/diagram.png',
            },
            { id: 'p1-table', pageIndex: 0, type: 'table', bbox: [0, 20, 10, 30], text: 'Result cell' },
          ],
        },
      ],
      source_file: null,
    })
    mockGeneratePaperReaderTranslations.mockResolvedValue({
      task_id: 'task-paper',
      file_name: 'paper.md',
      target_language: 'zh-CN',
      translations: {},
    })
    const user = userEvent.setup()
    renderPaperReader()

    const image = await screen.findByRole('img', { name: 'Architecture diagram' })
    await user.click(image)
    const figureGroup = await screen.findByRole('toolbar', { name: 'Figure tools' })
    expect(figureGroup).toHaveAttribute('data-contextual-kind', 'figure')
    const figure = image.closest('figure')
    expect(figure).toHaveClass('reading-contextual-selected')
    expect(getButton(figureGroup, 'Zoom in')).toBeInTheDocument()
    expect(getButton(figureGroup, 'Add to board')).toBeInTheDocument()

    await user.click(getButton(figureGroup, 'Add to board'))
    await waitFor(() =>
      expect(savedLensWorkspace().board).toEqual(
        expect.arrayContaining([expect.objectContaining({ blockId: 'p1-figure', kind: 'figure' })]),
      ),
    )

    await user.click(getButton(figureGroup, 'Zoom in'))
    const preview = await screen.findByRole('dialog', { name: 'Image preview' })
    const previewToolbar = within(preview).getByRole('toolbar', { name: 'Image actions' })
    expect(getButton(previewToolbar, 'Add to board')).toBeInTheDocument()
    expect(getButton(previewToolbar, 'Explain this image')).toBeInTheDocument()
    expect(getButton(previewToolbar, 'Copy image')).toBeInTheDocument()
    await user.click(getButton(previewToolbar, 'Close image preview'))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())

    await user.click(screen.getByText('Result cell'))
    const tableGroup = await screen.findByRole('toolbar', { name: 'Table tools' })
    expect(within(screen.getByTestId('markdown-renderer')).getByText('Result cell').closest('table')).toHaveClass(
      'reading-contextual-selected',
    )
    expect(tableGroup).toHaveAttribute('data-contextual-kind', 'table')
    expect(getButton(tableGroup, 'Translate table')).toBeInTheDocument()
    expect(getButton(tableGroup, 'Export CSV')).toBeInTheDocument()
    expect(getButton(tableGroup, 'Explain')).toBeInTheDocument()
    await user.click(getButton(tableGroup, 'Explain'))
    expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-auto-confirm', 'true')

    await user.click(screen.getByText('Body text'))
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Table tools' })).not.toBeInTheDocument())
  })

  it('reports a failed page action in the reader language and clears it on the next action or paper', async () => {
    mockListPaperReaderDocuments.mockResolvedValue([
      { task_id: 'task-paper', file_name: 'paper.md', display_name: 'First paper', mtime: 2, created_at: '' },
      { task_id: 'task-other', file_name: 'other.md', display_name: 'Other paper', mtime: 1, created_at: '' },
    ])
    mockGetPaperReaderMineruLayout.mockResolvedValue({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            {
              id: 'p1-figure',
              pageIndex: 0,
              type: 'image',
              bbox: [0, 10, 10, 20],
              text: 'Architecture diagram',
              imagePath: '/diagram.png',
            },
            {
              id: 'p1-table',
              pageIndex: 0,
              type: 'table',
              bbox: [0, 20, 10, 30],
              text: 'Result cell',
              html: '<table><tr><td>Result cell</td></tr></table>',
            },
          ],
        },
      ],
      source_file: null,
    })
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(items: Record<string, Promise<Blob>>) {
          Object.values(items).forEach((item) => void item.catch(() => undefined))
        }
      },
    )
    const user = userEvent.setup()
    const denied = () => Promise.reject(new Error('Write permission denied.'))
    Object.assign(navigator.clipboard, { write: vi.fn(denied) })
    renderPaperReader()

    const copyFigure = async () => {
      await user.click(await screen.findByRole('img', { name: 'Architecture diagram' }))
      await user.click(getButton(await screen.findByRole('toolbar', { name: 'Figure tools' }), 'Copy image'))
      expect(await screen.findByRole('alert')).toHaveTextContent(/^Copy image failed$/)
    }
    await copyFigure()

    await user.click(screen.getByText('Result cell'))
    const tableGroup = await screen.findByRole('toolbar', { name: 'Table tools' })
    const createUrl = vi
      .fn()
      .mockReturnValue('blob:table')
      .mockImplementationOnce(() => {
        throw new Error('Blob store is full.')
      })
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = createUrl
        static revokeObjectURL = vi.fn()
      },
    )
    await user.click(getButton(tableGroup, 'Export CSV'))
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Export CSV failed$/)

    await user.click(getButton(tableGroup, 'Export CSV'))
    expect(screen.queryByRole('alert')).toBeNull()

    await copyFigure()
    await user.click(screen.getByRole('button', { name: 'Other paper' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    vi.unstubAllGlobals()
  })

  it('clears a page error when preview copy runs and keeps preview failures in the dialog', async () => {
    mockGetPaperReaderMineruLayout.mockResolvedValue({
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
              text: 'Body text',
              isTranslatableText: true,
            },
            {
              id: 'p1-figure',
              pageIndex: 0,
              type: 'image',
              bbox: [0, 10, 10, 20],
              text: 'Architecture diagram',
              imagePath: '/diagram.png',
              isTranslatableText: false,
            },
          ],
        },
      ],
      source_file: null,
    })
    const png = new Blob(['png'], { type: 'image/png' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, blob: async () => png })),
    )
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(item: Record<string, Blob | Promise<Blob>>) {
          Object.assign(this, item)
        }
      },
    )
    const user = userEvent.setup()
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const successWrite = vi.fn(async ([item]: [Record<string, Blob | Promise<Blob>>]) => {
      await item['image/png']
    })
    const rejectedWrite = vi.fn().mockRejectedValue(new DOMException('denied', 'NotAllowedError'))
    let clipboardWrite: typeof successWrite = successWrite
    const setClipboardWrite = () =>
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: clipboardWrite } })
    let rejectTranslation: (reason: Error) => void = () => undefined
    const failTranslation = async () => {
      const before = mockGeneratePaperReaderTranslations.mock.calls.length
      mockGeneratePaperReaderTranslations.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectTranslation = reject
          }),
      )
      await user.click(getTranslationMenuItem('Full-text translation'))
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(before + 1))
      await act(async () => rejectTranslation(new Error('temporary provider failure')))
      expect(await screen.findByRole('alert')).toHaveTextContent(/temporary provider failure/)
    }
    const openPreview = async () => {
      await user.click(await screen.findByRole('img', { name: 'Architecture diagram' }))
      const figureGroup = await screen.findByRole('toolbar', { name: 'Figure tools' })
      await user.click(getButton(figureGroup, 'Zoom in'))
      return screen.findByRole('dialog', { name: 'Image preview' })
    }
    const closePreview = async (preview: HTMLElement) => {
      await user.click(getButton(preview, 'Close image preview'))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())
    }
    try {
      setClipboardWrite()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      await failTranslation()
      let preview = await openPreview()
      await user.click(getButton(within(preview).getByRole('toolbar', { name: 'Image actions' }), 'Copy image'))
      await waitFor(() => expect(successWrite).toHaveBeenCalledTimes(1))
      await act(async () => {
        await successWrite.mock.results[0].value
      })
      expect(screen.queryByRole('alert')).toBeNull()
      await closePreview(preview)

      await failTranslation()
      preview = await openPreview()
      clipboardWrite = rejectedWrite
      setClipboardWrite()
      await user.click(getButton(within(preview).getByRole('toolbar', { name: 'Image actions' }), 'Copy image'))
      const copyAlert = await within(preview).findByRole('alert')
      expect(copyAlert).toHaveTextContent('Clipboard permission denied')
      expect(screen.getAllByRole('alert')).toEqual([copyAlert])
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
      vi.unstubAllGlobals()
    }
  })

  it('stops a resumed full-text run with one click while the saved translations are still loading', async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    mockListPaperReaderDocuments.mockResolvedValue([
      { task_id: 'task-paper', file_name: 'paper.md', display_name: 'First paper', mtime: 2, created_at: '' },
      { task_id: 'task-other', file_name: 'other.md', display_name: 'Other paper', mtime: 1, created_at: '' },
    ])
    mockGeneratePaperReaderTranslations.mockImplementation(() => new Promise(() => undefined))
    mockGetPaperReaderTranslations.mockResolvedValue({ translations: {} })
    const user = userEvent.setup()
    renderPaperReader()
    await user.click(await findTranslationMenuItem('Full-text translation'))
    await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled())
    const { signal } = mockGeneratePaperReaderTranslations.mock.calls[0][2] as { signal: AbortSignal }

    await user.click(screen.getByRole('button', { name: 'Other paper' }))
    // Opening the paper reads the saved translations once; the resumed run's own read stays out.
    mockGetPaperReaderTranslations
      .mockResolvedValueOnce({ translations: {} })
      .mockImplementation(() => new Promise(() => undefined))
    await showDesktopPanel(user, 'files')
    await user.click(screen.getByRole('button', { name: 'First paper' }))
    await screen.findByTestId('markdown-renderer')
    await user.click(await findTranslationMenuItem('Stop translation'))

    await waitFor(() => expect(queryTranslationMenuItem('Stop translation')).toBeNull())
    expect(signal.aborted).toBe(true)
    expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).toBeNull()
  })

  it('shows the reason of a failure that happened while another paper was open', async () => {
    mockListPaperReaderDocuments.mockResolvedValue([
      { task_id: 'task-paper', file_name: 'paper.md', display_name: 'First paper', mtime: 2, created_at: '' },
      { task_id: 'task-other', file_name: 'other.md', display_name: 'Other paper', mtime: 1, created_at: '' },
    ])
    let reject!: (error: Error) => void
    mockGeneratePaperReaderTranslations.mockImplementationOnce(() => new Promise((_resolve, fail) => (reject = fail)))
    const user = userEvent.setup()
    renderPaperReader()

    await user.click(await screen.findByText('Linked paper paragraph'))
    await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledOnce())
    await user.click(screen.getByRole('button', { name: 'Other paper' }))
    await act(async () => reject(new Error('background request failed')))
    expect(screen.queryByRole('alert')).toBeNull()

    await showDesktopPanel(user, 'files')
    await user.click(screen.getByRole('button', { name: 'First paper' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('background request failed')
  })

  describe('highlighting while translations are hidden', () => {
    async function withWorkspace(extra: { notes?: Record<string, string>; board?: unknown[]; annotations?: unknown[] }) {
      lensServer.set('task-paper', {
        version: 1,
        workspace: { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' }, ...extra },
      })
    }

    const SOURCE = 'Linked paper paragraph'
    const TRANSLATED = '第一段论文译文内容'

    async function openTranslatedPaper(
      translations: Record<string, string> = { 'p1-b1': TRANSLATED, 'p1-b2': '第二段论文译文' },
    ) {
      rendererState.inlineTranslations = true
      mockGetPaperReaderTranslations.mockResolvedValue({ translations })
      const user = userEvent.setup()
      renderPaperReader()
      const paragraph = await screen.findByText(SOURCE, { selector: 'p' })
      const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
      await user.click(within(tools).getByRole('button', { name: 'Highlight' }))
      return { user, paragraph, translation: paragraph.querySelector('.immersive-translate-target-wrapper')! }
    }

    function drag(from: Node, fromOffset: number, to: Node, toOffset: number) {
      const range = document.createRange()
      range.setStart(from, fromOffset)
      range.setEnd(to, toOffset)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
      fireEvent.mouseUp(to.parentElement!)
    }

    const savedTexts = () =>
      (savedLensWorkspace().annotations as Array<{ selectedText: string }>).map((item) => item.selectedText)

    it('highlights and toggles only the original of a clicked paragraph', async () => {
      const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
      const { user, paragraph } = await openTranslatedPaper()
      await user.click(getTranslationMenuItem('Hide translation'))
      window.getSelection()?.removeAllRanges()

      fireEvent.click(paragraph)
      await waitFor(() => expect(savedTexts()).toEqual([SOURCE]))
      // The anchor ends before the translation, so showing it again leaves it unpainted.
      expect(savedLensWorkspace().annotations[0].anchor).toEqual(anchorIn('p1-b1', SOURCE))

      fireEvent.click(paragraph)
      await waitFor(() => expect(savedTexts()).toEqual([]))
      restoreRangeRect()
    })

    it(
      'keeps one record for a paragraph annotated and then highlighted with translations hidden first',
      async () => {
        const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
        const { user, paragraph } = await openTranslatedPaper()
        const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
        const annotate = async () => {
          await user.click(within(tools).getByRole('button', { name: 'Annotate' }))
          window.getSelection()?.removeAllRanges()
          fireEvent.click(paragraph)
          return screen.findByRole('textbox', { name: /note/i })
        }
        await user.click(getTranslationMenuItem('Hide translation'))
        await user.type(await annotate(), 'keep this')
        await user.click(screen.getByRole('button', { name: 'Save' }))

        await user.click(within(tools).getByRole('button', { name: 'Highlight' }))
        window.getSelection()?.removeAllRanges()
        fireEvent.click(paragraph)
        await waitFor(() =>
          expect(savedLensWorkspace().annotations).toEqual([
            expect.objectContaining({ color: 'yellow', noteText: 'keep this', selectedText: SOURCE }),
          ]),
        )

        await user.click(getTranslationMenuItem('Show translation'))
        expect(await annotate()).toHaveValue('keep this')
        restoreRangeRect()
      },
    )

    it('splits a highlight across paragraphs around the hidden translation', async () => {
      const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
      const { user, paragraph } = await openTranslatedPaper()
      const second = screen.getByText('Second paper paragraph', { selector: 'p' })
      await user.click(getTranslationMenuItem('Hide translation'))

      drag(paragraph.firstChild!, 7, second.firstChild!, 6)

      await waitFor(() => expect(savedTexts()).toEqual(['paper paragraph', 'Second']))
      restoreRangeRect()
    })

    async function openPinnedSecondParagraph() {
      const opened = await openTranslatedPaper({ 'p1-b1': TRANSLATED })
      const second = screen.getByText('Second paper paragraph', { selector: 'p' })
      const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
      await opened.user.click(within(tools).getByRole('button', { name: 'Annotate' }))
      window.getSelection()?.removeAllRanges()
      fireEvent.click(second)
      await opened.user.type(await screen.findByRole('textbox', { name: 'Selection note' }), 'pinned note')
      const popover = screen.getByTestId('paper-reader-selection-note-popover')
      await opened.user.click(within(popover).getByRole('button', { name: 'Pin' }))
      await screen.findByTestId('mock-board-p1-b2')
      await opened.user.click(within(tools).getByRole('button', { name: 'Highlight' }))
      window.getSelection()?.removeAllRanges()
      fireEvent.click(second)
      return { ...opened, second }
    }

    const savedRecords = () =>
      (savedLensWorkspace().annotations as Array<{ selectedText: string; noteText: string; color?: string }>).map(
        ({ selectedText, noteText, color }) => ({ selectedText, noteText, color }),
      )

    it('highlights and erases a pinned paragraph without its note box', async () => {
      const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
      const { user, second } = await openPinnedSecondParagraph()
      await waitFor(() =>
        expect(savedRecords()).toEqual([
          { selectedText: 'Second paper paragraph', noteText: 'pinned note', color: 'yellow' },
        ]),
      )
      expect(savedLensWorkspace().annotations[0].anchor).toEqual(anchorIn('p1-b2', 'Second paper paragraph'))

      await user.click(getTranslationMenuItem('Hide translation'))
      await user.click(screen.getByRole('button', { name: 'Eraser' }))
      window.getSelection()?.removeAllRanges()
      fireEvent.click(second)

      await waitFor(() =>
        expect(savedRecords()).toEqual([
          { selectedText: 'Second paper paragraph', noteText: 'pinned note', color: undefined },
        ]),
      )
      restoreRangeRect()
    })

    it('skips a note box that a drag crosses while keeping the translations in it', async () => {
      const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
      await withWorkspace({ board: [{ id: 'board-1', blockId: 'p1-b1', type: 'text', title: 'Pinned', createdAt: 1 }] })
      const { paragraph } = await openTranslatedPaper()
      await screen.findByTestId('mock-board-p1-b1')
      const second = screen.getByText('Second paper paragraph', { selector: 'p' })

      drag(paragraph.firstChild!, 0, second.firstChild!, 6)

      await waitFor(() => expect(savedTexts()).toEqual([`${SOURCE}${TRANSLATED}`, 'Second']))
      restoreRangeRect()
    })

    it(
      'reads only the clicked paragraph to highlight, erase and annotate with translations hidden',
      async () => {
        const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
        const blocks = Array.from({ length: 6 }, (_, index) => ({
          id: `p1-b${index + 1}`,
          pageIndex: 0,
          type: 'text',
          bbox: [0, index * 10, 10, index * 10 + 10] as [number, number, number, number],
          text: index === 0 ? SOURCE : `Paper paragraph ${index + 1}`,
          isTranslatableText: true,
        }))
        mockGetPaperReaderMineruLayout.mockResolvedValue({
          pages: [{ pageIndex: 0, width: 100, height: 100, blocks }],
          source_file: null,
        })
        // The first four paragraphs carry a note on the whole block; the clicked one and two others are pinned.
        await withWorkspace({
          annotations: blocks.slice(0, 4).map((block, index) => ({
            id: `note-${block.id}`,
            anchor: {
              start: anchorIn(block.id, block.text).start,
              end: anchorIn(block.id, `第${index + 1}段译文`, { part: 'translation' }).end,
            },
            blockIds: [block.id],
            selectedText: block.text,
            selectedHtml: block.text,
            noteText: `note ${index + 1}`,
            ...(index % 2 === 0 ? { color: 'yellow' } : {}),
            createdAt: index + 1,
          })),
          board: ['p1-b1', 'p1-b5', 'p1-b6'].map((blockId, index) => ({
            id: `board-${blockId}`,
            blockId,
            type: 'text',
            title: 'Pinned',
            createdAt: index + 1,
          })),
        })
        const { user } = await openTranslatedPaper(
          Object.fromEntries(blocks.map((block, index) => [block.id, `第${index + 1}段译文`])),
        )
        await screen.findByTestId('mock-board-p1-b5')
        const target = screen.getByText('Paper paragraph 5', { selector: 'p' })
        const tools = screen.getByRole('toolbar', { name: 'Paper tools' })
        await user.click(getTranslationMenuItem('Hide translation'))

        const passage = 'Paper paragraph 5'
        const targetRecords = () =>
          (savedLensWorkspace().annotations as Array<{ blockIds: string[]; selectedText: string; noteText: string }>)
            .filter((item) => item.blockIds.includes('p1-b5'))
            .map(({ selectedText, noteText }) => ({ selectedText, noteText }))
        const blocksReadByClick = async (settled: () => unknown) => {
          window.getSelection()?.removeAllRanges()
          const selectNode = vi.spyOn(Range.prototype, 'selectNode')
          fireEvent.click(target)
          await waitFor(settled)
          const read = selectNode.mock.calls.map(([node]) =>
            (node as Element).closest('[data-mineru-block-id]')?.getAttribute('data-mineru-block-id'),
          )
          selectNode.mockRestore()
          return [...new Set(read)]
        }
        const highlighted = () => expect(targetRecords()).toEqual([{ selectedText: passage, noteText: '' }])
        const cleared = () => expect(targetRecords()).toEqual([])

        expect(await blocksReadByClick(highlighted)).toEqual(['p1-b5'])
        expect(await blocksReadByClick(cleared)).toEqual(['p1-b5'])
        expect(await blocksReadByClick(highlighted)).toEqual(['p1-b5'])
        await user.click(screen.getByRole('button', { name: 'Eraser' }))
        expect(await blocksReadByClick(cleared)).toEqual(['p1-b5'])
        await user.click(within(tools).getByRole('button', { name: 'Annotate' }))
        expect(await blocksReadByClick(() => screen.getByRole('textbox', { name: 'Selection note' }))).toEqual([
          'p1-b5',
        ])
        await user.type(screen.getByRole('textbox', { name: 'Selection note' }), 'new note')
        await user.click(screen.getByRole('button', { name: 'Save' }))

        await waitFor(() => expect(targetRecords()).toEqual([{ selectedText: passage, noteText: 'new note' }]))
        expect(savedLensWorkspace().annotations).toHaveLength(5)
        restoreRangeRect()
      },
    )

    it('erasing the original of a highlight made with translations shown keeps its translated part', async () => {
      const restoreRangeRect = mockRangeRect(() => createDomRect(100, 120))
      const { user, paragraph, translation } = await openTranslatedPaper()
      drag(paragraph.firstChild!, 0, translation.firstChild!, 3)
      await waitFor(() => expect(savedTexts()).toEqual([`${SOURCE}第一段`]))

      await user.click(getTranslationMenuItem('Hide translation'))
      await user.click(screen.getByRole('button', { name: 'Eraser' }))
      window.getSelection()?.removeAllRanges()
      fireEvent.click(paragraph)

      await waitFor(() => expect(savedTexts()).toEqual(['第一段']))
      restoreRangeRect()
    })
  })

  it('reports 99% while one of 200 blocks still lacks a translation', async () => {
    const blocks = Array.from({ length: 200 }, (_, index) => ({
      id: `p1-n${index}`,
      pageIndex: 0,
      type: 'text',
      bbox: [0, index, 10, index + 1] as [number, number, number, number],
      text: `Sentence ${index}`,
      isTranslatableText: true,
    }))
    mockGetPaperReaderMineruLayout.mockResolvedValue({
      pages: [{ pageIndex: 0, width: 100, height: 100, blocks }],
      source_file: null,
    })
    mockGetPaperReaderTranslations.mockResolvedValue({
      translations: Object.fromEntries(blocks.slice(1).map((block) => [block.id, '译文'])),
    })
    renderPaperReader()

    const resume = await findTranslationMenuItem('Continue translation')
    expect(resume).toHaveTextContent('199/200')
  })

  it('keeps show, hide and delete for translations the current settings skip', async () => {
    mockGetPaperReaderTranslationSettings.mockResolvedValue({
      translate_tables: false,
      translate_mineru_non_translatable_text: true,
      table_skip_word_threshold: 3,
      force_translate_table_header_edges: true,
    })
    mockGetPaperReaderMineruLayout.mockResolvedValue({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            {
              id: 'p1-table',
              pageIndex: 0,
              type: 'table',
              bbox: [0, 0, 100, 100] as [number, number, number, number],
              text: '',
              html: '<table><tr><th>Model</th><th>Accuracy</th></tr></table>',
            },
          ],
        },
      ],
      source_file: null,
    })
    mockGetPaperReaderTranslations.mockResolvedValue({ translations: { 'p1-table:cell:0:0': '模型' } })
    renderPaperReader()

    expect(await findTranslationMenuItem('Hide translation')).toBeInTheDocument()
    expect(getTranslationMenuItem('Delete translation')).toBeEnabled()
    await waitFor(() =>
      expect(screen.getByTestId('markdown-renderer')).toHaveAttribute('data-retranslatable', ''),
    )
  })

  describe('a saved translation read that answers late', () => {
    const OLD = '旧译文'
    const NEW = '重新翻译的论文段落译文'

    function deferredRead() {
      let answer: (value: unknown) => void = () => undefined
      const promise = new Promise((resolve) => {
        answer = resolve
      })
      return { promise, answer: () => act(async () => answer({ translations: { 'p1-b1': OLD } })) }
    }

    async function startPreparing() {
      const read = deferredRead()
      mockGetPaperReaderTranslations
        .mockResolvedValueOnce({ translations: { 'p1-b1': OLD } })
        .mockReturnValueOnce(read.promise)
      const user = userEvent.setup()
      renderPaperReader()
      await user.click(await findTranslationMenuItem('Continue translation'))
      return { read, user }
    }

    it('leaves a retranslation made while the run is still preparing', async () => {
      const { read, user } = await startPreparing()
      await user.click(screen.getByRole('button', { name: /Retranslate block/ }))
      await waitFor(() => expect(screen.getByTestId('mock-translation')).toHaveTextContent(NEW))

      await read.answer()

      expect(screen.getByTestId('mock-translation')).toHaveTextContent(NEW)
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(1))
      expect(mockGeneratePaperReaderTranslations.mock.calls[0][1].blocks.map((block: { id: string }) => block.id)).toEqual(
        ['p1-b2'],
      )
    })

    it('does not bring back translations deleted while the paper was reloading', async () => {
      mockListPaperReaderDocuments.mockResolvedValue([
        { task_id: 'task-paper', file_name: 'paper.md', display_name: 'First paper', mtime: 2, created_at: '' },
        { task_id: 'task-other', file_name: 'other.md', display_name: 'Other paper', mtime: 1, created_at: '' },
      ])
      const read = deferredRead()
      let firstPaperReads = 0
      mockGetPaperReaderTranslations.mockImplementation(async (taskId: string) => {
        if (taskId !== 'task-paper') return { translations: {} }
        firstPaperReads += 1
        return firstPaperReads === 1 ? { translations: { 'p1-b1': OLD } } : read.promise
      })
      const user = userEvent.setup()
      renderPaperReader()
      expect(await screen.findByTestId('mock-translation')).toHaveTextContent(OLD)
      await user.click(screen.getByRole('button', { name: 'Other paper' }))
      await waitFor(() => expect(screen.queryByTestId('mock-translation')).toBeNull())
      await showDesktopPanel(user, 'files')
      await user.click(screen.getByRole('button', { name: 'First paper' }))

      await user.click(getTranslationMenuItem('Delete translation'))
      await user.click(screen.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(mockDeletePaperReaderTranslations).toHaveBeenCalled())
      await read.answer()

      await screen.findByTestId('markdown-renderer')
      expect(screen.queryByTestId('mock-translation')).toBeNull()
    })

    it('ends the local preparing state when another page stops the run', async () => {
      vi.stubEnv('VITE_AUTH_MODE', 'local')
      const { read } = await startPreparing()
      await waitFor(() =>
        expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).not.toBeNull(),
      )
      expect(mockGetPaperReaderTranslations).toHaveBeenCalledTimes(2)

      const key = paperReaderTranslationRunStorageKey(DEFAULT_PAPER_DOCUMENT_ID)
      window.localStorage.removeItem(key)
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key }))
      })

      await waitFor(() => expect(queryTranslationMenuItem('Stop translation')).toBeNull())
      await read.answer()
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
      expect(mockGeneratePaperReaderTranslations).not.toHaveBeenCalled()
    })

    it('ends the local preparing state when the reader opens another paper', async () => {
      vi.stubEnv('VITE_AUTH_MODE', 'local')
      mockListPaperReaderDocuments.mockResolvedValue([
        { task_id: 'task-paper', file_name: 'paper.md', display_name: 'First paper', mtime: 2, created_at: '' },
        { task_id: 'task-other', file_name: 'other.md', display_name: 'Other paper', mtime: 1, created_at: '' },
      ])
      const read = deferredRead()
      let firstPaperReads = 0
      mockGetPaperReaderTranslations.mockImplementation(async (taskId: string) => {
        if (taskId !== 'task-paper') return { translations: {} }
        firstPaperReads += 1
        return firstPaperReads === 1 ? { translations: { 'p1-b1': OLD } } : read.promise
      })
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await user.click(await findTranslationMenuItem('Continue translation'))
      await waitFor(() =>
        expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).not.toBeNull(),
      )
      expect(mockGetPaperReaderTranslations).toHaveBeenCalledTimes(2)

      await user.click(screen.getByRole('button', { name: 'Other paper' }))
      await waitFor(() =>
        expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).toBeNull(),
      )
      await read.answer()
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
      expect(mockGeneratePaperReaderTranslations).not.toHaveBeenCalled()
      expect(queryTranslationMenuItem('Stop translation')).not.toBeInTheDocument()
    })
  })

  it('previews a figure without a block without offering Add to board and adds the previewed figure rather than the selected one', async () => {
    mockGetPaperReaderMineruLayout.mockResolvedValueOnce({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: [
            {
              id: 'p1-fig-a',
              pageIndex: 0,
              type: 'image',
              bbox: [0, 0, 10, 10],
              text: 'Figure A',
              imagePath: '/figure-a.png',
            },
            {
              id: 'p1-fig-b',
              pageIndex: 0,
              type: 'image',
              bbox: [0, 10, 10, 20],
              text: 'Figure B',
              imagePath: '/figure-b.png',
            },
          ],
        },
      ],
      source_file: null,
    })
    const user = userEvent.setup()
    renderPaperReader()

    await user.click(await screen.findByRole('button', { name: 'Open preview without block' }))
    const unlinkedPreview = await screen.findByRole('dialog', { name: 'Image preview' })
    const unlinkedToolbar = within(unlinkedPreview).getByRole('toolbar', { name: 'Image actions' })
    expect(within(unlinkedToolbar).queryByRole('button', { name: 'Add to board' })).not.toBeInTheDocument()
    expect(within(unlinkedToolbar).getByRole('button', { name: 'Explain this image' })).toBeInTheDocument()
    await user.click(within(unlinkedToolbar).getByRole('button', { name: 'Close image preview' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())

    await user.click(screen.getByRole('img', { name: 'Figure A' }))
    await screen.findByRole('toolbar', { name: 'Figure tools' })
    await user.click(screen.getByRole('button', { name: 'Open preview for p1-fig-b' }))
    const preview = await screen.findByRole('dialog', { name: 'Image preview' })
    const previewToolbar = within(preview).getByRole('toolbar', { name: 'Image actions' })
    await user.click(within(previewToolbar).getByRole('button', { name: 'Add to board' }))

    await waitFor(() =>
      expect(savedLensWorkspace().board).toEqual(
        expect.arrayContaining([expect.objectContaining({ blockId: 'p1-fig-b', kind: 'figure' })]),
      ),
    )
    expect(savedLensWorkspace().board.some((item: { blockId?: string }) => item.blockId === 'p1-fig-a')).toBe(false)
  })

  describe('translation shared by two pages of one paper', () => {
    beforeEach(() => {
      vi.stubEnv('VITE_AUTH_MODE', 'local')
    })

    function deferredTranslations() {
      let answer: (translations: Record<string, string>) => void = () => undefined
      const promise = new Promise<{ translations: Record<string, string> }>((resolve) => {
        answer = (translations) => resolve({ translations })
      })
      return {
        promise,
        answer: (translations: Record<string, string> = {}) => act(async () => answer(translations)),
      }
    }

    it('stops the remaining cells of a named table translation and offers Full-text at the same time', async () => {
      mockGetPaperReaderMineruLayout.mockResolvedValue({
        pages: [
          {
            pageIndex: 0,
            width: 100,
            height: 100,
            blocks: [
              {
                id: 'p1-table',
                pageIndex: 0,
                type: 'table',
                bbox: [0, 0, 100, 100],
                text: 'Table result',
                html: `<table>
                  <tr><td>Alpha beta gamma delta</td><td>Epsilon zeta eta theta</td></tr>
                  <tr><td>Iota kappa lambda mu</td><td>Nu xi omicron pi</td></tr>
                </table>`,
              },
            ],
          },
        ],
        source_file: null,
      })
      const pending: Array<() => void> = []
      mockGeneratePaperReaderTranslations.mockImplementation(
        (_taskId: string, request: { blocks: Array<{ id: string }> }) => {
          const blockId = request.blocks[0].id
          return new Promise((resolve) => {
            pending.push(() => resolve({ translations: { [blockId]: `译文 ${blockId}` } }))
          })
        },
      )
      const user = userEvent.setup()
      renderPaperReader()
      await user.click(await screen.findByText('Table result'))
      await user.click(getButton(await screen.findByRole('toolbar', { name: 'Table tools' }), 'Translate table'))
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(3))
      const sent = mockGeneratePaperReaderTranslations.mock.calls.length

      const menu = openTranslationMenu()
      expect(menuItem(menu, 'Full-text translation')).toBeInTheDocument()
      await user.click(requireMenuItem(menu, 'Stop translation'))
      await waitFor(() => expect(queryTranslationMenuItem('Stop translation')).toBeNull())

      await act(async () => {
        pending.forEach((resolve) => resolve())
        await Promise.resolve()
      })
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(sent)
    })

    it('stops another page’s named queue from the translation menu', async () => {
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      const key = `paper-reader-translation-queue:other-page:${DEFAULT_PAPER_DOCUMENT_ID}`
      window.localStorage.setItem(key, '1')
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key }))
      })

      await user.click(await findTranslationMenuItem('Stop translation'))

      await waitFor(() => expect(window.localStorage.getItem(key)).toBeNull())
      await waitFor(() => expect(queryTranslationMenuItem('Stop translation')).toBeNull())
    })

    it('leaves out a paragraph that failed on another page while the full-text run prepares', async () => {
      const read = deferredTranslations()
      mockGetPaperReaderTranslations
        .mockResolvedValueOnce({ translations: {} })
        .mockReturnValueOnce(read.promise)
      mockGeneratePaperReaderTranslations.mockImplementation(
        async (_taskId: string, request: { blocks: Array<{ id: string }> }) => ({
          translations: { [request.blocks[0].id]: `译文 ${request.blocks[0].id}` },
        }),
      )
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await user.click(await findTranslationMenuItem('Full-text translation'))
      await waitFor(() => expect(mockGetPaperReaderTranslations).toHaveBeenCalledTimes(2))
      const run = readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)
      if (!run) throw new Error('Expected a translation run record while preparing')
      writePaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID, {
        ...run,
        failures: { 'p1-b2': { key: 'Translation model refused to translate' } },
      })

      await read.answer()
      await waitFor(() => expect(mockGeneratePaperReaderTranslations).toHaveBeenCalled())
      await waitFor(() => expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)).toBeNull())

      const requestedIds = mockGeneratePaperReaderTranslations.mock.calls.flatMap(([, request]) =>
        (request as { blocks: Array<{ id: string }> }).blocks.map((block) => block.id),
      )
      expect(requestedIds).toEqual(['p1-b1'])
    })

    it('shows a paragraph retried on another page without requesting it again', async () => {
      mockGeneratePaperReaderTranslations.mockImplementation(
        (_taskId: string, request: { blocks: Array<{ id: string }> }) => {
          const blockId = request.blocks[0].id
          if (blockId === 'p1-b2') {
            return Promise.resolve({
              translations: {},
              failures: { 'p1-b2': 'Translation model refused to translate' },
            })
          }
          return new Promise(() => undefined)
        },
      )
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await user.click(await findTranslationMenuItem('Full-text translation'))

      expect(await screen.findByTestId('failed-translation-p1-b2')).toHaveTextContent(
        'Translation model refused to translate',
      )
      await waitFor(() =>
        expect(readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)?.failures).toHaveProperty('p1-b2'),
      )
      const run = readPaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID)
      if (!run) throw new Error('Expected a translation run record while running')
      mockGetPaperReaderTranslations.mockResolvedValue({ translations: { 'p1-b2': '另一页重试译文' } })
      writePaperReaderTranslationRun(DEFAULT_PAPER_DOCUMENT_ID, { ...run, failures: {} })
      const key = paperReaderTranslationRunStorageKey(DEFAULT_PAPER_DOCUMENT_ID)
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key }))
      })

      expect(await screen.findByTestId('mock-translation-2')).toHaveTextContent('另一页重试译文')
      await waitFor(() => expect(screen.queryByTestId('failed-translation-p1-b2')).toBeNull())
      const blockTwoRequests = mockGeneratePaperReaderTranslations.mock.calls.filter(
        ([, request]) => (request as { blocks: Array<{ id: string }> }).blocks[0].id === 'p1-b2',
      )
      expect(blockTwoRequests).toHaveLength(1)
    })
  })

  describe('document find', () => {
    function stubFindHighlights() {
      const registry = new Map<string, { ranges: Range[] }>()
      const sets = new Map<string, number>()
      const originals = (['CSS', 'Highlight'] as const).map(
        (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
      )
      class MockHighlight {
        ranges: Range[]
        constructor(...ranges: Range[]) {
          this.ranges = ranges
        }
      }
      Object.defineProperty(globalThis, 'CSS', {
        configurable: true,
        value: {
          highlights: {
            set(name: string, highlight: { ranges: Range[] }) {
              sets.set(name, (sets.get(name) ?? 0) + 1)
              registry.set(name, highlight)
            },
            delete(name: string) {
              registry.delete(name)
            },
            clear() {
              registry.clear()
            },
          },
        },
      })
      Object.defineProperty(globalThis, 'Highlight', { configurable: true, value: MockHighlight })
      return {
        painted: (name: string) => registry.get(name)?.ranges.map((range) => range.toString()),
        current: (name: string) => registry.get(name)?.ranges[0],
        sets: (name: string) => sets.get(name) ?? 0,
        restore: () => {
          for (const [name, descriptor] of originals) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor)
            else Reflect.deleteProperty(globalThis, name)
          }
        },
      }
    }

    function openPaperFind(scroll: HTMLElement): HTMLInputElement {
      fireEvent.keyDown(scroll, { key: 'f', ctrlKey: true })
      return screen.getByRole('searchbox', { name: 'Find in paper' }) as HTMLInputElement
    }

    it('searches the rendered paper text, cycles counts and scrolls the hit to the upper third', async () => {
      mockGetPaperReaderMarkdownContent.mockResolvedValueOnce('# Paper note\n\nlook here look there')
      const highlights = stubFindHighlights()
      const restoreRange = mockRangeRect(() => createDomRect(500, 520))
      try {
        renderPaperReader()
        await screen.findByTestId('markdown-renderer')
        const scroll = screen.getByTestId('paper-reader-markdown-scroll')
        const scrollTo = vi.fn()
        scroll.scrollTo = scrollTo
        Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 400 })
        scroll.getBoundingClientRect = () => createDomRect(100, 500)

        const input = openPaperFind(scroll)
        expect(input).toHaveFocus()
        fireEvent.change(input, { target: { value: 'look' } })
        expect(await screen.findByText('1 of 2')).toBeInTheDocument()
        await waitFor(() => expect(highlights.painted('note-search-match')).toEqual(['look']))
        expect(highlights.painted('note-search-all')).toEqual(['look', 'look'])
        expect(scrollTo).toHaveBeenCalledWith({ top: 260, behavior: 'instant' })

        fireEvent.keyDown(input, { key: 'Enter' })
        expect(screen.getByText('2 of 2')).toBeInTheDocument()
        fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
        expect(screen.getByText('1 of 2')).toBeInTheDocument()
        fireEvent.keyDown(input, { key: 'Escape' })
        expect(screen.queryByRole('searchbox')).toBeNull()
        expect(highlights.painted('note-search-all')).toBeUndefined()
      } finally {
        restoreRange()
        highlights.restore()
      }
    })

    it('searches shown translations and recomputes when translations toggle or the font size changes', async () => {
      rendererState.inlineTranslations = true
      mockGetPaperReaderTranslations.mockResolvedValueOnce({ translations: { 'p1-b1': '第一段译文' } })
      const highlights = stubFindHighlights()
      try {
        const user = userEvent.setup()
        renderPaperReader()
        await screen.findByText('第一段译文')
        const scroll = screen.getByTestId('paper-reader-markdown-scroll')
        scroll.scrollTo = vi.fn()

        const input = openPaperFind(scroll)
        fireEvent.change(input, { target: { value: '译文' } })
        expect(await screen.findByText('1 of 1')).toBeInTheDocument()
        await waitFor(() => expect(highlights.painted('note-search-match')).toEqual(['译文']))

        await user.click(getTranslationMenuItem('Hide translation'))
        expect(await screen.findByText('No matches')).toBeInTheDocument()
        expect(highlights.painted('note-search-all')).toBeUndefined()

        await user.click(getTranslationMenuItem('Show translation'))
        expect(await screen.findByText('1 of 1')).toBeInTheDocument()
        await waitFor(() => expect(highlights.painted('note-search-match')).toEqual(['译文']))

        fireEvent.change(input, { target: { value: 'markdown' } })
        expect(await screen.findByText('1 of 1')).toBeInTheDocument()
        const before = highlights.sets('note-search-match')
        fireEvent.click(getFontMenuItem('Increase font size'))
        await waitFor(() => expect(highlights.sets('note-search-match')).toBeGreaterThan(before))
        expect(screen.getByText('1 of 1')).toBeInTheDocument()
      } finally {
        highlights.restore()
      }
    })

    it('finds lazily rendered blocks and jumps to them', async () => {
      mockGetPaperReaderMarkdownContent.mockResolvedValueOnce('# Paper note\n\ntarget one')
      const highlights = stubFindHighlights()
      try {
        renderPaperReader()
        await screen.findByTestId('markdown-renderer')
        const scroll = screen.getByTestId('paper-reader-markdown-scroll')
        const scrollTo = vi.fn()
        scroll.scrollTo = scrollTo
        const input = openPaperFind(scroll)
        fireEvent.change(input, { target: { value: 'target' } })
        expect(await screen.findByText('1 of 1')).toBeInTheDocument()

        scrollTo.mockClear()
        const renderer = screen.getByTestId('markdown-renderer')
        const lazy = document.createElement('p')
        lazy.textContent = 'target two'
        renderer.appendChild(lazy)
        expect(await screen.findByText('1 of 2')).toBeInTheDocument()
        fireEvent.keyDown(input, { key: 'Enter' })
        expect(screen.getByText('2 of 2')).toBeInTheDocument()
        await waitFor(() =>
          expect(highlights.current('note-search-match')?.startContainer.textContent).toBe('target two'),
        )
        expect(scrollTo).toHaveBeenCalled()

        fireEvent.change(input, { target: { value: 'lateword' } })
        expect(await screen.findByText('No matches')).toBeInTheDocument()
        scrollTo.mockClear()
        const later = document.createElement('p')
        later.textContent = 'a lateword block'
        renderer.appendChild(later)
        expect(await screen.findByText('1 of 1')).toBeInTheDocument()
        await waitFor(() =>
          expect(highlights.current('note-search-match')?.startContainer.textContent).toBe('a lateword block'),
        )
        expect(scrollTo).toHaveBeenCalled()
      } finally {
        highlights.restore()
      }
    })

    it('keeps highlights accurate after a table re-renders', async () => {
      const highlights = stubFindHighlights()
      try {
        renderPaperReader()
        await screen.findByTestId('markdown-renderer')
        const scroll = screen.getByTestId('paper-reader-markdown-scroll')
        scroll.scrollTo = vi.fn()
        const input = openPaperFind(scroll)
        fireEvent.change(input, { target: { value: 'cell' } })
        expect(await screen.findByText('No matches')).toBeInTheDocument()

        const renderer = screen.getByTestId('markdown-renderer')
        const table = document.createElement('table')
        table.innerHTML = '<tbody><tr><td>cell</td></tr></tbody>'
        renderer.appendChild(table)
        expect(await screen.findByText('1 of 1')).toBeInTheDocument()
        const firstText = table.querySelector('td')?.firstChild
        await waitFor(() => expect(highlights.current('note-search-match')?.startContainer).toBe(firstText))
        expect(highlights.painted('note-search-all')).toEqual(['cell'])

        table.innerHTML = '<tbody><tr><td>cell again</td></tr></tbody>'
        const secondText = table.querySelector('td')?.firstChild
        await waitFor(() => {
          expect(highlights.current('note-search-match')?.startContainer).toBe(secondText)
          expect(highlights.painted('note-search-match')).toEqual(['cell'])
        })
        expect(highlights.painted('note-search-all')).toEqual(['cell'])
        expect(screen.getByText('1 of 1')).toBeInTheDocument()
      } finally {
        highlights.restore()
      }
    })

    it('closes find and clears highlights when switching papers', async () => {
      mockListPaperReaderDocuments.mockResolvedValueOnce([
        { task_id: 'task-a', file_name: 'paper.md', display_name: 'Paper A', mtime: 2, created_at: '' },
        { task_id: 'task-b', file_name: 'paper.md', display_name: 'Paper B', mtime: 1, created_at: '' },
      ])
      mockGetPaperReaderMarkdownContent.mockImplementation((taskId: string) =>
        Promise.resolve(taskId === 'task-a' ? 'Paper A markdown' : 'Paper B markdown'),
      )
      const highlights = stubFindHighlights()
      try {
        const user = userEvent.setup()
        renderPaperReader()
        await screen.findByText('Paper A markdown')
        const scroll = screen.getByTestId('paper-reader-markdown-scroll')
        scroll.scrollTo = vi.fn()
        const input = openPaperFind(scroll)
        fireEvent.change(input, { target: { value: 'Paper A' } })
        expect(await screen.findByText('1 of 1')).toBeInTheDocument()

        await user.click(getButton(document.body, 'Paper B'))
        await screen.findByText('Paper B markdown')
        expect(screen.queryByRole('searchbox')).toBeNull()
        expect(highlights.painted('note-search-all')).toBeUndefined()
      } finally {
        highlights.restore()
      }
    })

    it('ignores IME composition until it ends', async () => {
      mockGetPaperReaderMarkdownContent.mockResolvedValueOnce('# Paper note\n\nalpha beta alpha')
      const highlights = stubFindHighlights()
      try {
        renderPaperReader()
        await screen.findByTestId('markdown-renderer')
        const scroll = screen.getByTestId('paper-reader-markdown-scroll')
        scroll.scrollTo = vi.fn()
        const input = openPaperFind(scroll)
        fireEvent.change(input, { target: { value: 'alpha' } })
        expect(await screen.findByText('1 of 2')).toBeInTheDocument()
        fireEvent.keyDown(input, { key: 'Enter' })
        expect(screen.getByText('2 of 2')).toBeInTheDocument()
        const current = highlights.current('note-search-match')

        fireEvent.compositionStart(input)
        fireEvent.change(input, { target: { value: 'beta' } })
        fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
        expect(input).toHaveValue('beta')
        expect(screen.getByText('2 of 2')).toBeInTheDocument()
        expect(highlights.current('note-search-match')).toBe(current)
        fireEvent.compositionEnd(input)
        expect(await screen.findByText('1 of 1')).toBeInTheDocument()
        await waitFor(() => expect(highlights.painted('note-search-match')).toEqual(['beta']))
      } finally {
        highlights.restore()
      }
    })

    it('returns focus to where it was on Escape', async () => {
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      const scroll = screen.getByTestId('paper-reader-markdown-scroll')
      scroll.scrollTo = vi.fn()
      const control = screen.getByRole('button', { name: 'Font size' })
      control.focus()
      const input = openPaperFind(control)
      expect(input).toHaveFocus()
      fireEvent.keyDown(input, { key: 'Escape' })
      expect(screen.queryByRole('searchbox')).toBeNull()
      expect(control).toHaveFocus()
    })

    it('leaves Ctrl+F inside the PDF panel to the PDF viewer', async () => {
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await showDesktopPanel(user, 'pdf')
      const pdf = screen.getByTestId('sidebar-pdf-viewer')
      pdf.focus()
      expect(fireEvent.keyDown(pdf, { key: 'f', ctrlKey: true })).toBe(true)
      expect(screen.queryByRole('searchbox')).toBeNull()

      const scroll = screen.getByTestId('paper-reader-markdown-scroll')
      scroll.scrollTo = vi.fn()
      expect(fireEvent.keyDown(scroll, { key: 'f', ctrlKey: true })).toBe(false)
      expect(screen.getByRole('searchbox')).toHaveFocus()
    })

    it('prefills a single-line selection and ignores a multi-line one', async () => {
      mockGetPaperReaderMarkdownContent.mockResolvedValueOnce('# Paper note\n\nselect this phrase')
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      const scroll = screen.getByTestId('paper-reader-markdown-scroll')
      scroll.scrollTo = vi.fn()
      const renderer = screen.getByTestId('markdown-renderer')
      const textNode = renderer.querySelector('button')?.firstChild as Text
      const range = document.createRange()
      const start = textNode.data.indexOf('select this')
      range.setStart(textNode, start)
      range.setEnd(textNode, start + 'select this'.length)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)

      const input = openPaperFind(scroll)
      expect(input).toHaveValue('select this')
      fireEvent.keyDown(input, { key: 'Escape' })
      const multiline = document.createRange()
      multiline.selectNodeContents(textNode)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(multiline)
      const reopened = openPaperFind(scroll)
      expect(reopened).toHaveValue('')
    })
  })

  describe('global search', () => {
    const groups = (...entries: Array<{ type: string; items: Array<Record<string, unknown>> }>) => ({
      query: 'query',
      limit: 5,
      groups: entries.map((entry) => ({
        type: entry.type,
        status: 'ok',
        next_cursor: null,
        items: entry.items.map((item) => ({ type: entry.type, id: 'x', title: 'T', ...item })),
      })),
    })

    it('opens from the title-row magnifier and Cmd/Ctrl+K', async () => {
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      const statusBar = screen.getByTestId('paper-reader-markdown-statusbar')
      const search = getButton(statusBar, 'Search')
      expect(search).toHaveAttribute('aria-keyshortcuts', 'Meta+K Control+K')
      await user.click(search)
      expect(screen.getByRole('dialog', { name: 'Quick switcher' })).toBeVisible()
      expect(screen.getByRole('combobox', { name: 'Quick switcher' })).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('dialog', { name: 'Quick switcher' })).not.toBeInTheDocument()
      await user.keyboard('{Control>}k{/Control}')
      expect(screen.getByRole('dialog', { name: 'Quick switcher' })).toBeVisible()
      await user.keyboard('{Escape}')
    })

    it('searches this paper first and lands the selected occurrence in the find bar', async () => {
      mockGetPaperReaderMarkdownContent.mockResolvedValueOnce(
        '# Paper\n\nfirst token here\n\nsecond token here',
      )
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await user.keyboard('{Control>}k{/Control}')
      await user.type(screen.getByRole('combobox', { name: 'Quick switcher' }), 'token')
      expect(await screen.findByText('This document (2 matches)')).toBeVisible()
      const list = screen.getByRole('listbox')
      const options = within(list).getAllByRole('option')
      expect(options[0]).toHaveTextContent('first token here')
      expect(options[1]).toHaveTextContent('second token here')
      expect(options[2]).toHaveTextContent('View all in this document')

      await user.click(options[1])
      expect(screen.queryByRole('dialog', { name: 'Quick switcher' })).not.toBeInTheDocument()
      const findInput = await screen.findByRole('searchbox', { name: 'Find in paper' })
      expect(findInput).toHaveValue('token')
      expect(await screen.findByText('2 of 2')).toBeVisible()
      expect(screen.getByTestId('markdown-renderer').parentElement).toHaveAttribute(
        'data-note-search-match',
        'token',
      )
    })

    it('shows this paper’s matches only for its own course when filtering search', async () => {
      mockListCourses.mockResolvedValue([
        { id: 'os', name: 'Operating Systems' },
        { id: 'ml', name: 'Machine Learning' },
      ])
      mockListPaperReaderDocuments.mockResolvedValue([
        { task_id: 'task-paper', file_name: 'paper.md', display_name: 'Scheduling', mtime: 1, created_at: '', course_id: 'os' },
      ])
      mockGetPaperReaderMarkdownContent.mockResolvedValue('# Scheduling\n\nprocess queue')
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await user.keyboard('{Control>}k{/Control}')
      await user.type(screen.getByRole('combobox', { name: 'Quick switcher' }), 'queue')
      const course = screen.getByRole('combobox', { name: 'Course' })
      await user.selectOptions(course, 'os')
      expect(screen.getByText(/This document/)).toBeVisible()
      await user.selectOptions(course, 'ml')
      expect(screen.queryByText(/This document/)).not.toBeInTheDocument()
    })

    it('opens the find bar when the chosen paper result matches its body', async () => {
      mockListPaperReaderDocuments.mockResolvedValue([
        { task_id: 'task-paper', file_name: 'paper.md', display_name: 'First Paper', mtime: 2, created_at: '' },
        { task_id: 'task-b', file_name: 'paper.md', display_name: 'Second Paper', mtime: 1, created_at: '' },
      ])
      mockGetPaperReaderMarkdownContent.mockImplementation(async (taskId: string) =>
        taskId === 'task-paper' ? '# First\n\nnothing here' : '# Second\n\nquantum protons here',
      )
      mockSearchAll.mockResolvedValue(
        groups({ type: 'paper', items: [{ id: 'task-b', title: 'Second Paper' }] }),
      )
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await user.keyboard('{Control>}k{/Control}')
      await user.type(screen.getByRole('combobox', { name: 'Quick switcher' }), 'protons')
      await user.click(await screen.findByRole('option', { name: /Second Paper/ }))

      await waitFor(() =>
        expect(screen.getByTestId('chat-interface')).toHaveAttribute(
          'data-resource-scope',
          expect.stringContaining('"task_id":"task-b"'),
        ),
      )
      const findInput = await screen.findByRole('searchbox', { name: 'Find in paper' })
      expect(findInput).toHaveValue('protons')
      expect(await screen.findByText('1 of 1')).toBeVisible()
    })

    it('carries the find query into unified search and closes the find bar', async () => {
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      const scroll = screen.getByTestId('paper-reader-markdown-scroll')
      scroll.scrollTo = vi.fn()
      fireEvent.keyDown(scroll, { key: 'f', ctrlKey: true })
      const findInput = await screen.findByRole('searchbox', { name: 'Find in paper' })
      fireEvent.change(findInput, { target: { value: 'protons' } })
      await user.click(await screen.findByRole('button', { name: 'Search all notes and papers' }))
      expect(screen.queryByRole('searchbox', { name: 'Find in paper' })).not.toBeInTheDocument()
      const input = await screen.findByRole('combobox', { name: 'Quick switcher' })
      expect(input).toHaveValue('protons')
      expect(input).toHaveFocus()
      expect(input.selectionStart).toBe(0)
      expect(input.selectionEnd).toBe(7)
    })

    it('leaves Ctrl+F in a modal dialog to the dialog', async () => {
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      const dialog = document.createElement('dialog')
      dialog.open = true
      const button = document.createElement('button')
      button.textContent = 'Inside modal'
      dialog.appendChild(button)
      document.body.appendChild(dialog)
      try {
        fireEvent.keyDown(button, { key: 'f', ctrlKey: true })
        expect(screen.queryByRole('searchbox', { name: 'Find in paper' })).not.toBeInTheDocument()
      } finally {
        dialog.remove()
      }
    })

    it('jumps to note, knowledge and conversation results at their destinations', async () => {
      const user = userEvent.setup()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')

      const openSearch = async (query: string, response: ReturnType<typeof groups>) => {
        mockSearchAll.mockResolvedValueOnce(response)
        await user.keyboard('{Control>}k{/Control}')
        const field = screen.getByRole('combobox', { name: 'Quick switcher' })
        fireEvent.change(field, { target: { value: query } })
        await waitFor(() => expect(mockSearchAll).toHaveBeenCalledWith(expect.objectContaining({ q: query })))
        await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option').length).toBeGreaterThan(0))
      }

      mockNavigate.mockClear()
      await openSearch(
        'target phrase',
        groups({
          type: 'note',
          items: [
            {
              id: 'task-9/note.md',
              task_id: 'task-9',
              file_name: 'note.md',
              title: 'Note hit',
              snippet: 'target phrase here',
              note_type: 'markdown',
            },
          ],
        }),
      )
      await user.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Note hit/ }))
      await waitFor(() =>
        expect(mockNavigate).toHaveBeenCalledWith('/html-notes?note=task-9', {
          state: {
            searchResult: {
              item: expect.objectContaining({ type: 'note', task_id: 'task-9', snippet: 'target phrase here' }),
              query: 'target phrase',
            },
          },
        }),
      )

      await openSearch('readings', groups({ type: 'folder', items: [{ id: 'f-1', title: 'Readings' }] }))
      await user.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Readings/ }))
      await waitFor(() =>
        expect(mockNavigate).toHaveBeenCalledWith('/html-notes', {
          state: { searchResult: { item: expect.objectContaining({ type: 'folder', id: 'f-1' }), query: 'readings' } },
        }),
      )

      await openSearch('entropy', groups({ type: 'knowledge', items: [{ id: 'k1', title: 'Entropy' }] }))
      await user.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Entropy/ }))
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/knowledge?q=Entropy'))

      await openSearch(
        'chat',
        groups({
          type: 'conversation',
          items: [{ id: 'conv-1', title: 'Note chat', note_id: 'task-9', note_kind: 'note', message_count: 2 }],
        }),
      )
      await user.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Note chat/ }))
      await waitFor(() =>
        expect(mockNavigate).toHaveBeenCalledWith('/html-notes?note=task-9&panel=chat&conversation=conv-1'),
      )

      await openSearch(
        'paper chat',
        groups({
          type: 'conversation',
          items: [
            {
              id: 'conv-2',
              title: 'Paper chat',
              note_id: 'task-paper',
              note_kind: 'paper',
              message_count: 4,
            },
          ],
        }),
      )
      await user.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Paper chat/ }))
      await waitFor(() =>
        expect(screen.getByTestId('chat-interface')).toHaveAttribute(
          'data-open-session',
          expect.stringContaining('conv-2'),
        ),
      )
    })

    it('reveals a paper folder result on this page after clearing the filters', async () => {
      mockListCourses.mockResolvedValue([
        { id: 'os', name: 'Operating Systems', sort_order: 0, prerequisite_ids: [], created_at: '', updated_at: '' },
      ])
      mockListPaperFolders.mockResolvedValue([
        {
          id: 'f1',
          name: 'Readings',
          sort_order: 0,
          is_collapsed: true,
          course_id: null,
          version: 2,
          created_at: '',
          updated_at: '',
        },
      ])
      mockUpdatePaperFolder.mockResolvedValue({
        id: 'f1',
        name: 'Readings',
        sort_order: 0,
        is_collapsed: false,
        course_id: null,
        version: 2,
        created_at: '',
        updated_at: '',
      })
      mockSearchAll.mockResolvedValue(
        groups({ type: 'folder', items: [{ id: 'f1', title: 'Readings', folder_kind: 'paper' }] }),
      )
      const user = userEvent.setup()
      mockNavigate.mockClear()
      renderPaperReader()
      await screen.findByTestId('markdown-renderer')
      await waitFor(() =>
        expect(document.querySelector('[data-folder-head="f1"]')).not.toBeNull(),
      )

      await user.click(getButton(document.body, 'Filter and search'))
      await user.type(screen.getByRole('searchbox', { name: 'Search paper titles' }), 'Alpha')
      await user.click(screen.getByRole('menuitemradio', { name: 'Operating Systems' }))
      await user.keyboard('{Escape}')

      await user.keyboard('{Control>}k{/Control}')
      await user.type(screen.getByRole('combobox', { name: 'Quick switcher' }), 'readings')
      await user.click(
        await within(await screen.findByRole('listbox')).findByRole('option', { name: /Readings/ }),
      )

      await waitFor(() =>
        expect(document.querySelector<HTMLElement>('[data-folder-head="f1"]')?.className).toContain('ring-ring'),
      )
      expect(mockUpdatePaperFolder).toHaveBeenCalledWith('f1', { base_version: 2, is_collapsed: false })
      expect(mockNavigate).not.toHaveBeenCalled()

      await user.click(getButton(document.body, 'Filter and search'))
      expect(screen.getByRole('searchbox', { name: 'Search paper titles' })).toHaveValue('')
      expect(screen.getByRole('menuitemradio', { name: 'All courses' })).toHaveAttribute('aria-checked', 'true')
    })
  })

})
