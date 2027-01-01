import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { BrowserRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { Suspense, cloneElement, lazy, useState } from 'react'
import userEvent from '@testing-library/user-event'
import { HtmlNotes } from './HtmlNotes'
import { useNoteManagement, type UseNoteManagementReturn } from './useNoteManagement'
import { publishNoteBodyChanged } from '../../components/AgentProposals/proposalEvents'
import type { DeleteConfirmDialog } from '../../components/DeleteConfirmDialog'
import { WorkspaceExitProvider, useWorkspaceNavigation } from '../../contexts/WorkspaceExitContext'
import { NoteBatchError } from '../../services/noteBatch'
import { ApiClient, ApiError } from '../../services/api/client'
import { restoreNoteVersion, type NoteContent } from '../../services/noteContentService'
import { registerHtmlNotesApi } from '../../services/api/htmlNotesApi'
import type { ComponentProps, ReactElement } from 'react'
import type { ChatResourceScope } from '../../services/api'
import type { NoteWriteback } from '../../types/noteWriteback'
import {
  NOTES_LAYOUT_STORAGE_KEY,
  defaultLayout,
  isPanelVisible,
  layoutReducer,
  parseStoredLayout,
  serializeLayout,
} from '../../components/Workbench/workbenchLayout'

import { renderSlotTree, settleLazyContent, type SlotPropsBundle } from '../../test/slotHarness'
import { openVibeSelection } from '../../lib/vibeSelectionBridge'
import { writeHistoryReadingPosition } from './noteReadingPosition'
import { noteLabel } from '../../components/sidebarNotes'
import { createLocaleI18n } from '../../test/localeI18n'
import { TEST_PANEL_METAS } from '../../test/workbenchFixture'

type Renderable = ReactElement | ((slotProps: SlotPropsBundle) => ReactElement)

const render = (ui: Renderable) => {
  const wrap = (element: Renderable, slotProps: SlotPropsBundle) => (
    <BrowserRouter>
      <WorkspaceExitProvider>
        {typeof element === 'function'
          ? element(slotProps)
          : cloneElement(element as ReactElement<Record<string, unknown>>, { ...slotProps })}
      </WorkspaceExitProvider>
    </BrowserRouter>
  )
  const view = renderSlotTree((slotProps) => wrap(ui, slotProps))
  return {
    ...view,
    rerender(next: Renderable) {
      view.rerender((slotProps) => wrap(next, slotProps))
    },
  }
}

function LeaveProbe() {
  const { navigate } = useWorkspaceNavigation()
  return (
    <button type="button" onClick={() => navigate('/courses')}>
      Leave workspace
    </button>
  )
}

vi.mock('../../contexts/TokenContext', () => ({ useToken: () => ({ balance: 200, loading: false }) }))

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, params?: Record<string, any>) => {
      if (params) {
        return key.replace(/\{\{(\w+)\}\}/g, (_, k) => params[k] || '')
      }
      return key
    },
  }),
}))

// --- Mock the hooks used by HtmlNotes (hoisted to allow dynamic control) ---

const { mockNoteManagement, mockNoteGeneration, mockNoteDownload, mockNoteManagementOptions } = vi.hoisted(() => {
  const makeNoteManagement = () => ({
    notes: [] as any[],
    setNotes: vi.fn(),
    selectedNoteId: null as string | null,
    setSelectedNoteId: vi.fn(),
    loadingNotes: false,
    notesLoaded: true,
    notesError: null as unknown,
    isDialogOpen: false,
    setIsDialogOpen: vi.fn(),
    selectedNote: null as any,
    isNoteEditEnabled: false,
    noteContentData: null as UseNoteManagementReturn['noteContentData'],
    setNoteContentData: vi.fn(),
    loadingNoteContent: false,
    deleteDialogOpen: false,
    noteToDelete: null as UseNoteManagementReturn['noteToDelete'],
    isDeleting: false,
    quotedContext: null,
    quotedContextVersion: 0,
    autoConfirmQuotedContext: false,
    imageDescriptions: { slides: null, frames: null },
    fetchNotes: vi.fn(),
    refreshNotes: vi.fn(),
    retryLoadNoteContent: vi.fn(),
    reloadNoteContent: vi.fn(),
    refreshOpenNote: vi.fn(),
    handleSelectNote: vi.fn(),
    handleConversationCreated: vi.fn(),
    handleRenameNote: vi.fn().mockResolvedValue(undefined),
    handleDuplicateNote: vi.fn().mockResolvedValue(undefined),
    handleBatchNotes: vi.fn(),
    handleDeleteNoteRequest: vi.fn(),
    handleDeleteNoteCancel: vi.fn(),
    handleDeleteGeneratingNote: vi.fn(),
    handleDeleteGeneratingNoteConfirm: vi.fn(),
    handleClearQuotedContext: vi.fn(),
    handleConfirmQuotedContext: vi.fn(),
    handleEditorTextSelect: vi.fn(),
    handleAttachQuotedContext: vi.fn(),
    activeConversationId: null,
    chatSelection: { model: 'gpt-4', provider: '', thinking: '', select: vi.fn() },
  })

  const makeNoteGeneration = () => ({
    generatingNotes: [] as any[],
    setGeneratingNotes: vi.fn(),
    selectedGeneratingNoteId: null as string | null,
    setSelectedGeneratingNoteId: vi.fn(),
    selectedGeneratingNote: undefined as any,
    retrySelection: null,
    handleRetryModelSelect: vi.fn(),
    generationTasks: {
      cancel: vi.fn(),
      release: vi.fn(),
      isDeleted: vi.fn(() => false),
      isStopped: vi.fn(() => false),
      signalFor: vi.fn(),
    },
    handleCreateNote: vi.fn(),
    handleEnrichNote: vi.fn().mockResolvedValue(undefined),
    handleRetryStage: vi.fn(),
    handleFailedImagesUpdate: vi.fn(),
    handleRetryOutlineReview: vi.fn(),
    handleOutlineReviewDraftChange: vi.fn(),
    handleSelectGeneratingNote: vi.fn(),
    recoverActiveTasks: vi.fn(),
  })

  const makeNoteDownload = () => ({
    isDownloading: false,
    handleDownloadNote: vi.fn(),
    handleDownloadBatch: vi.fn(),
  })

  return {
    mockNoteManagement: makeNoteManagement(),
    mockNoteGeneration: makeNoteGeneration(),
    mockNoteDownload: makeNoteDownload(),
    mockNoteManagementOptions: {
      current: null as { editorRef?: { current: unknown }; onEditorReload?: () => void } | null,
    },
  }
})

vi.mock('./useNoteManagement', () => ({
  useNoteManagement: vi.fn((options) => {
    mockNoteManagementOptions.current = options
    return mockNoteManagement
  }),
}))

vi.mock('./useNoteGeneration', () => ({
  useNoteGeneration: () => mockNoteGeneration,
}))

vi.mock('./useNoteDownload', () => ({
  BATCH_EXPORT_NOTE_LIMIT: 100,
  useNoteDownload: () => mockNoteDownload,
}))

const mockMoveToFolder = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const mockMoveToCourse = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const mockUpdateNoteInCache = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const mockFetchFolders = vi.hoisted(() => vi.fn())
type MockFolder = {
  id: string
  name: string
  course_id: string | null
  is_collapsed: boolean
  sort_order: number
  created_at: string
  updated_at: string
}
const mockFolderState = vi.hoisted(() => ({ current: [] as MockFolder[] }))
const mockToggleFolderCollapse = vi.hoisted(() => vi.fn())

vi.mock('./useFolders', () => ({
  useFolders: () => ({
    folders: mockFolderState.current,
    fetchFolders: mockFetchFolders,
    createFolder: vi.fn(),
    renameFolder: vi.fn(),
    deleteFolder: vi.fn(),
    toggleFolderCollapse: mockToggleFolderCollapse,
    moveNoteToFolder: mockMoveToFolder,
    reorderNotes: vi.fn(),
  }),
}))

vi.mock('../../contexts/ModelCatalogContext', () => {
  const catalog = { sources: [], status: 'ready', error: null, refresh: async () => undefined }
  return {
    useModelCatalog: () => catalog,
    useOptionalModelCatalog: () => catalog,
  }
})

const mockClearMarkdownCache = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))

const fetchNotesList = vi.hoisted(() => vi.fn().mockResolvedValue([]))
const fetchAllPagesJson = vi.hoisted(() => vi.fn().mockResolvedValue(null))

// Mock CacheContext
vi.mock('../../contexts/CacheContext', () => ({
  useCache: () => ({
    clearMarkdownCache: mockClearMarkdownCache,
    updateNoteInCache: mockUpdateNoteInCache,
    fetchNotesList,
    removeNoteFromCache: vi.fn(),
    fetchMarkdownContent: vi.fn().mockResolvedValue(''),
    fetchAllPagesJson,
  }),
}))

const {
  mockGetPdfManifest,
  mockAttachSharedPdf,
  mockGetNoteMap,
  mockScanNoteSuggestions,
  mockGetMineruLayout,
  mockGetVideoManifest,
  mockListCourses,
  mockGetSourceChange,
} = vi.hoisted(() => ({
  mockGetPdfManifest: vi.fn(),
  mockAttachSharedPdf: vi.fn(),
  mockGetNoteMap: vi.fn(),
  mockScanNoteSuggestions: vi.fn(async () => ({ state: 'idle', job_id: null })),
  mockGetMineruLayout: vi.fn(),
  mockGetVideoManifest: vi.fn(),
  mockListCourses: vi.fn().mockResolvedValue([]),
  mockGetSourceChange: vi.fn().mockResolvedValue({ changed: false, kinds: [], changed_at: null }),
}))

vi.mock('@panzoom/panzoom', () => vi.importActual('@panzoom/panzoom/dist/panzoom.es.js'))
vi.mock('../../services/api', async () => {
  const { authFetch } = await import('../../services/api/client')
  class ApiError extends Error {
    statusCode = 0
    statusText = ''
    detail = ''
    headers = new Headers()
  }
  return {
    API_BASE_URL: 'https://api.example.com',
    ApiError,
    authFetch,
    getAuthHeaders: () => ({ Authorization: 'Bearer test-token' }),
    apiService: {
      getPdfManifest: mockGetPdfManifest,
      getMineruLayout: mockGetMineruLayout,
      getVideoManifest: mockGetVideoManifest,
      attachSharedPdf: mockAttachSharedPdf,
      getNoteMap: mockGetNoteMap,
      scanNoteSuggestions: mockScanNoteSuggestions,
      searchNotes: mockSearchNotes,
      searchAll: mockSearchAll,
      listCourses: mockListCourses,
      moveNoteToCourse: mockMoveToCourse,
      getSourceChange: mockGetSourceChange,
      listPaperFolders: vi.fn().mockResolvedValue([]),
    },
  }
})

const mockSearchNotes = vi.hoisted(() => vi.fn().mockResolvedValue({ results: [], has_more: false }))
const mockSearchAll = vi.hoisted(() => vi.fn().mockResolvedValue({ query: '', limit: 5, groups: [] }))

/** Enters a quick switcher query and runs out its debounce. */
async function enterSwitcherQuery(query: string) {
  const input = screen.getByRole('combobox', { name: 'Quick switcher' })
  vi.useFakeTimers()
  try {
    fireEvent.change(input, { target: { value: query } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
  } finally {
    vi.useRealTimers()
  }
}

async function openSearchHit(query = 'target phrase') {
  mockSearchAll.mockResolvedValue({
    query,
    limit: 5,
    groups: [{ type: 'note', status: 'ok', next_cursor: null, items: [searchHit()] }],
  })
  await userEvent.keyboard('{Control>}k{/Control}')
  await enterSwitcherQuery(query)
  const list = () => within(screen.getByRole('listbox'))
  await waitFor(() => expect(list().getByRole('option', { name: /First/ })).toBeVisible())
  await userEvent.click(list().getByRole('option', { name: /First/ }))
}

async function openSwitcherWith(item: Record<string, unknown>, query = 'entropy') {
  mockSearchAll.mockResolvedValue({
    query,
    limit: 5,
    groups: [{ type: item.type, status: 'ok', next_cursor: null, items: [{ id: 'x', title: 'T', ...item }] }],
  })
  await userEvent.keyboard('{Control>}k{/Control}')
  await enterSwitcherQuery(query)
  await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option').length).toBeGreaterThan(0))
  await userEvent.click(
    within(screen.getByRole('listbox')).getByRole('option', { name: new RegExp(item.title as string) }),
  )
}
const mockUseIsMobile = vi.hoisted(() => vi.fn(() => false))

// Mock useIsMobile
vi.mock('../../hooks/useIsMobile', () => ({
  useIsMobile: () => mockUseIsMobile(),
}))

const mockUseOnboarding = vi.hoisted(() => vi.fn())

// Mock useOnboarding
vi.mock('../../hooks/useOnboarding', () => ({
  useOnboarding: mockUseOnboarding,
}))

// Mock TiptapEditor
vi.mock('../../components/TiptapEditor', () => ({
  TiptapEditorRef: {},
}))

const mockNotifications = vi.hoisted(() => ({
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  notifyInfo: vi.fn(),
  removeNotification: vi.fn(),
}))

// Mock NotificationSystem
vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => mockNotifications,
}))

vi.mock('../../components/SidebarPdfViewer/SidebarPdfViewer', () => ({
  SidebarPdfViewer: ({
    pdfUrl,
    jumpRequest,
    onMissingRetry,
  }: {
    pdfUrl: string
    jumpRequest: { page: number; requestId: number } | null
    onMissingRetry?: (page: number) => void
  }) => (
    <div data-testid="sidebar-pdf-viewer" data-jump-page={jumpRequest?.page ?? ''}>
      {pdfUrl}
      {onMissingRetry && (
        <button type="button" onClick={() => onMissingRetry(Number(jumpRequest?.page ?? 1))}>
          Retry missing PDF
        </button>
      )}
    </div>
  ),
}))

// Mock JSZip
vi.mock('jszip', () => ({
  default: vi.fn().mockImplementation(() => ({
    file: vi.fn(),
    generateAsync: vi.fn().mockResolvedValue(new Blob(['test'], { type: 'application/zip' })),
  })),
}))

const sidebarBatch = vi.hoisted(() => ({
  current: null as null | ((ids: string[], action: string, targetId?: string | null) => Promise<string[]>),
}))
const sidebarActions = vi.hoisted(() => ({
  renameNote: null as null | ((noteId: string, newTitle: string) => Promise<void>),
  duplicateNote: null as null | ((noteId: string) => Promise<void>),
  moveNoteToFolder: null as null | ((noteId: string, folderId: string | null) => Promise<void>),
  moveNoteToCourse: null as null | ((noteId: string, courseId: string | null) => Promise<void>),
}))
const sidebarExport = vi.hoisted(() => ({ current: null as null | ((ids: string[]) => void) }))
const invokeBatch = (ids: string[], action: string, targetId?: string | null) => {
  if (!sidebarBatch.current) throw new Error('Missing sidebar batch handler')
  return sidebarBatch.current(ids, action, targetId)
}
const invokeExport = (ids: string[]) => {
  if (!sidebarExport.current) throw new Error('Missing sidebar export handler')
  sidebarExport.current(ids)
}

// Mock Sidebar component
vi.mock('../../components/Sidebar', () => ({
  Sidebar: ({
    onNewNote,
    onDropFiles,
    onBatchNotes,
    onExportNotes,
    onSelectNote,
    onDeleteNote,
    onRefresh,
    onTrashRestored,
    onRenameNote,
    onDuplicateNote,
    onMoveNoteToFolder,
    notes,
    loadingNotes,
    notesError,
    courseScope,
  }: {
    onNewNote: (folderId?: string) => void
    onDropFiles: (files: File[]) => void
    onBatchNotes: (ids: string[], action: string, targetId?: string | null) => Promise<string[]>
    onExportNotes?: (ids: string[]) => void
    onSelectNote: (id: string) => void
    onDeleteNote?: (noteId: string, noteTitle: string) => void
    onRefresh?: () => void
    onTrashRestored?: (kind: 'note' | 'folder' | 'course' | 'study_branch' | 'knowledge_relation') => void
    onRenameNote?: (noteId: string, newTitle: string) => Promise<void>
    onDuplicateNote?: (noteId: string) => Promise<void>
    onMoveNoteToFolder?: (noteId: string, folderId: string | null) => Promise<void>
    notes: any[]
    loadingNotes?: boolean
    notesError?: unknown
    courseScope?: {
      currentCourseId: string | null
      courses: { id: string; name: string }[]
      onSelectCourse: (courseId: string | null) => void
      onMoveNoteToCourse?: (noteId: string, courseId: string | null) => Promise<void>
      moveError?: string | null
    }
  }) => {
    sidebarBatch.current = onBatchNotes
    sidebarExport.current = onExportNotes ?? null
    sidebarActions.renameNote = onRenameNote ?? null
    sidebarActions.duplicateNote = onDuplicateNote ?? null
    sidebarActions.moveNoteToFolder = onMoveNoteToFolder ?? null
    sidebarActions.moveNoteToCourse = courseScope?.onMoveNoteToCourse ?? null
    return (
      <div data-testid="sidebar">
        <h2>HTML Notes</h2>
        <button onClick={() => onNewNote()}>create at top</button>
        <button onClick={() => onNewNote('f1')}>create in f1</button>
        <button onClick={() => onNewNote('f2')}>create in f2</button>
        <button onClick={() => onDropFiles([new File(['pdf'], 'lecture.pdf')])}>drop lecture</button>
        {notesError instanceof Error && <p>{notesError.message}</p>}
        {courseScope?.moveError ? (
          <p data-testid="move-error" role="alert">
            {courseScope.moveError}
          </p>
        ) : null}
        {courseScope?.courses.map((course) => (
          <button
            key={course.id}
            data-testid={`switch-course-${course.id}`}
            onClick={() => courseScope.onSelectCourse(course.id)}
          >
            {course.name}
          </button>
        ))}
        <button
          onClick={() =>
            void onBatchNotes(
              notes.map((n) => n.id),
              'delete',
            ).catch(() => {})
          }
        >
          Trash selection
        </button>
        {onTrashRestored && (
          <>
            <button data-testid="trash-restored" onClick={() => onTrashRestored('folder')}>
              Trash restored
            </button>
            <button data-testid="study-branch-restored" onClick={() => onTrashRestored('study_branch')}>
              Study branch restored
            </button>
            <button data-testid="relation-restored" onClick={() => onTrashRestored('knowledge_relation')}>
              Relation restored
            </button>
          </>
        )}
        {onRefresh && (
          <button onClick={onRefresh} disabled={loadingNotes}>
            {loadingNotes ? 'Loading...' : 'Refresh'}
          </button>
        )}
        {notes.map((note: any) => (
          <div key={note.id} data-testid={`note-item-${note.id}`}>
            <button data-testid={`select-note-${note.id}`} onClick={() => onSelectNote(note.id)}>
              {noteLabel(note)}
            </button>
            {onDeleteNote && (
              <button data-testid={`delete-note-${note.id}`} onClick={() => onDeleteNote(note.id, note.title)}>
                Delete
              </button>
            )}
          </div>
        ))}
      </div>
    )
  },
}))

// Mock ChatInterface component
const chatWriteback = vi.hoisted(() => ({ current: undefined as undefined | NoteWriteback }))
const chatNoteActions = vi.hoisted(() => ({
  current: {} as {
    onNoteSaved?: (note: { taskId: string; fileName: string; title: string }) => void
    onOpenNote?: (note: { taskId: string; fileName: string; title: string }) => void | Promise<void>
  },
}))
vi.mock('../../components/ChatInterface', () => ({
  ChatInterface: ({
    resourceScope,
    noteWriteback,
    onNoteSaved,
    onOpenNote,
    openSession,
    noteId,
    selection,
    surface,
    opening,
  }: {
    resourceScope?: ChatResourceScope
    noteWriteback?: NoteWriteback
    onNoteSaved?: (note: { taskId: string; fileName: string; title: string }) => void
    onOpenNote?: (note: { taskId: string; fileName: string; title: string }) => void | Promise<void>
    openSession?: { sessionId: string; nonce: number } | null
    noteId?: string | null
    selection?: { model: string; provider: string; thinking: string }
    surface?: 'note' | 'paper'
    opening?: { failed: boolean; retry: () => void } | null
  }) => {
    chatWriteback.current = noteWriteback
    chatNoteActions.current = { onNoteSaved, onOpenNote }
    return (
      <div
        data-testid="chat-interface"
        data-note-id={noteId ?? ''}
        data-resource-scope={resourceScope ? JSON.stringify(resourceScope) : ''}
        data-has-writeback={noteWriteback ? 'true' : 'false'}
        data-open-session={openSession ? JSON.stringify(openSession) : ''}
        data-selected-model={selection?.model ?? ''}
        data-provider={selection?.provider ?? ''}
        data-surface={surface ?? ''}
        data-opening={opening ? (opening.failed ? 'failed' : 'loading') : 'none'}
      >
        Chat
        {opening && (
          <button type="button" data-testid="chat-opening-retry" onClick={opening.retry}>
            Retry chat opening
          </button>
        )}
      </div>
    )
  },
}))

// Mock the Vibe Study panel: its own tests cover generation; here it shows what the page hands it.
vi.mock('../../components/VibeStudy/VibeStudyPanel', () => ({
  VibeStudyPanel: ({
    scope,
    deepLearn,
    studySelection,
    onSelectNode,
  }: {
    studySelection?: { text: string }
    scope: ChatResourceScope | null
    deepLearn: { pointId: string; term: string } | null
    onSelectNode?: () => void
  }) => (
    <div
      data-testid="vibe-study-panel"
      data-study-text={studySelection?.text}
      data-scope={scope ? JSON.stringify(scope) : ''}
      data-deep-learn={deepLearn ? `${deepLearn.pointId}:${deepLearn.term}` : ''}
    >
      <h2>Vibe Study</h2>
      <button type="button" role="tab" aria-label="Deep dive" onClick={() => onSelectNode?.()}>
        Deep dive
      </button>
    </div>
  ),
}))

// Mock NewNoteDialog component
vi.mock('../../components/NewNoteDialog', () => ({
  NewNoteDialog: ({
    topic,
    initialFiles,
    onClose,
    onSubmit,
  }: {
    topic?: string
    initialFiles?: unknown[]
    onClose: () => void
    onSubmit?: (options: { files: never[]; noteModel: string; language: string }) => void | Promise<void>
  }) => {
    const [submitError, setSubmitError] = useState<string | null>(null)
    const submit = async () => {
      setSubmitError(null)
      try {
        await onSubmit?.({ files: [], noteModel: 'note-model', language: '中文' })
      } catch (cause) {
        setSubmitError(cause instanceof Error ? cause.message : String(cause))
      }
    }
    return (
      <div data-testid="new-note-dialog" data-topic={topic ?? ''} data-files={String(initialFiles?.length ?? 0)}>
        <button type="button" onClick={onClose}>
          cancel new note
        </button>
        <button type="button" onClick={() => void submit()}>
          submit new note
        </button>
        {submitError && <p role="alert">{submitError}</p>}
      </div>
    )
  },
}))

// Mock EnrichNoteDialog component; its own tests cover form behavior.
const enrichDialogControl = vi.hoisted(() => ({
  confirm: null as null | ((recording: File, model: string, provider: string) => Promise<void>),
}))
vi.mock('./EnrichNoteDialog', () => ({
  EnrichNoteDialog: ({
    isOpen,
    onClose,
    onConfirm,
    suggestPoints,
  }: {
    isOpen: boolean
    onClose: () => void
    onConfirm: (recording: File, model: string, provider: string) => void | Promise<void>
    suggestPoints?: boolean
  }) => {
    const [submitError, setSubmitError] = useState<string | null>(null)
    if (!isOpen) return null
    enrichDialogControl.confirm = async (recording, model, provider) => {
      setSubmitError(null)
      try {
        await onConfirm(recording, model, provider)
      } catch (cause) {
        setSubmitError(cause instanceof Error ? cause.message : String(cause))
      }
    }
    return (
      <div data-testid="enrich-note-dialog" data-suggest-points={String(suggestPoints)}>
        <button type="button" onClick={onClose}>
          close enrich
        </button>
        <button
          type="button"
          onClick={() =>
            void enrichDialogControl.confirm?.(new File(['audio'], 'lecture.mp3'), 'lecture-model', 'lecture-endpoint')
          }
        >
          confirm enrich
        </button>
        {submitError && <p role="alert">{submitError}</p>}
      </div>
    )
  },
}))

// Mock DeleteConfirmDialog component
vi.mock('../../components/DeleteConfirmDialog', () => ({
  DeleteConfirmDialog: ({
    isOpen,
    noteTitle,
    dialogTitle,
    recovery,
    description,
    onConfirm,
    onCancel,
    isDeleting,
  }: ComponentProps<typeof DeleteConfirmDialog>) => {
    if (!isOpen) return null
    return (
      <div data-testid="delete-confirm-dialog">
        <h2>{dialogTitle ?? 'Delete Note'}</h2>
        <span>{recovery}</span>
        {description && <p data-testid="delete-description">{description}</p>}
        <span data-testid="delete-note-title">{noteTitle}</span>
        <button data-testid="confirm-delete" onClick={onConfirm} disabled={isDeleting}>
          {isDeleting ? 'Deleting...' : 'Confirm Delete'}
        </button>
        <button data-testid="cancel-delete" onClick={onCancel} disabled={isDeleting}>
          Cancel
        </button>
      </div>
    )
  },
}))

vi.mock('../../services/noteContentService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/noteContentService')>()),
  restoreNoteVersion: vi.fn(),
}))

// Mock NoteContentPanel
const editorSave = vi.hoisted(() => ({
  current: null as null | (() => Promise<boolean>),
  onChange: null as null | ((update: (previous: NoteContent | null) => NoteContent | null) => void),
}))
const editorEdits = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
const readingPositionControl = vi.hoisted(() => ({
  report: null as null | ((taskId: string, position: Record<string, unknown>) => void),
}))
vi.mock('./NoteContentPanel', () => ({
  NoteContentPanel: ({
    tiptapEditorRef,
    onNoteContentDataChange,
    onRetryStage,
    onFailedImagesRetry,
    searchRequest,
    onMineruBlockClick,
    editorReloadKey,
    noteContentData,
    noteContentError,
    onRetryLoadNoteContent,
    mineruBlocks,
    selectedNote,
    renderSlot,
    openPanel,
    isPanelVisible,
    setUrlNode,
    mobilePanel,
    onReadingPositionChange,
    courseEmpty,
    initialNotesError,
    onNewNote,
    selectedGeneratingNoteId,
    onAddToChat,
  }: any) => {
    tiptapEditorRef.current = editorSave.current ? { save: editorSave.current, ...editorEdits.current } : null
    editorSave.onChange = onNoteContentDataChange
    readingPositionControl.report = (taskId, position) => onReadingPositionChange?.(taskId, position)
    const [showTerm, setShowTerm] = useState(false)
    const owner = {
      t: (key: string) => key,
      openPanel: openPanel ?? (() => undefined),
      isPanelVisible: isPanelVisible ?? (() => false),
      setUrlNode: setUrlNode ?? (() => undefined),
      mobilePanel: mobilePanel ?? null,
      taskId: selectedNote?.taskId ?? null,
    }
    return (
      <div
        data-testid="note-content-panel"
        data-search-request={JSON.stringify(searchRequest ?? null)}
        data-editor-reload-key={String(editorReloadKey ?? 0)}
        data-note-content={noteContentData?.content}
        data-blocks={mineruBlocks?.length}
        data-note-version={String(noteContentData?.version ?? '')}
      >
        {noteContentData?.content ? <div className="markdown-renderer">{noteContentData.content}</div> : null}
        {selectedGeneratingNoteId && (
          <>
            <button onClick={() => onRetryStage(selectedGeneratingNoteId, 'slides')}>Retry slides</button>
            <button onClick={() => onFailedImagesRetry(selectedGeneratingNoteId)}>Retry images</button>
          </>
        )}
        {noteContentError && <button onClick={onRetryLoadNoteContent}>Retry body</button>}
        <button
          type="button"
          onClick={() => {
            openVibeSelection({ text: 'lecture passage', start: 11 }, owner.taskId ?? '')
            owner.openPanel('vibe')
            owner.setUrlNode(undefined, 'vibe')
          }}
        >
          Ask Vibe Study
        </button>
        <button type="button" onClick={() => setShowTerm(true)}>
          Gradient descent
        </button>
        <button
          type="button"
          onClick={() => onAddToChat?.({ html: '<p>quoted words</p>', text: 'quoted words' })}
        >
          Add to Chat
        </button>
        {showTerm && (
          <div role="dialog" aria-label="Gradient descent">
            {renderSlot?.('term.action', {
              ...owner,
              pointId: 'point-7',
              term: 'Gradient descent',
              close: () => setShowTerm(false),
              explain: { status: 'absent', open: false, activate: () => undefined },
            })}
          </div>
        )}
        <button onClick={() => onMineruBlockClick?.('p0-b0', 'note')}>Open source block p0-b0</button>
        {!selectedNote &&
          !selectedGeneratingNoteId &&
          (initialNotesError ? (
            <button type="button" onClick={initialNotesError.retry}>
              {initialNotesError.cause.message}
            </button>
          ) : courseEmpty ? (
            <>
              <p>No notes in this course yet</p>
              <button type="button" onClick={onNewNote}>
                Upload materials
              </button>
            </>
          ) : (
            <p>No note selected</p>
          ))}
      </div>
    )
  },
}))

const searchResult = vi.hoisted(() => ({
  current: { task_id: 'task-1', file_name: 'note.md', title: 'First', snippet: 'target phrase' },
}))

const historyDialogControl = vi.hoisted(() => ({
  onRestored: null as null | ((taskId: string, result: { success: true; version: number; content: string }) => void),
}))
vi.mock('./NoteHistoryDialog', () => ({
  NoteHistoryDialog: ({
    isOpen,
    selectedNote,
    onRestored,
  }: {
    isOpen: boolean
    selectedNote: { taskId?: string } | null
    onRestored: (taskId: string, result: { success: true; version: number; content: string }) => void
  }) => {
    historyDialogControl.onRestored = onRestored
    if (!isOpen) return null
    return (
      <div role="dialog" aria-label="Version history">
        <button
          data-testid="confirm-restore"
          onClick={() =>
            onRestored(selectedNote?.taskId ?? '', {
              success: true,
              version: 7,
              content: '# Restored',
            })
          }
        >
          restore
        </button>
      </div>
    )
  },
}))
// The unified note hit the quick switcher serves for the phrase 'target phrase'.
const searchHit = () => ({
  type: 'note' as const,
  id: `${searchResult.current.task_id}/${searchResult.current.file_name}`,
  task_id: searchResult.current.task_id,
  file_name: searchResult.current.file_name,
  title: searchResult.current.title,
  snippet: searchResult.current.snippet,
  note_type: 'markdown' as const,
})

// Mock NoteToolbar
vi.mock('./NoteToolbar', () => ({
  NoteToolbar: ({
    selectedNote,
    selectedGeneratingNote,
    onOpenHistory,
    onRegenerateNote,
    onOpenFormat,
    onEnrichNote,
  }: {
    selectedNote?: unknown
    selectedGeneratingNote?: unknown
    onOpenHistory?: () => void
    onRegenerateNote?: () => void
    onOpenFormat?: () => void
    onEnrichNote?: () => void
  }) => {
    if (!selectedNote || selectedGeneratingNote) return null
    return (
      <div data-testid="note-toolbar">
        {onOpenFormat ? (
          <button data-testid="open-format-menu" onClick={() => onOpenFormat()}>
            format
          </button>
        ) : null}
        {onRegenerateNote ? (
          <button data-testid="regenerate-note" onClick={() => onRegenerateNote()}>
            regenerate
          </button>
        ) : null}
        {onOpenHistory ? (
          <button data-testid="open-history" onClick={() => onOpenHistory()}>
            history
          </button>
        ) : null}
        {onEnrichNote ? (
          <button data-testid="enrich-note" onClick={() => onEnrichNote()}>
            enrich
          </button>
        ) : null}
      </div>
    )
  },
}))

const loadedMarkdownContent = (taskId = 'task-1') => ({
  task_id: taskId,
  format: 'markdown',
  content: '# Lecture',
  version: 1,
  updated_at: null,
})

describe('HtmlNotes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    editorSave.current = null
    historyDialogControl.onRestored = null
    searchResult.current = { task_id: 'task-1', file_name: 'note.md', title: 'First', snippet: 'target phrase' }
    mockUseIsMobile.mockReturnValue(false)
    mockSearchNotes.mockResolvedValue({ results: [], has_more: false })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }))
    window.history.replaceState({}, '', '/html-notes')
    window.localStorage.clear()
    // Most tests exercise Chat, so they start from a layout where the user has Chat open.
    window.localStorage.setItem(
      NOTES_LAYOUT_STORAGE_KEY,
      serializeLayout(
        layoutReducer(defaultLayout(TEST_PANEL_METAS), { type: 'activate', panel: 'chat' }, TEST_PANEL_METAS),
      ),
    )
    // Reset mutable mock state
    mockNoteManagement.notes = []
    mockNoteManagement.refreshNotes.mockReset()
    mockNoteManagement.refreshNotes.mockResolvedValue([])
    mockNoteManagement.selectedNoteId = null
    mockNoteManagement.selectedNote = null
    mockNoteManagement.isDialogOpen = false
    mockNoteManagement.chatSelection = { model: 'gpt-4', provider: '', thinking: '', select: vi.fn() }
    mockNoteManagement.noteContentData = null
    mockNoteManagement.loadingNoteContent = false
    mockNoteManagement.noteContentError = null
    mockNoteManagement.loadingNotes = false
    mockNoteManagement.notesLoaded = true
    mockNoteManagement.notesError = null
    mockNoteManagement.deleteDialogOpen = false
    mockNoteManagement.noteToDelete = null
    mockNoteManagement.isDeleting = false
    mockNoteGeneration.generatingNotes = []
    mockNoteGeneration.selectedGeneratingNoteId = null
    mockNoteGeneration.selectedGeneratingNote = undefined
    mockGetPdfManifest.mockResolvedValue({
      hashA: { original_name: 'slides-a.pdf', hash_name: 'hashA.pdf', pages: 10 },
      hashB: { original_name: 'slides-b.pdf', hash_name: 'hashB.pdf', pages: 8 },
    })
    mockGetMineruLayout.mockResolvedValue({ pages: [], source_file: null })
    mockGetVideoManifest.mockResolvedValue({ videos: [] })
    mockAttachSharedPdf.mockResolvedValue({
      success: true,
      pdf_hash: 'attachedHash',
      original_name: 'attached.pdf',
      hash_name: 'attachedHash.pdf',
      restored_citations: 1,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('should render HtmlNotes component', async () => {
    render(<HtmlNotes />)

    await waitFor(() => {
      expect(screen.getByTestId('sidebar')).toBeInTheDocument()
    })
  })

  it('opens Chat when the note body adds a selection to Chat', async () => {
    window.localStorage.setItem(
      NOTES_LAYOUT_STORAGE_KEY,
      serializeLayout(
        layoutReducer(defaultLayout(TEST_PANEL_METAS), { type: 'activate', panel: 'vibe' }, TEST_PANEL_METAS),
      ),
    )
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      title: 'Lecture',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note.md'
    const user = userEvent.setup()
    render(<HtmlNotes />)

    expect(await screen.findByTestId('vibe-study-panel')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Add to Chat' }))

    expect(mockNoteManagement.handleAttachQuotedContext).toHaveBeenCalledWith({
      html: '<p>quoted words</p>',
      text: 'quoted words',
    })
    expect(await screen.findByTestId('chat-interface')).toBeVisible()
    expect(new URLSearchParams(window.location.search).get('panel')).toBe('chat')
  })

  it('does not change the Chat model when a new note is created', async () => {
    mockNoteManagement.isDialogOpen = true
    const selectChat = vi.fn()
    mockNoteManagement.chatSelection = { model: 'chat-model', provider: 'chat-endpoint', thinking: 'low', select: selectChat }
    const user = userEvent.setup()
    render(<HtmlNotes />)

    expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-selected-model', 'chat-model')
    expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-provider', 'chat-endpoint')

    await user.click(screen.getByRole('button', { name: 'submit new note' }))

    expect(selectChat).not.toHaveBeenCalled()
    expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-selected-model', 'chat-model')
    expect(mockNoteGeneration.handleCreateNote).toHaveBeenCalledWith(
      expect.objectContaining({ noteModel: 'note-model' }),
      mockNoteManagement.setIsDialogOpen,
      mockNoteManagement.setSelectedNoteId,
      mockNoteManagement.fetchNotes,
    )
  })

  describe('generation destinations', () => {
    const click = (name: string) => fireEvent.click(screen.getByText(name))
    const submit = () => {
      click('submit new note')
      return mockNoteGeneration.handleCreateNote.mock.calls.at(-1)?.[0]
    }

    afterEach(() => {
      mockListCourses.mockResolvedValue([])
    })

    it('sends the folder of each submission separately', async () => {
      render(<HtmlNotes />)
      fireEvent.click(await screen.findByText('create in f1'))
      const first = submit()
      click('create in f2')
      expect(submit()).toMatchObject({ folderId: 'f2', courseId: null })
      expect(first).toMatchObject({ folderId: 'f1', courseId: null })
    })

    it('uses the default destination after cancelling a folder dialog', async () => {
      render(<HtmlNotes />)
      fireEvent.click(await screen.findByText('create in f1'))
      click('cancel new note')
      click('create at top')
      expect(submit()).toMatchObject({ folderId: null, courseId: null })
    })

    it.each(['create at top', 'drop lecture', '?newNote=Eigenvalue'])('sends the current course from %s', async (entry) => {
      localStorage.setItem('skiplec.currentCourseId', 'c1')
      mockListCourses.mockResolvedValue([{ id: 'c1', name: 'Course' }])
      if (entry.startsWith('?')) window.history.replaceState({}, '', '/html-notes' + entry)
      render(<HtmlNotes />)
      if (entry.startsWith('?')) {
        await waitFor(() => expect(screen.getByTestId('new-note-dialog')).toHaveAttribute('data-topic', 'Eigenvalue'))
      } else {
        fireEvent.click(await screen.findByText(entry))
      }
      expect(submit()).toMatchObject({ courseId: 'c1', folderId: null })
    })

    it('opens the filed result in the selected course without a follow-up move', async () => {
      localStorage.setItem('skiplec.currentCourseId', 'c1')
      mockListCourses.mockResolvedValue([{ id: 'c1', name: 'Course' }])
      const view = render(<HtmlNotes />)
      fireEvent.click(await screen.findByText('create in f1'))
      expect(submit()).toMatchObject({ folderId: 'f1', courseId: 'c1' })
      mockNoteManagement.notes = [
        { id: 'one', taskId: 'one', title: 'One', fileName: 'note.md', folderId: 'f1', courseId: 'c1' },
      ]
      mockNoteManagement.selectedNoteId = 'one'
      view.rerender(<HtmlNotes />)
      expect(localStorage.getItem('skiplec.currentCourseId')).toBe('c1')
      expect(mockNoteManagement.setSelectedNoteId).not.toHaveBeenCalledWith(null)
      expect(mockMoveToFolder).not.toHaveBeenCalled()
      expect(mockMoveToCourse).not.toHaveBeenCalled()
    })
  })

  it('selects an imported shared note and opens its PDF upload guide', async () => {
    const importedNote = {
      id: 'imported-task-42-note.md',
      title: 'Imported calculus',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'imported-task-42',
      fileName: 'note.md',
      noteType: 'markdown',
      sharedSourceTaskId: 'source-task',
    }
    mockNoteManagement.notes = []
    mockNoteManagement.loadingNotes = true
    window.history.replaceState({}, '', '/html-notes?importedTaskId=imported-task-42')

    const { rerender } = render(<HtmlNotes />)

    expect(mockNoteManagement.handleSelectNote).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: 'Connect your PDF' })).not.toBeInTheDocument()
    expect(window.location.search).toContain('importedTaskId=imported-task-42')
    expect(mockUseOnboarding).toHaveBeenCalledWith(true)

    mockNoteManagement.loadingNotes = false
    mockNoteManagement.notes = [
      { ...importedNote, id: 'other-task-note.md', taskId: 'other-task', sharedSourceTaskId: null },
      importedNote,
    ]
    rerender(<HtmlNotes />)

    await waitFor(() => {
      expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledWith(importedNote.id)
      expect(window.location.search).not.toContain('importedTaskId')
    })
    expect(screen.queryByRole('dialog', { name: 'Connect your PDF' })).not.toBeInTheDocument()

    mockNoteManagement.selectedNote = importedNote
    mockNoteManagement.selectedNoteId = importedNote.id
    rerender(<HtmlNotes />)

    const user = userEvent.setup()
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: 'Connect your PDF' })).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: 'Skip for now' }))

    rerender(<HtmlNotes />)
    expect(screen.queryByRole('dialog', { name: 'Connect your PDF' })).not.toBeInTheDocument()
    expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])(
    'preserves the note on a failed save before leaving through navigation (mobile %s)',
    async (mobile) => {
      mockUseIsMobile.mockReturnValue(mobile)
      editorSave.current = vi.fn().mockResolvedValue(false)
      const user = userEvent.setup()
      render(<HtmlNotes />)
      await user.keyboard('{Control>}k{/Control}')
      await user.click(await screen.findByRole('option', { name: 'Courses' }))
      expect(editorSave.current).toHaveBeenCalledTimes(1)
      expect(window.location.pathname).toBe('/html-notes')
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    },
  )

  it('waits for the note save before a shared app bar navigation leaves', async () => {
    editorSave.current = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    const user = userEvent.setup()
    render((slotProps) => (
      <>
        <HtmlNotes renderSlot={slotProps.renderSlot} useWorkbenchPanels={slotProps.useWorkbenchPanels} />
        <LeaveProbe />
      </>
    ))

    await user.click(screen.getByRole('button', { name: 'Leave workspace' }))
    await waitFor(() => expect(editorSave.current).toHaveBeenCalledTimes(1))
    expect(window.location.pathname).toBe('/html-notes')

    await user.click(screen.getByRole('button', { name: 'Leave workspace' }))
    await waitFor(() => expect(window.location.pathname).toBe('/courses'))
    expect(editorSave.current).toHaveBeenCalledTimes(2)
  })

  it('keeps quick switching available when the note list is collapsed', async () => {
    const user = userEvent.setup()
    render(<HtmlNotes />)
    await user.click(screen.getByRole('button', { name: 'Collapse left panel' }))
    expect(screen.queryByRole('navigation', { name: 'Workspace' })).not.toBeInTheDocument()
    await user.keyboard('{Control>}k{/Control}')
    expect(screen.getByRole('dialog', { name: 'Quick switcher' })).toBeVisible()
  })

  it('keeps the note scroller across the mobile breakpoint', async () => {
    const { rerender } = render(<HtmlNotes />)
    const scroller = () => screen.getByTestId('note-content-panel').closest('.overflow-auto')
    const original = scroller()
    expect(original).toBeInTheDocument()

    mockUseIsMobile.mockReturnValue(true)
    rerender(<HtmlNotes />)
    expect(screen.getByRole('button', { name: 'Open Notes' })).toBeVisible()
    expect(scroller()).toBe(original)
    mockUseIsMobile.mockReturnValue(false)
    rerender(<HtmlNotes />)
    expect(await screen.findByTestId('sidebar')).toBeVisible()
    expect(scroller()).toBe(original)
  })

  it('keeps the panel strip in the mobile notes drawer', async () => {
    mockUseIsMobile.mockReturnValue(true)
    const user = userEvent.setup()

    render(<HtmlNotes />)
    await user.click(screen.getByRole('button', { name: 'Open Notes' }))
    const drawer = screen.getByRole('dialog')
    expect(within(drawer).queryByRole('navigation', { name: 'Workspace' })).not.toBeInTheDocument()
    expect(within(drawer).getByRole('button', { name: 'Chat' })).toBeVisible()
  })

  it('should display sidebar when no notes exist', async () => {
    mockNoteManagement.notes = []

    render(<HtmlNotes />)

    await waitFor(() => {
      expect(screen.getByTestId('sidebar')).toBeInTheDocument()
    })
  })

  it('shows the empty course state after both lists load and opens the new note dialog', async () => {
    const emptyCourse = {
      id: 'empty',
      name: 'Empty',
      sort_order: 0,
      prerequisite_ids: [],
      created_at: '',
      updated_at: '',
    }
    mockListCourses.mockResolvedValue([emptyCourse])
    localStorage.setItem('skiplec.currentCourseId', 'empty')
    mockNoteManagement.notes = []
    mockNoteManagement.notesLoaded = true

    render(<HtmlNotes />)

    expect(await screen.findByText('No notes in this course yet')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Upload materials' }))
    expect(mockNoteManagement.setIsDialogOpen).toHaveBeenCalledWith(true)
  })

  it('shares the initial list failure with both panels and keeps later failures in the sidebar', async () => {
    const emptyCourse = {
      id: 'empty',
      name: 'Empty',
      sort_order: 0,
      prerequisite_ids: [],
      created_at: '',
      updated_at: '',
    }
    mockListCourses.mockResolvedValue([emptyCourse])
    localStorage.setItem('skiplec.currentCourseId', 'empty')
    mockNoteManagement.notes = []
    mockNoteManagement.notesLoaded = false
    mockNoteManagement.notesError = new ApiError(
      'Document storage is temporarily unavailable',
      503,
      'Service Unavailable',
    )

    const view = render(<HtmlNotes />)

    const message = 'Document storage is temporarily unavailable'
    const panel = screen.getByTestId('note-content-panel')
    fireEvent.click(within(panel).getByText(message))
    expect(mockNoteManagement.fetchNotes).toHaveBeenCalledTimes(1)
    expect(within(await screen.findByTestId('sidebar')).getByText(message)).toBeVisible()
    expect(screen.queryByText('No note selected')).not.toBeInTheDocument()
    expect(screen.queryByText('No notes in this course yet')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Upload materials' })).not.toBeInTheDocument()

    mockNoteManagement.notesLoaded = true
    view.rerender(<HtmlNotes />)
    expect(within(panel).queryByText(message)).not.toBeInTheDocument()
    expect(within(screen.getByTestId('sidebar')).getByText(message)).toBeVisible()
  })

  it('shows the neutral prompt when the course list failed instead of the empty course state', async () => {
    mockListCourses.mockRejectedValue(new Error('offline'))
    mockNoteManagement.notes = []
    mockNoteManagement.notesLoaded = true

    render(<HtmlNotes />)
    await waitFor(() => expect(mockListCourses).toHaveBeenCalled())
    await act(async () => {})

    expect(await screen.findByText('No note selected')).toBeVisible()
    expect(screen.queryByText('No notes in this course yet')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Upload materials' })).not.toBeInTheDocument()
  })

  it('should display notes in the sidebar', async () => {
    mockNoteManagement.notes = [
      {
        id: 'task-1-note1.html',
        title: 'Test Note 1',
        htmlContent: '',
        createdAt: new Date(),
        taskId: 'task-1',
        fileName: 'note1.html',
        noteType: 'html',
      },
      {
        id: 'task-2-note2.html',
        title: 'Test Note 2',
        htmlContent: '',
        createdAt: new Date(),
        taskId: 'task-2',
        fileName: 'note2.html',
        noteType: 'html',
      },
    ]

    render(<HtmlNotes />)

    await waitFor(() => {
      expect(screen.getByTestId('note-item-task-1-note1.html')).toBeInTheDocument()
      expect(screen.getByTestId('note-item-task-2-note2.html')).toBeInTheDocument()
    })
  })

  it('should select a note when clicked in the sidebar', async () => {
    mockNoteManagement.notes = [
      {
        id: 'task-1-note1.html',
        title: 'Test Note 1',
        htmlContent: '',
        createdAt: new Date(),
        taskId: 'task-1',
        fileName: 'note1.html',
        noteType: 'html',
      },
    ]

    render(<HtmlNotes />)

    const selectButton = screen.getByTestId('select-note-task-1-note1.html')
    await userEvent.click(selectButton)

    // handleSelectNote should be called through the mock
    expect(mockNoteManagement.handleSelectNote).toHaveBeenCalled()
  })

  it('passes the query to body positioning and repeats a hit in the selected note', async () => {
    mockNoteManagement.selectedNoteId = 'task-1-note.md'
    mockNoteManagement.notes = [{ id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }]
    render(<HtmlNotes />)
    await openSearchHit()
    const request = () =>
      JSON.parse(screen.getByTestId('note-content-panel').getAttribute('data-search-request') || 'null')
    expect(request()).toMatchObject({ noteId: 'task-1-note.md', query: 'target phrase' })
    const first = request().requestId
    await openSearchHit()
    expect(request().requestId).toBeGreaterThan(first)
    await userEvent.click(screen.getByTestId('select-note-task-1-note.md'))
    expect(request()).toBeNull()
  })

  it('opens the stepwise regeneration page for the selected note from the toolbar', async () => {
    mockNoteManagement.notes = [{ id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }]
    mockNoteManagement.selectedNoteId = 'task-1-note.md'
    mockNoteManagement.selectedNote = mockNoteManagement.notes[0]
    render(<HtmlNotes />)

    await userEvent.click(screen.getByTestId('regenerate-note'))
    await waitFor(() => expect(window.location.pathname).toBe('/notes/task-1/regenerate'))
  })

  it('shows the outline fallback notice for the selected note and opens outline regeneration', async () => {
    mockNoteManagement.notes = [{ id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }]
    mockNoteManagement.selectedNoteId = 'task-1-note.md'
    mockNoteManagement.selectedNote = mockNoteManagement.notes[0]
    mockNoteManagement.noteContentData = {
      task_id: 'task-1',
      format: 'markdown',
      content: '# First',
      version: 1,
      updated_at: null,
      outline_fallback: { reason: 'invalid_reply', split_by: 'pages' },
    }
    render(<HtmlNotes />)
    const user = userEvent.setup()

    expect(
      screen.getByText('The model returned an invalid outline, so this outline was split by pages.'),
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Regenerate outline' }))

    await waitFor(() => expect(window.location.pathname).toBe('/notes/task-1/regenerate'))
    expect(new URLSearchParams(window.location.search).get('steps')).toBe('outline')
  })

  it.each([
    ['unreadable', 'Open source materials', '/resource-management'],
    ['failed', 'Regenerate screenshots', '/notes/task%201/regenerate?changed=media'],
  ] as const)('keeps the note readable and saves before %s recovery', async (reason, action, destination) => {
    mockNoteManagement.notes = [{ id: 'task-1-note.md', title: 'First', taskId: 'task 1', fileName: 'note.md' }]
    mockNoteManagement.selectedNoteId = 'task-1-note.md'
    mockNoteManagement.selectedNote = mockNoteManagement.notes[0]
    mockNoteManagement.noteContentData = {
      ...loadedMarkdownContent('task 1'),
      screenshot_failure: { reason, readable_seconds: null, expected_seconds: null },
    }
    editorSave.current = vi.fn().mockResolvedValue(true)
    render(<HtmlNotes />)

    const notice = screen.getByRole('region', { name: 'Recording screenshots are missing' })
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-note-content', '# Lecture')
    await userEvent.click(within(notice).getByRole('button', { name: action }))
    expect(editorSave.current).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(window.location.pathname + window.location.search).toBe(destination))
  })

  it('shows issues only for the loaded note, saves before regeneration and clears them on reload', async () => {
    mockNoteManagement.notes = [{ id: 'task-1-note.md', title: 'First', taskId: 'task 1', fileName: 'note.md' }]
    mockNoteManagement.selectedNoteId = 'task-1-note.md'
    mockNoteManagement.selectedNote = mockNoteManagement.notes[0]
    const note = {
      ...loadedMarkdownContent('task 1'),
      acceptance: {
        report_id: 'report-1',
        previous_version_id: null,
        issues: [
          { kind: 'slides.page_text', code: 'missing_page', severity: 'error' as const, message: '', location: null },
        ],
      },
    }
    mockNoteManagement.noteContentData = { ...note, task_id: 'task-2' }
    editorSave.current = vi.fn().mockResolvedValue(true)
    const view = render(<HtmlNotes />)
    expect(screen.queryByText('Got it')).not.toBeInTheDocument()

    mockNoteManagement.noteContentData = note
    view.rerender(<HtmlNotes />)
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-note-content', '# Lecture')
    await userEvent.click(screen.getByRole('button', { name: 'Regenerate' }))
    expect(editorSave.current).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(window.location.pathname + window.location.search).toBe('/notes/task%201/regenerate?changed=slides'),
    )

    mockNoteManagement.noteContentData = { ...loadedMarkdownContent('task 1'), version: 2 }
    view.rerender(<HtmlNotes />)
    expect(screen.queryByText('Got it')).not.toBeInTheDocument()
  })

  it('saves edits before restoring the previous version and clears the failed report on success', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      title: 'Lecture',
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    const failed = {
      ...loadedMarkdownContent(),
      acceptance: {
        report_id: 'failed-note',
        previous_version_id: 'good-version',
        issues: [
          { kind: 'note.final', code: 'empty_section', severity: 'error' as const, message: '', location: null },
        ],
      },
    }
    mockNoteManagement.noteContentData = failed
    editorSave.current = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async () => {
        editorSave.onChange?.((previous) => previous && { ...previous, version: 2 })
        return true
      })
    const restored = { success: true, content: '# Good', version: 3, saved_at: '' }
    let finish!: () => void
    vi.mocked(restoreNoteVersion).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(restored)
        }),
    )
    const view = render(<HtmlNotes />)
    const restore = screen.getByRole('button', { name: 'Restore previous version' })
    await userEvent.click(restore)
    expect(mockNotifications.notifyError).toHaveBeenCalled()
    expect(restoreNoteVersion).not.toHaveBeenCalled()
    expect(restore).toBeEnabled()
    expect(screen.getByTestId('note-content-panel').closest('[inert]')).toBeNull()

    await userEvent.click(restore)
    expect(restoreNoteVersion).toHaveBeenCalledWith('task-1', 'good-version', 2)
    expect(screen.getByTestId('note-content-panel').closest('[inert]')).not.toBeNull()
    expect(screen.getByTestId('note-toolbar-row').closest('[inert]')).not.toBeNull()
    await act(async () => finish())
    expect(screen.getByTestId('note-content-panel').closest('[inert]')).toBeNull()
    expect(mockClearMarkdownCache).toHaveBeenCalledWith('task-1')
    expect(mockNoteManagement.reloadNoteContent).toHaveBeenCalledWith('task-1')
    expect(mockNoteManagement.fetchNotes).toHaveBeenCalled()
    const update = mockNoteManagement.setNoteContentData.mock.lastCall?.[0]
    mockNoteManagement.noteContentData = update(failed)
    view.rerender(<HtmlNotes />)
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-note-content', '# Good')
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-note-version', '3')
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-editor-reload-key', '1')
    expect(screen.queryByText('Got it')).not.toBeInTheDocument()
  })

  it('shows, links and remembers the coarse transcript notice per note', async () => {
    window.sessionStorage.clear()
    const firstNote = {
      id: 'task-1-note.md',
      title: 'First',
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.notes = [firstNote]
    mockNoteManagement.selectedNoteId = firstNote.id
    mockNoteManagement.selectedNote = firstNote
    mockNoteManagement.noteContentData = {
      ...loadedMarkdownContent('task-1'),
      transcript_coarse_seconds: 60,
    }
    const view = render(<HtmlNotes />)

    expect(
      screen.getByText(
        'This recording has no sentence timestamps, so jumps land within about 60 seconds.',
      ),
    ).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Transcription settings' })
    expect(link).toHaveAttribute('href', '/setting?section=models#transcription')
    expect(link).toHaveAttribute('target', '_blank')
    await userEvent.click(screen.getByRole('button', { name: 'Got it' }))
    expect(screen.queryByText(/no sentence timestamps/)).not.toBeInTheDocument()

    view.unmount()
    const reopened = render(<HtmlNotes />)
    expect(screen.queryByText(/no sentence timestamps/)).not.toBeInTheDocument()

    mockNoteManagement.noteContentData = {
      ...loadedMarkdownContent('task-1'),
      transcript_coarse_seconds: 900,
    }
    reopened.rerender(<HtmlNotes />)
    expect(screen.getByText(/jumps land within about 900 seconds/)).toBeInTheDocument()

    const secondNote = { ...firstNote, id: 'task-2-note.md', taskId: 'task-2' }
    mockNoteManagement.notes = [secondNote]
    mockNoteManagement.selectedNoteId = secondNote.id
    mockNoteManagement.selectedNote = secondNote
    mockNoteManagement.noteContentData = {
      ...loadedMarkdownContent('task-2'),
      transcript_coarse_seconds: 30,
    }
    reopened.rerender(<HtmlNotes />)
    expect(
      screen.getByText(
        'This recording has no sentence timestamps, so jumps land within about 30 seconds.',
      ),
    ).toBeInTheDocument()
    reopened.unmount()
  })

  it('hides the screenshot notice once the screenshots are restored', () => {
    mockNoteManagement.notes = [{ id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }]
    mockNoteManagement.selectedNoteId = 'task-1-note.md'
    mockNoteManagement.selectedNote = mockNoteManagement.notes[0]
    mockNoteManagement.noteContentData = { ...loadedMarkdownContent(), screenshot_failure: null }
    render(<HtmlNotes />)

    expect(screen.queryByRole('region', { name: 'Recording screenshots are missing' })).not.toBeInTheDocument()
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-note-content', '# Lecture')
  })

  it('hides the selected note fallback notice while viewing a generating task', () => {
    mockNoteManagement.notes = [{ id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }]
    mockNoteManagement.selectedNoteId = 'task-1-note.md'
    mockNoteManagement.selectedNote = mockNoteManagement.notes[0]
    mockNoteManagement.noteContentData = {
      task_id: 'task-1',
      format: 'markdown',
      content: '# First',
      version: 1,
      updated_at: null,
      outline_fallback: { reason: 'invalid_reply', split_by: 'pages' },
    }
    mockNoteGeneration.selectedGeneratingNoteId = 'gen-1'
    mockNoteGeneration.selectedGeneratingNote = {
      id: 'gen-1',
      title: 'Generating Note',
      status: 'generating',
      content: '',
      taskId: 'gen-task',
      taskFolder: 'folder',
      createdAt: new Date(),
    }
    render(<HtmlNotes />)

    expect(
      screen.queryByText('The model returned an invalid outline, so this outline was split by pages.'),
    ).not.toBeInTheDocument()
  })

  it('does not show an outline fallback from another note content response', () => {
    mockNoteManagement.notes = [{ id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }]
    mockNoteManagement.selectedNoteId = 'task-1-note.md'
    mockNoteManagement.selectedNote = mockNoteManagement.notes[0]
    mockNoteManagement.noteContentData = {
      task_id: 'task-2',
      format: 'markdown',
      content: '# Other',
      version: 1,
      updated_at: null,
      outline_fallback: { reason: 'invalid_reply', split_by: 'pages' },
    }
    render(<HtmlNotes />)

    expect(
      screen.queryByText('The model returned an invalid outline, so this outline was split by pages.'),
    ).not.toBeInTheDocument()
  })

  it('saves unsaved edits before opening stepwise regeneration from the source-change banner', async () => {
    mockNoteManagement.notes = [{ id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }]
    mockNoteManagement.selectedNoteId = 'task-1-note.md'
    mockNoteManagement.selectedNote = mockNoteManagement.notes[0]
    mockGetSourceChange.mockResolvedValueOnce({
      changed: true,
      kinds: ['slides'],
      changed_at: '2026-12-19T00:00:00Z',
    })
    let finishSave: ((saved: boolean) => void) | undefined
    editorSave.current = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finishSave = resolve
        }),
    )
    render(<HtmlNotes />)
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Regenerate' }))

    expect(editorSave.current).toHaveBeenCalledTimes(1)
    expect(window.location.pathname).toBe('/html-notes')
    finishSave?.(true)
    await waitFor(() => expect(window.location.pathname).toBe('/notes/task-1/regenerate'))
    expect(new URLSearchParams(window.location.search).get('changed')).toBe('slides')
  })

  it('stays on the notes page when saving before banner regeneration fails', async () => {
    mockNoteManagement.notes = [{ id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }]
    mockNoteManagement.selectedNoteId = 'task-1-note.md'
    mockNoteManagement.selectedNote = mockNoteManagement.notes[0]
    mockGetSourceChange.mockResolvedValueOnce({
      changed: true,
      kinds: ['slides'],
      changed_at: '2026-12-19T00:00:00Z',
    })
    editorSave.current = vi.fn().mockResolvedValue(false)
    render(<HtmlNotes />)
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Regenerate' }))

    await waitFor(() => expect(editorSave.current).toHaveBeenCalledTimes(1))
    expect(window.location.pathname).toBe('/html-notes')
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBeInTheDocument()
  })

  describe('title row', () => {
    const note = {
      id: 'task-1-note.md',
      title: 'First',
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown' as const,
    }

    it('shows one row with a screen-reader title, search, and no folder or title button', () => {
      mockNoteManagement.notes = [note]
      mockNoteManagement.selectedNoteId = note.id
      mockNoteManagement.selectedNote = note
      mockFolderState.current = [
        {
          id: 'folder-1',
          name: 'Readings',
          course_id: null,
          is_collapsed: false,
          sort_order: 0,
          created_at: '',
          updated_at: '',
        },
      ]
      mockNoteManagement.selectedNote = { ...note, folderId: 'folder-1' }
      render(<HtmlNotes />)
      const row = screen.getByTestId('note-title-row')
      expect(row).toHaveClass('h-11')
      expect(screen.getByRole('heading', { level: 1, name: 'First' })).toHaveClass('sr-only')
      expect(screen.queryByText('Readings')).not.toBeInTheDocument()
      expect(within(screen.getByRole('heading', { level: 1 })).queryByRole('button')).toBeNull()
      const search = screen.getByRole('button', { name: 'Search' })
      expect(search).toHaveAttribute('data-tooltip-shortcut', '⌘/Ctrl+K')
      expect(search).toHaveAttribute('aria-keyshortcuts', 'Meta+K Control+K')
      expect(fireEvent.contextMenu(row)).toBe(true)
      mockFolderState.current = []
    })

    it('keeps search and the mobile panel buttons without note actions when no note, generating, or an HTML note is open', () => {
      mockUseIsMobile.mockReturnValue(true)
      const view = render(<HtmlNotes />)
      expect(screen.getByRole('button', { name: 'Open Notes' })).toBeVisible()
      expect(screen.getByRole('button', { name: 'Open Chat' })).toBeVisible()
      expect(screen.getByRole('button', { name: 'Search' })).toBeVisible()
      expect(screen.queryByTestId('note-toolbar')).not.toBeInTheDocument()
      expect(screen.queryByTestId('open-format-menu')).not.toBeInTheDocument()

      mockNoteGeneration.generatingNotes = [{ id: 'generating-1', title: 'Generating' }]
      mockNoteGeneration.selectedGeneratingNoteId = 'generating-1'
      mockNoteGeneration.selectedGeneratingNote = { id: 'generating-1', title: 'Generating' }
      view.rerender(<HtmlNotes />)
      expect(screen.getByRole('button', { name: 'Search' })).toBeVisible()
      expect(screen.queryByTestId('note-toolbar')).not.toBeInTheDocument()

      mockNoteGeneration.generatingNotes = []
      mockNoteGeneration.selectedGeneratingNoteId = null
      mockNoteGeneration.selectedGeneratingNote = undefined
      const htmlNote = {
        ...note,
        id: 'task-1-note.html',
        title: 'Old HTML',
        fileName: 'note.html',
        noteType: 'html' as const,
      }
      mockNoteManagement.notes = [htmlNote]
      mockNoteManagement.selectedNoteId = htmlNote.id
      mockNoteManagement.selectedNote = htmlNote
      view.rerender(<HtmlNotes />)
      expect(screen.getByRole('button', { name: 'Search' })).toBeVisible()
      expect(screen.queryByTestId('open-format-menu')).not.toBeInTheDocument()
      expect(screen.getByTestId('note-toolbar')).toBeInTheDocument()
      expect(screen.queryByTestId('open-history')).not.toBeInTheDocument()
    })

    it('offers formatting inside More actions on mobile markdown notes', () => {
      mockUseIsMobile.mockReturnValue(true)
      mockNoteManagement.isNoteEditEnabled = true
      mockNoteManagement.notes = [note]
      mockNoteManagement.selectedNoteId = note.id
      mockNoteManagement.selectedNote = note
      try {
        render(<HtmlNotes />)
        expect(screen.getByTestId('open-format-menu')).toBeInTheDocument()
      } finally {
        mockNoteManagement.isNoteEditEnabled = false
      }
    })
  })

  describe('quick switcher', () => {
    const notes = [
      { id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' },
      { id: 'task-2-other.md', title: 'Second', taskId: 'task-2', fileName: 'other.md' },
    ]

    it('opens the switcher from the search button and keeps unsaved changes on a failed departure', async () => {
      editorSave.current = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
      mockNoteManagement.notes = notes
      mockNoteManagement.selectedNoteId = notes[0].id
      mockNoteManagement.selectedNote = notes[0]
      render(<HtmlNotes />)
      expect(screen.getByRole('heading', { level: 1, name: 'First' })).toHaveClass('sr-only')
      for (const dest of ['/html-notes', '/courses']) {
        await userEvent.click(screen.getByRole('button', { name: 'Search' }))
        await userEvent.click(screen.getByRole('option', { name: 'Courses' }))
        await waitFor(() => expect(window.location.pathname).toBe(dest))
      }
      expect(editorSave.current).toHaveBeenCalledTimes(2)
    })

    it('opens with Cmd/Ctrl+K, lists the notes opened before, and opens the chosen one', async () => {
      mockNoteManagement.notes = notes
      mockNoteManagement.selectedNoteId = notes[0].id
      mockNoteManagement.selectedNote = notes[0]
      window.localStorage.setItem('skiplec.notes.recent', JSON.stringify([{ taskId: 'task-2', fileName: 'other.md' }]))
      render(<HtmlNotes />)
      expect(screen.queryByRole('dialog', { name: 'Quick switcher' })).not.toBeInTheDocument()

      await userEvent.keyboard('{Control>}k{/Control}')
      expect(screen.getByRole('dialog', { name: 'Quick switcher' })).toBeVisible()
      expect(
        within(screen.getByRole('listbox'))
          .getAllByRole('option')
          .map((option) => option.textContent),
      ).toEqual(['First', 'Second', 'Courses', 'Knowledge', 'Paper Reader', 'Setting'])

      await userEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'Second' }))
      expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledWith('task-2-other.md')
      expect(screen.queryByRole('dialog', { name: 'Quick switcher' })).not.toBeInTheDocument()
    })

    it.each(['Control', 'Meta'])('toggles with %s+K only while the mobile drawer is closed', async (modifier) => {
      mockUseIsMobile.mockReturnValue(true)
      const user = userEvent.setup()
      const toggle = () => user.keyboard(`{${modifier}>}k{/${modifier}}`)
      const switcher = () => screen.queryByRole('dialog', { name: 'Quick switcher' })
      render(<HtmlNotes />)

      await user.click(screen.getByRole('button', { name: 'Open Notes' }))
      const drawer = screen.getByRole('dialog', { name: 'Notes' })
      await toggle()
      expect(switcher()).toBeNull()
      expect(drawer).toBeVisible()
      await user.click(within(drawer).getByRole('button', { name: 'Close' }))
      await toggle()
      expect(switcher()).toBeVisible()
      await toggle()
      expect(switcher()).toBeNull()
    })

    it('keeps the switcher closed behind an expanded diagram', async () => {
      render(
        <>
          <HtmlNotes />
          <dialog open>Diagram</dialog>
        </>,
      )
      await userEvent.keyboard('{Meta>}k{/Meta}')
      expect(screen.queryByRole('dialog', { name: 'Quick switcher' })).not.toBeInTheDocument()
    })

    it('toggles closed with Cmd+K again and closes with Escape', async () => {
      render(<HtmlNotes />)
      await userEvent.keyboard('{Meta>}k{/Meta}')
      expect(screen.getByRole('dialog', { name: 'Quick switcher' })).toBeVisible()
      await userEvent.keyboard('{Meta>}k{/Meta}')
      expect(screen.queryByRole('dialog', { name: 'Quick switcher' })).not.toBeInTheDocument()
      await userEvent.keyboard('{Meta>}k{/Meta}')
      await userEvent.keyboard('{Escape}')
      expect(screen.queryByRole('dialog', { name: 'Quick switcher' })).not.toBeInTheDocument()
    })

    it('opens a full-text hit at its match', async () => {
      mockNoteManagement.notes = notes
      mockNoteManagement.selectedNoteId = notes[0].id
      mockNoteManagement.selectedNote = notes[0]
      mockSearchAll.mockResolvedValue({
        query: 'target phrase',
        limit: 5,
        groups: [
          {
            type: 'note',
            status: 'ok',
            next_cursor: null,
            items: [
              {
                type: 'note',
                id: 'task-2/other.md',
                task_id: 'task-2',
                file_name: 'other.md',
                title: 'Second',
                snippet: 'target phrase here',
                note_type: 'markdown',
              },
            ],
          },
        ],
      })
      render(<HtmlNotes />)
      await userEvent.keyboard('{Control>}k{/Control}')
      await enterSwitcherQuery('target phrase')
      await userEvent.click(await screen.findByRole('option', { name: /target phrase here/ }))
      expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledWith('task-2-other.md')
      const request = JSON.parse(screen.getByTestId('note-content-panel').getAttribute('data-search-request') || 'null')
      expect(request).toMatchObject({ noteId: 'task-2-other.md', query: 'target phrase' })
    })

    it('shows this note first and opens the chosen match at its offset', async () => {
      const content = '# First\n\n## Intro\n\ntarget phrase here and target phrase again'
      const second = content.indexOf('target phrase', content.indexOf('target phrase') + 1)
      mockNoteManagement.notes = notes
      mockNoteManagement.selectedNoteId = notes[0].id
      mockNoteManagement.selectedNote = notes[0]
      mockNoteManagement.noteContentData = {
        task_id: 'task-1',
        format: 'markdown',
        content,
        version: 1,
        updated_at: null,
      }
      render(<HtmlNotes />)
      await userEvent.keyboard('{Control>}k{/Control}')
      await enterSwitcherQuery('target phrase')
      expect(await screen.findByText('This document (2 matches)')).toBeVisible()
      const options = within(screen.getByRole('listbox')).getAllByRole('option')
      expect(options[0]).toHaveTextContent('target phrase here')
      expect(options[1]).toHaveTextContent('target phrase again')
      await userEvent.click(options[1])
      const request = JSON.parse(screen.getByTestId('note-content-panel').getAttribute('data-search-request') || 'null')
      expect(request).toMatchObject({
        noteId: 'task-1-note.md',
        query: 'target phrase',
        start: second,
      })
    })

    it('records the open note as the most recent one', () => {
      mockNoteManagement.notes = notes
      mockNoteManagement.selectedNoteId = notes[0].id
      mockNoteManagement.selectedNote = notes[0]
      render(<HtmlNotes />)
      expect(JSON.parse(window.localStorage.getItem('skiplec.notes.recent') as string)).toEqual([
        { taskId: 'task-1', fileName: 'note.md' },
      ])
    })
  })

  describe('unified search deep links', () => {
    const course = (id: string, name: string) => ({
      id,
      name,
      sort_order: 0,
      prerequisite_ids: [],
      created_at: '',
      updated_at: '',
    })
    const folder = (id: string, courseId: string | null, collapsed = false) => ({
      id,
      name: 'Readings',
      course_id: courseId,
      is_collapsed: collapsed,
      sort_order: 0,
      created_at: '',
      updated_at: '',
    })

    beforeEach(() => {
      mockFolderState.current = []
      mockToggleFolderCollapse.mockReset()
      mockListCourses.mockResolvedValue([])
    })

    describe('a result handed over by the paper page', () => {
      const notes = [{ id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }]
      const HandOver = ({ item }: { item: object }) => {
        const navigate = useNavigate()
        return (
          <button
            onClick={() =>
              navigate('/html-notes?note=task-1', { state: { searchResult: { item, query: 'target phrase' } } })
            }
          >
            Hand over
          </button>
        )
      }
      const handOver = async (item: object) => {
        window.history.replaceState(null, '', '/from-paper')
        render(
          <Routes>
            <Route path="/from-paper" element={<HandOver item={item} />} />
            <Route path="/html-notes" element={<HtmlNotes />} />
          </Routes>,
        )
        await userEvent.click(screen.getByRole('button', { name: 'Hand over' }))
      }
      const noteHit = {
        type: 'note',
        id: 'task-1/note.md',
        task_id: 'task-1',
        file_name: 'note.md',
        title: 'Note',
        snippet: 'target phrase here',
      }
      const searchRequest = () =>
        JSON.parse(screen.getByTestId('note-content-panel').getAttribute('data-search-request') || 'null')

      beforeEach(() => {
        mockNoteManagement.notes = notes
        mockNoteManagement.selectedNoteId = notes[0].id
        mockNoteManagement.selectedNote = notes[0]
        mockNoteManagement.noteContentData = loadedMarkdownContent()
      })

      it('lands on the matching passage of the note', async () => {
        await handOver(noteHit)
        await waitFor(() =>
          expect(searchRequest()).toMatchObject({
            noteId: 'task-1-note.md',
            query: 'target phrase',
            snippet: 'target phrase here',
          }),
        )
      })

      it('expands the folder and switches to its course', async () => {
        mockListCourses.mockResolvedValue([course('course-a', 'Course A'), course('course-b', 'Course B')])
        localStorage.setItem('skiplec.currentCourseId', 'course-a')
        mockFolderState.current = [folder('f-target', 'course-b', true)]
        await handOver({ type: 'folder', id: 'f-target', title: 'Readings' })
        await waitFor(() => expect(mockToggleFolderCollapse).toHaveBeenCalledWith('f-target'))
        expect(localStorage.getItem('skiplec.currentCourseId')).toBe('course-b')
      })

      it('stays on the plain page after a reload', async () => {
        window.history.replaceState(
          { usr: { searchResult: { item: noteHit, query: 'target phrase' } } },
          '',
          '/html-notes?note=task-1',
        )
        render(<HtmlNotes />)
        await screen.findByTestId('note-content-panel')
        expect(searchRequest()).toBeNull()
      })
    })

    it('keeps the course, folder and editor on a failed save before opening a searched folder', async () => {
      editorSave.current = vi.fn().mockResolvedValue(false)
      mockListCourses.mockResolvedValue([course('course-a', 'Course A'), course('course-b', 'Course B')])
      localStorage.setItem('skiplec.currentCourseId', 'course-a')
      mockFolderState.current = [folder('f-target', 'course-b', true)]
      render(<HtmlNotes />)
      await openSwitcherWith({ type: 'folder', id: 'f-target', title: 'Readings' })
      expect(editorSave.current).toHaveBeenCalledTimes(1)
      expect(localStorage.getItem('skiplec.currentCourseId')).toBe('course-a')
      expect(mockToggleFolderCollapse).not.toHaveBeenCalled()
    })

    it('keeps the current course when the sidebar course switch cannot save the open note', async () => {
      editorSave.current = vi.fn().mockResolvedValue(false)
      mockListCourses.mockResolvedValue([course('course-a', 'Course A'), course('course-b', 'Course B')])
      localStorage.setItem('skiplec.currentCourseId', 'course-a')
      render(<HtmlNotes />)
      await userEvent.click(await screen.findByTestId('switch-course-course-b'))
      await waitFor(() => expect(editorSave.current).toHaveBeenCalledTimes(1))
      expect(localStorage.getItem('skiplec.currentCourseId')).toBe('course-a')
    })

    it('switches course, expands the folder, and shows the notes panel after the save', async () => {
      editorSave.current = vi.fn().mockResolvedValue(true)
      mockListCourses.mockResolvedValue([course('course-a', 'Course A'), course('course-b', 'Course B')])
      localStorage.setItem('skiplec.currentCourseId', 'course-a')
      mockFolderState.current = [folder('f-target', 'course-b', true)]
      render(<HtmlNotes />)
      await openSwitcherWith({ type: 'folder', id: 'f-target', title: 'Readings' })
      await waitFor(() => expect(localStorage.getItem('skiplec.currentCourseId')).toBe('course-b'))
      expect(mockToggleFolderCollapse).toHaveBeenCalledWith('f-target')
      expect(
        isPanelVisible(
          parseStoredLayout(localStorage.getItem(NOTES_LAYOUT_STORAGE_KEY), TEST_PANEL_METAS),
          'notes',
          TEST_PANEL_METAS,
        ),
      ).toBe(true)
    })

    it('shows the searched folder in the mobile notes drawer after the save', async () => {
      mockUseIsMobile.mockReturnValue(true)
      editorSave.current = vi.fn().mockResolvedValue(true)
      mockListCourses.mockResolvedValue([course('course-a', 'Course A'), course('course-b', 'Course B')])
      mockFolderState.current = [folder('f-target', 'course-b', false)]
      render(<HtmlNotes />)
      await openSwitcherWith({ type: 'folder', id: 'f-target', title: 'Readings' })
      expect(screen.getByRole('dialog')).toBeVisible()
    })

    it('reports a searched folder that no longer exists', async () => {
      render(<HtmlNotes />)
      await openSwitcherWith({ type: 'folder', id: 'f-gone', title: 'Readings' })
      expect(mockNotifications.notifyError).toHaveBeenCalledWith('Search', 'The target folder no longer exists.')
    })

    it('opens a searched paper folder in the paper reader after the save', async () => {
      editorSave.current = vi.fn().mockResolvedValue(true)
      render(<HtmlNotes />)
      await openSwitcherWith({ type: 'folder', id: 'paper-folder-1', title: 'Papers', folder_kind: 'paper' })
      await waitFor(() => expect(window.location.pathname).toBe('/paper-reader'))
      expect(new URLSearchParams(window.location.search).get('folder')).toBe('paper-folder-1')
    })

    it('opens a searched conversation at its note only after the open note is saved', async () => {
      const targetNote = { id: 'task-9-chat.md', title: 'Chat note', taskId: 'task-9', fileName: 'chat.md' }
      mockNoteManagement.notes = [targetNote]
      mockNoteManagement.selectedNoteId = targetNote.id
      mockNoteManagement.selectedNote = targetNote
      let finish!: (saved: boolean) => void
      editorSave.current = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            finish = resolve
          }),
      )
      render(<HtmlNotes />)
      await openSwitcherWith({ type: 'conversation', id: 'conv-9', title: 'Entropy chat', note_id: 'task-9' })
      expect(window.location.search).not.toContain('conversation')
      expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-open-session', '')
      await act(async () => finish(true))
      await waitFor(() => expect(window.location.search).toContain('conversation=conv-9'))
      expect(window.location.search).toContain('panel=chat')
      expect(screen.getByTestId('chat-interface')).toHaveAttribute(
        'data-open-session',
        JSON.stringify({ sessionId: 'conv-9', nonce: 1 }),
      )
    })

    it('opens a searched conversation without a note detached from the workbench', async () => {
      editorSave.current = vi.fn().mockResolvedValue(true)
      render(<HtmlNotes />)
      await openSwitcherWith({ type: 'conversation', id: 'conv-1', title: 'Loose chat' })
      await waitFor(() => expect(window.location.search).toContain('panel=chat'))
      expect(window.location.search).not.toContain('note=')
      expect(screen.getByTestId('chat-interface')).toHaveAttribute(
        'data-open-session',
        JSON.stringify({ sessionId: 'conv-1', nonce: 1 }),
      )
    })

    it('sends a paper conversation deep link to the paper reader', async () => {
      editorSave.current = vi.fn().mockResolvedValue(true)
      render(<HtmlNotes />)
      await openSwitcherWith({
        type: 'conversation',
        id: 'conv-5',
        title: 'Paper chat',
        note_id: 'paper-1',
        note_kind: 'paper',
      })
      await waitFor(() => expect(window.location.search).toContain('paper=paper-1'))
      expect(window.location.search).toContain('conversation=conv-5')
    })
  })

  it('waits for save success before requesting a cross-note search position', async () => {
    let finish!: (saved: boolean) => void
    editorSave.current = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve
        }),
    )
    mockNoteManagement.selectedNoteId = 'current'
    mockNoteManagement.notes = [{ id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }]
    render(<HtmlNotes />)
    const request = () =>
      JSON.parse(screen.getByTestId('note-content-panel').getAttribute('data-search-request') || 'null')
    await openSearchHit()
    expect(request()).toBeNull()
    await act(async () => finish(false))
    expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledTimes(0)
    expect(request()).toBeNull()
    await openSearchHit()
    await act(async () => finish(true))
    expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledWith('task-1-note.md')
    expect(request()).toMatchObject({ noteId: 'task-1-note.md', query: 'target phrase' })
  })

  it('discards a delayed search refresh after the user chooses another note', async () => {
    let finish!: () => void
    mockNoteManagement.fetchNotes.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    mockNoteManagement.notes = [{ id: 'other', title: 'Other', taskId: 'other', fileName: 'note.md' }]
    render(<HtmlNotes />)
    await openSearchHit()
    await userEvent.click(screen.getByTestId('select-note-other'))
    await act(async () => finish())
    expect(mockNoteManagement.handleSelectNote.mock.calls).toEqual([['other']])
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-search-request', 'null')
  })

  it('keeps the active note out of a batch deletion until edits are saved', async () => {
    mockGetPdfManifest.mockResolvedValue({})
    const note = { id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }
    mockNoteManagement.notes = [note]
    mockNoteManagement.selectedNoteId = note.id
    mockNoteManagement.selectedNote = note
    editorSave.current = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    render(<HtmlNotes />)
    await userEvent.click(screen.getByText('Trash selection'))
    expect(mockNoteManagement.handleBatchNotes).not.toHaveBeenCalled()
    await userEvent.click(screen.getByText('Trash selection'))
    expect(mockNoteManagement.handleBatchNotes).toHaveBeenCalledWith([note.id], 'delete', undefined)
  })

  it('shows the real save failure reason when a batch action cannot save the open note', async () => {
    mockGetPdfManifest.mockResolvedValue({})
    const note = { id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }
    mockNoteManagement.notes = [note]
    mockNoteManagement.selectedNoteId = note.id
    mockNoteManagement.selectedNote = note
    mockNoteManagement.handleBatchNotes.mockReset()
    editorSave.current = vi.fn().mockResolvedValue(false)
    render(<HtmlNotes />)
    try {
      await expect(invokeBatch([note.id], 'delete')).rejects.toMatchObject({
        name: 'BatchUserMessageError',
        message: 'Could not save the open note. Save it, then try again.',
      })
      expect(mockNoteManagement.handleBatchNotes).not.toHaveBeenCalled()
    } finally {
      editorSave.current = null
    }
  })

  it('keeps an in-progress note navigation when a batch action saves the open note', async () => {
    mockGetPdfManifest.mockResolvedValue({})
    const note = { id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }
    const next = { id: 'next', title: 'Next', taskId: 'next', fileName: 'note.md' }
    mockNoteManagement.notes = [note, next]
    mockNoteManagement.selectedNoteId = note.id
    mockNoteManagement.selectedNote = note
    mockNoteManagement.handleBatchNotes.mockReset()
    mockNoteManagement.handleBatchNotes.mockResolvedValueOnce([])
    let finishNavigation!: (saved: boolean) => void
    const saves = [
      () =>
        new Promise<boolean>((resolve) => {
          finishNavigation = resolve
        }),
      () => Promise.resolve(true),
    ]
    editorSave.current = vi.fn(() => saves.shift()!())
    render(<HtmlNotes />)
    try {
      await userEvent.click(screen.getByTestId('select-note-next'))
      expect(editorSave.current).toHaveBeenCalledTimes(1)
      await expect(invokeBatch([note.id], 'delete')).resolves.toEqual([])
      expect(editorSave.current).toHaveBeenCalledTimes(2)
      await act(async () => finishNavigation(true))
      expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledWith('next')
    } finally {
      editorSave.current = null
    }
  })

  it('refreshes folders and courses when the move target disappeared and explains why', async () => {
    mockGetPdfManifest.mockResolvedValue({})
    const note = { id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }
    mockNoteManagement.notes = [note]
    mockNoteManagement.selectedNoteId = note.id
    mockNoteManagement.selectedNote = note
    mockNoteManagement.handleBatchNotes.mockReset()
    render(<HtmlNotes />)
    mockFetchFolders.mockClear()
    mockListCourses.mockClear()

    mockNoteManagement.handleBatchNotes.mockRejectedValueOnce(
      new NoteBatchError(
        'Folder not found',
        [],
        Object.assign(new Error('Folder not found'), { statusCode: 404, detail: 'Folder not found' }),
      ),
    )
    await expect(invokeBatch([note.id], 'move_folder', 'gone')).rejects.toMatchObject({
      name: 'BatchUserMessageError',
      message: 'The target folder no longer exists.',
    })
    expect(mockFetchFolders).toHaveBeenCalled()
    expect(mockListCourses).toHaveBeenCalled()

    mockFetchFolders.mockClear()
    mockListCourses.mockClear()
    mockNoteManagement.handleBatchNotes.mockRejectedValueOnce(
      new NoteBatchError(
        'Course not found',
        [],
        Object.assign(new Error('Course not found'), { statusCode: 404, detail: 'Course not found' }),
      ),
    )
    await expect(invokeBatch([note.id], 'move_course', 'gone')).rejects.toMatchObject({
      name: 'BatchUserMessageError',
      message: 'The target course no longer exists.',
    })
    expect(mockFetchFolders).toHaveBeenCalled()
    expect(mockListCourses).toHaveBeenCalled()
  })

  it('explains a failed later move chunk and keeps its remaining ids for the target refresh', async () => {
    mockGetPdfManifest.mockResolvedValue({})
    const note = { id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }
    mockNoteManagement.notes = [note]
    mockNoteManagement.selectedNoteId = note.id
    mockNoteManagement.selectedNote = note
    mockNoteManagement.handleBatchNotes.mockReset()
    render(<HtmlNotes />)
    mockFetchFolders.mockClear()
    mockListCourses.mockClear()

    mockNoteManagement.handleBatchNotes.mockRejectedValueOnce(
      new NoteBatchError(
        'Folder not found',
        [{ task_id: 'task-1', ok: true }],
        Object.assign(new Error('Folder not found'), { statusCode: 404, detail: 'Folder not found' }),
        ['task-1-note.md', 'task-2-note.md'],
      ),
    )
    await expect(invokeBatch([note.id], 'move_folder', 'gone')).rejects.toMatchObject({
      name: 'BatchUserMessageError',
      message: 'The target folder no longer exists.',
      remainingIds: ['task-1-note.md', 'task-2-note.md'],
    })
    expect(mockFetchFolders).toHaveBeenCalled()
    expect(mockListCourses).toHaveBeenCalled()

    mockNoteManagement.handleBatchNotes.mockRejectedValueOnce(
      new NoteBatchError('timeout', [], new Error('timeout'), ['task-1-note.md']),
    )
    await expect(invokeBatch([note.id], 'move_folder', 'f1')).rejects.toMatchObject({
      name: 'BatchUserMessageError',
      message: 'The connection failed or timed out. Retry the remaining selection.',
      remainingIds: ['task-1-note.md'],
    })

    mockNoteManagement.handleBatchNotes.mockRejectedValueOnce(
      new NoteBatchError('Too many requests', [], Object.assign(new Error('Too many requests'), { statusCode: 429 }), [
        'task-1-note.md',
      ]),
    )
    await expect(invokeBatch([note.id], 'move_folder', 'f1')).rejects.toMatchObject({
      name: 'BatchUserMessageError',
      message: 'Too many requests. Wait a moment, then retry the remaining selection.',
      remainingIds: ['task-1-note.md'],
    })
  })

  it('warns early when a batch export selects more than 100 notes and enables it after narrowing', async () => {
    const notes = Array.from({ length: 101 }, (_, index) => ({
      id: `note-${index}`,
      title: `Note ${index}`,
      htmlContent: '',
      createdAt: new Date(),
      taskId: `task-${index}`,
      fileName: 'note.md',
      noteType: 'markdown',
    }))
    mockNoteManagement.notes = notes
    mockNoteDownload.handleDownloadBatch.mockReset()
    render(<HtmlNotes />)

    await screen.findByTestId('sidebar')
    act(() => invokeExport(notes.map((note) => note.id)))

    const dialog = await screen.findByRole('dialog')
    const warning =
      'Export at most 100 notes at a time. Narrow the selection below; every batch export, including Download, has the same limit.'
    expect(within(dialog).getByText(warning)).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Download' })).toBeDisabled()

    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Note 0' }))

    expect(within(dialog).queryByText(warning)).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Download' })).toBeEnabled()
    expect(mockNoteDownload.handleDownloadBatch).not.toHaveBeenCalled()
  })

  it.each([
    { action: 'cancel' },
    { action: 'timeout' },
  ])('stops waiting for a sidebar export on $action', async ({ action }) => {
    const note = { id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }
    mockNoteManagement.notes = [note]
    mockNoteManagement.selectedNoteId = note.id
    mockNoteManagement.selectedNote = note
    let finish!: (saved: boolean) => void
    mockGetPdfManifest.mockResolvedValue({})
    editorSave.current = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve
        }),
    )
    render(<HtmlNotes />)
    await screen.findByTestId('sidebar')
    act(() => invokeExport([note.id]))
    const download = screen.getByRole('button', { name: 'Download' })
    vi.useFakeTimers()
    try {
      fireEvent.click(download)
      expect(editorSave.current).toHaveBeenCalledTimes(1)
      if (action === 'cancel') {
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Cancel export' }))
        })
      } else {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000)
        })
        expect(mockNotifications.notifyError).toHaveBeenCalledWith(
          'Download failed',
          'The server stopped responding. Check your connection, then try again.',
        )
      }
      expect(download).toBeEnabled()
      await act(async () => finish(true))
      expect(mockNoteDownload.handleDownloadBatch).not.toHaveBeenCalled()
      expect(mockNotifications.notifyError).toHaveBeenCalledTimes(action === 'cancel' ? 0 : 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('warns with the save failure when batch export cannot save the open note', async () => {
    mockGetPdfManifest.mockResolvedValue({})
    const note = { id: 'task-1-note.md', title: 'First', taskId: 'task-1', fileName: 'note.md' }
    mockNoteManagement.notes = [note]
    mockNoteManagement.selectedNoteId = note.id
    mockNoteManagement.selectedNote = note
    mockNoteDownload.handleDownloadBatch.mockReset()
    mockNoteDownload.handleDownloadBatch.mockResolvedValue(true)
    editorSave.current = vi.fn().mockResolvedValue(false)
    render(<HtmlNotes />)
    try {
      await screen.findByTestId('sidebar')
      act(() => invokeExport([note.id]))
      await userEvent.click(screen.getByRole('button', { name: 'Download' }))
      expect(mockNotifications.notifyError).toHaveBeenCalledWith(
        'Task failed',
        'Could not save the open note. Save it, then try again.',
      )
      expect(mockNoteDownload.handleDownloadBatch).not.toHaveBeenCalled()
    } finally {
      editorSave.current = null
    }
  })

  it('saves pending edits before switching notes and retains the note when saving fails', async () => {
    let finish!: (saved: boolean) => void
    editorSave.current = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve
        }),
    )
    mockNoteManagement.notes = [{ id: 'next', title: 'Next note', taskId: 'next', fileName: 'note.md' }]
    mockNoteManagement.selectedNoteId = 'current'
    render(<HtmlNotes />)
    try {
      await userEvent.click(screen.getByTestId('select-note-next'))
      expect(editorSave.current).toHaveBeenCalledTimes(1)
      expect(mockNoteManagement.handleSelectNote).not.toHaveBeenCalled()
      await act(async () => finish(false))
      expect(mockNoteManagement.handleSelectNote).not.toHaveBeenCalled()
      await userEvent.click(screen.getByTestId('select-note-next'))
      await act(async () => finish(true))
      expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledWith('next')
    } finally {
      editorSave.current = null
    }
  })

  it('saves pending edits before opening version history and stays closed on failure', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      title: 'Lecture',
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.noteContentData = loadedMarkdownContent()
    editorSave.current = vi.fn().mockResolvedValue(false)
    render(<HtmlNotes />)
    try {
      await userEvent.click(screen.getByTestId('open-history'))
      expect(editorSave.current).toHaveBeenCalledTimes(1)
      expect(mockNotifications.notifyError).toHaveBeenCalledWith(
        'Task failed',
        'Could not save the current note before opening version history.',
      )
      expect(screen.queryByRole('dialog', { name: 'Version history' })).not.toBeInTheDocument()
    } finally {
      editorSave.current = null
    }
  })

  it('does not offer version history for an HTML note', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.html',
      title: 'Legacy HTML',
      taskId: 'task-1',
      fileName: 'note.html',
      noteType: 'html',
    }
    mockNoteManagement.noteContentData = loadedMarkdownContent()
    editorSave.current = vi.fn().mockResolvedValue(true)
    render(<HtmlNotes />)
    try {
      expect(screen.queryByTestId('open-history')).not.toBeInTheDocument()
      expect(editorSave.current).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog', { name: 'Version history' })).not.toBeInTheDocument()
    } finally {
      editorSave.current = null
    }
  })

  it('offers version history only after the current note content loads', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      title: 'Lecture',
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.loadingNoteContent = true
    editorSave.current = vi.fn().mockResolvedValue(true)
    const { rerender } = render(<HtmlNotes />)
    try {
      expect(screen.queryByTestId('open-history')).not.toBeInTheDocument()
      expect(editorSave.current).not.toHaveBeenCalled()

      mockNoteManagement.loadingNoteContent = false
      mockNoteManagement.noteContentError = 'Failed to load note content.'
      rerender(<HtmlNotes />)
      expect(screen.queryByTestId('open-history')).not.toBeInTheDocument()

      mockNoteManagement.noteContentError = null
      mockNoteManagement.noteContentData = loadedMarkdownContent()
      rerender(<HtmlNotes />)
      await userEvent.click(screen.getByTestId('open-history'))
      expect(editorSave.current).toHaveBeenCalledTimes(1)
      expect(await screen.findByRole('dialog', { name: 'Version history' })).toBeVisible()
    } finally {
      editorSave.current = null
    }
  })

  it('closes version history when the selection changes to another markdown note', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      title: 'Lecture',
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.noteContentData = loadedMarkdownContent()
    editorSave.current = null
    const { rerender } = render(<HtmlNotes />)
    await userEvent.click(screen.getByTestId('open-history'))
    expect(await screen.findByRole('dialog', { name: 'Version history' })).toBeVisible()

    mockNoteManagement.selectedNote = {
      id: 'task-2-note.md',
      title: 'Next lecture',
      taskId: 'task-2',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.loadingNoteContent = true
    rerender(<HtmlNotes />)
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Version history' })).not.toBeInTheDocument()
    })

    mockNoteManagement.loadingNoteContent = false
    mockNoteManagement.noteContentData = loadedMarkdownContent('task-2')
    rerender(<HtmlNotes />)
    expect(screen.queryByRole('dialog', { name: 'Version history' })).not.toBeInTheDocument()
  })

  it('applies a restored version to the open note and remounts its editor', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      title: 'Lecture',
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.noteContentData = loadedMarkdownContent()
    render(<HtmlNotes />)
    await userEvent.click(screen.getByTestId('open-history'))
    expect(await screen.findByRole('dialog', { name: 'Version history' })).toBeVisible()
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-editor-reload-key', '0')

    await userEvent.click(screen.getByTestId('confirm-restore'))

    expect(mockNoteManagement.setNoteContentData).toHaveBeenCalledTimes(1)
    const updateNoteContent = mockNoteManagement.setNoteContentData.mock.calls[0][0] as (previous: any) => any
    expect(updateNoteContent(loadedMarkdownContent())).toEqual({
      ...loadedMarkdownContent(),
      content: '# Restored',
      version: 7,
    })
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-editor-reload-key', '1')
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Version history' })).not.toBeInTheDocument()
    })
    expect(mockClearMarkdownCache).toHaveBeenCalledWith('task-1')
    expect(mockNoteManagement.fetchNotes).toHaveBeenCalled()
    expect(mockNotifications.notifySuccess).toHaveBeenCalledWith('Success', 'Version restored')
  })

  it('reloads the open note through the shared refresh when an external agent edit is applied', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      title: 'Lecture',
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.noteContentData = loadedMarkdownContent()
    mockNoteManagement.refreshOpenNote.mockReset()
    mockNoteManagement.refreshOpenNote.mockImplementation(async () => {
      mockNoteManagementOptions.current?.onEditorReload?.()
      return { ...loadedMarkdownContent(), content: '# Agent update', version: 4 }
    })
    editorSave.current = null
    render(<HtmlNotes />)
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-editor-reload-key', '0')
    expect(mockNoteManagementOptions.current?.editorRef).toEqual(expect.objectContaining({ current: null }))

    await act(async () => {
      publishNoteBodyChanged('task-1')
    })

    await waitFor(() => expect(mockNoteManagement.refreshOpenNote).toHaveBeenCalledWith('task-1'))
    await waitFor(() => expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-editor-reload-key', '1'))
    expect(mockNoteManagement.reloadNoteContent).not.toHaveBeenCalled()
    expect(mockClearMarkdownCache).toHaveBeenCalledWith('task-1')
    expect(mockNoteManagement.fetchNotes).toHaveBeenCalled()
  })

  it('keeps the editor mounted when the shared refresh keeps unsaved input after an agent edit', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      title: 'Lecture',
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.noteContentData = loadedMarkdownContent()
    mockNoteManagement.refreshOpenNote.mockReset()
    mockNoteManagement.refreshOpenNote.mockResolvedValue(null)
    render(<HtmlNotes />)

    await act(async () => {
      publishNoteBodyChanged('task-1')
    })

    await waitFor(() => expect(mockNoteManagement.refreshOpenNote).toHaveBeenCalledWith('task-1'))
    expect(mockNoteManagement.reloadNoteContent).not.toHaveBeenCalled()
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-editor-reload-key', '0')
  })

  it('passes an agent edit for a different note to the shared refresh without remounting', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      title: 'Lecture',
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.noteContentData = loadedMarkdownContent()
    mockNoteManagement.refreshOpenNote.mockReset()
    mockNoteManagement.refreshOpenNote.mockResolvedValue(null)
    render(<HtmlNotes />)

    await act(async () => {
      publishNoteBodyChanged('task-2')
    })

    await waitFor(() => expect(mockNoteManagement.refreshOpenNote).toHaveBeenCalledWith('task-2'))
    expect(mockNoteManagement.reloadNoteContent).not.toHaveBeenCalled()
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-editor-reload-key', '0')
  })

  it('leaves the open note untouched when a restore finishes for the previous note', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      title: 'Lecture',
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.noteContentData = loadedMarkdownContent()
    const { rerender } = render(<HtmlNotes />)
    expect(historyDialogControl.onRestored).not.toBeNull()

    mockNoteManagement.selectedNote = {
      id: 'task-2-note.md',
      title: 'Next lecture',
      taskId: 'task-2',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.noteContentData = loadedMarkdownContent('task-2')
    rerender(<HtmlNotes />)
    const panel = screen.getByTestId('note-content-panel')
    expect(panel).toHaveAttribute('data-note-content', '# Lecture')
    expect(panel).toHaveAttribute('data-note-version', '1')

    act(() => {
      historyDialogControl.onRestored!('task-1', { success: true, version: 7, content: '# Restored' })
    })

    expect(mockNoteManagement.setNoteContentData).not.toHaveBeenCalled()
    expect(mockNoteManagement.reloadNoteContent).not.toHaveBeenCalled()
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-editor-reload-key', '0')
    expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-note-content', '# Lecture')
    expect(mockClearMarkdownCache).toHaveBeenCalledWith('task-1')
    expect(mockNoteManagement.fetchNotes).toHaveBeenCalled()
    expect(mockNotifications.notifySuccess).toHaveBeenCalledWith('Success', 'Version restored')
  })

  it('reloads notes and folders after the Trash view restored an item', async () => {
    mockFetchFolders.mockClear()
    mockNoteManagement.fetchNotes.mockClear()
    render(<HtmlNotes />)

    await userEvent.click(screen.getByTestId('trash-restored'))

    await waitFor(() => expect(mockFetchFolders).toHaveBeenCalledTimes(1))
    expect(mockNoteManagement.fetchNotes).toHaveBeenCalled()
  })

  it('does not reload notes and folders when a study branch is restored', async () => {
    mockFetchFolders.mockClear()
    mockNoteManagement.fetchNotes.mockClear()
    render(<HtmlNotes />)

    await userEvent.click(screen.getByTestId('study-branch-restored'))

    expect(mockFetchFolders).not.toHaveBeenCalled()
    expect(mockNoteManagement.fetchNotes).not.toHaveBeenCalled()
  })

  it('should call fetchNotes on refresh click', async () => {
    render(<HtmlNotes />)

    const refreshButton = screen.getByText('Refresh')
    await userEvent.click(refreshButton)

    expect(mockNoteManagement.fetchNotes).toHaveBeenCalledWith()
  })

  it('should render the page header text', async () => {
    render(<HtmlNotes />)

    await waitFor(() => {
      expect(screen.getByText('HTML Notes')).toBeInTheDocument()
    })
  })

  it('should show default message when no note is selected', async () => {
    mockNoteManagement.selectedNote = null

    render(<HtmlNotes />)

    await waitFor(() => {
      expect(screen.getByText('Select a note to view')).toBeInTheDocument()
    })
  })

  it.each([
    ['note', 'Lecture', 'Vectors'],
    ['My notes', 'My notes', 'My notes'],
  ])('shows the saved heading for %s across the workbench', async (name, before, after) => {
    const actual = await vi.importActual<typeof import('./useNoteManagement')>('./useNoteManagement')
    const item = { task_id: 'task-1', file_name: 'note.md', display_name: name, mtime: 1, heading: 'Lecture' }
    window.history.replaceState({}, '', '/html-notes?note=task-1')
    vi.stubGlobal('fetch', async () => Response.json(loadedMarkdownContent()))
    fetchNotesList.mockResolvedValueOnce([item]).mockResolvedValueOnce([{ ...item, heading: 'Vectors' }])
    const mocked = vi.mocked(useNoteManagement)
    const original = mocked.getMockImplementation()
    if (!original) throw new Error('Missing note management mock')
    mocked.mockImplementation(actual.useNoteManagement)
    try {
      render(<HtmlNotes />)
      expect(await screen.findByRole('heading', { name: before })).toBeVisible()
      await waitFor(() => expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-note-version', '1'))
      const save = editorSave.onChange
      if (!save) throw new Error('Missing editor save handler')
      act(() => save((previous) => previous && { ...previous, content: '# Vectors', version: 2 }))
      expect(await screen.findByRole('heading', { name: after })).toBeVisible()
      expect(await screen.findByTestId('select-note-task-1')).toHaveTextContent(after)
      const reads = fetchNotesList.mock.calls.length
      act(() => save((previous) => previous && { ...previous, content: '# Vectors\n\nMore text', version: 3 }))
      expect(fetchNotesList).toHaveBeenCalledTimes(reads)
      await userEvent.keyboard('{Control>}k{/Control}')
      expect(screen.getByRole('option', { name: after })).toBeVisible()
    } finally {
      mocked.mockImplementation(original)
      fetchNotesList.mockReset().mockResolvedValue([])
    }
  })

  it('shows the default note’s heading in the workbench and batch export list', async () => {
    const note = { id: 'n', title: 'note', heading: 'Vectors', taskId: 'n', fileName: 'note.md', noteType: 'markdown' }
    mockNoteManagement.notes = [note]
    mockNoteManagement.selectedNote = note
    mockNoteManagement.selectedNoteId = note.id
    render(<HtmlNotes />)
    expect(await screen.findByRole('heading', { name: 'Vectors' })).toBeVisible()
    act(() => invokeExport([note.id]))
    const dialog = await screen.findByRole('dialog', { name: 'Download note' })
    expect(within(dialog).getByRole('checkbox', { name: 'Vectors' })).toBeChecked()
    await userEvent.keyboard('{Control>}k{/Control}')
    expect(screen.queryByRole('dialog', { name: 'Quick switcher' })).not.toBeInTheDocument()
    expect(dialog).toBeVisible()
  })

  it('should show selected note title', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note1.html',
      title: 'My Important Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note1.html',
      noteType: 'html',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'

    render(<HtmlNotes />)

    await waitFor(() => {
      expect(screen.getByText('My Important Note')).toBeInTheDocument()
    })
  })

  it('opens Vibe Study by default, with the Chat icon one click away', async () => {
    window.localStorage.clear()
    const user = userEvent.setup()
    render(<HtmlNotes />)

    expect(await screen.findByRole('heading', { name: 'Vibe Study' })).toBeVisible()
    expect(screen.queryByTestId('chat-interface')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Chat' }))
    expect(screen.getByTestId('chat-interface')).toBeVisible()
    expect(screen.getByTestId('vibe-study-panel')).not.toBeVisible()
  })

  it('hands the open note to Vibe Study as its scope', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      taskId: 'task-1',
      fileName: 'note.md',
      title: 'Memory',
      htmlContent: '',
      noteType: 'markdown',
    }
    window.localStorage.clear()
    render(<HtmlNotes />)

    const panel = await screen.findByTestId('vibe-study-panel')
    expect(JSON.parse(panel.getAttribute('data-scope') ?? '')).toMatchObject({
      kind: 'html_note',
      task_id: 'task-1',
      file_name: 'note.md',
    })
  })

  it.each([true, false])('brings an anchored note draft into Vibe Study on selection, mobile %s', async (mobile) => {
    mockUseIsMobile.mockReturnValue(mobile)
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      taskId: 'task-1',
      fileName: 'note.md',
      title: 'Memory',
      noteType: 'markdown',
    }
    render(<HtmlNotes />)
    await userEvent.click(screen.getByRole('button', { name: 'Ask Vibe Study' }))
    const panel = await screen.findByTestId('vibe-study-panel')
    expect(panel).toBeVisible()
    expect(panel).toHaveAttribute('data-study-text', 'lecture passage')
    expect(new URLSearchParams(window.location.search).get('panel')).toBe('vibe')
  })

  it('disables both Vibe Study actions without a note', async () => {
    render(<HtmlNotes />)
    await userEvent.click(screen.getByRole('button', { name: 'Gradient descent' }))
    const card = within(screen.getByRole('dialog', { name: 'Gradient descent' }))
    expect(await card.findByRole('button', { name: 'Vibe Study' })).toBeDisabled()
    expect(await card.findByRole('button', { name: 'Self-test' })).toBeDisabled()
  })

  it('opens Vibe Study on the selected term even while Chat is open', async () => {
    const user = userEvent.setup()
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      taskId: 'task-1',
      fileName: 'note.md',
      title: 'Memory',
      noteType: 'markdown',
    }
    render(<HtmlNotes />)
    expect(await screen.findByTestId('chat-interface')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Gradient descent' }))
    const card = within(screen.getByRole('dialog', { name: 'Gradient descent' }))
    await user.click(await card.findByRole('button', { name: 'Vibe Study' }))

    const panel = screen.getByTestId('vibe-study-panel')
    expect(panel).toBeVisible()
    expect(panel).toHaveAttribute('data-deep-learn', 'point-7:Gradient descent')
    expect(screen.getByTestId('chat-interface')).not.toBeVisible()
    expect(new URLSearchParams(window.location.search).get('panel')).toBe('vibe')
  })

  it('names the panel the user opens in the URL and restores it after a reload', async () => {
    window.localStorage.clear()
    const user = userEvent.setup()
    const { unmount } = render(<HtmlNotes />)
    await user.click(screen.getByRole('button', { name: 'Chat' }))
    expect(new URLSearchParams(window.location.search).get('panel')).toBe('chat')
    unmount()

    window.localStorage.clear()
    render(<HtmlNotes />)
    expect(await screen.findByTestId('chat-interface')).toBeVisible()
  })

  it('moves the Chat icon to the left rail with the keyboard alternative to dragging', async () => {
    render(<HtmlNotes />)
    expect(await screen.findByTestId('chat-interface')).toBeVisible()
    fireEvent.keyDown(screen.getByRole('button', { name: 'Chat' }), { code: 'KeyL', altKey: true, shiftKey: true })
    expect(
      within(screen.getByRole('toolbar', { name: 'Left panels' })).getByRole('button', { name: 'Chat' }),
    ).toBeInTheDocument()
    expect(await screen.findByTestId('chat-interface')).toBeVisible()
  })

  it('shows the Chat panel through the Chat icon on mobile too', async () => {
    mockUseIsMobile.mockReturnValue(true)
    const user = userEvent.setup()
    render(<HtmlNotes />)
    await user.click(screen.getByRole('button', { name: 'Open Chat' }))
    expect(await screen.findByTestId('chat-interface')).toBeVisible()
    expect(new URLSearchParams(window.location.search).get('panel')).toBe('chat')
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(new URLSearchParams(window.location.search).has('panel')).toBe(false)
  })

  it('refreshes notes and opens the note saved from a chat branch after saving edits', async () => {
    const note = { taskId: 'chat-task', fileName: 'Chat.md', title: 'Chat' }
    mockNoteManagement.refreshNotes.mockResolvedValue([{ id: 'chat-task', taskId: 'chat-task' }])
    editorSave.current = vi.fn().mockResolvedValue(true)
    render(<HtmlNotes />)
    await waitFor(() => expect(chatNoteActions.current.onNoteSaved).toBeDefined())

    act(() => chatNoteActions.current.onNoteSaved!(note))

    expect(mockNoteManagement.fetchNotes).toHaveBeenCalled()
    expect(chatNoteActions.current.onOpenNote).toBeDefined()
    await act(async () => {
      await chatNoteActions.current.onOpenNote!(note)
    })
    expect(editorSave.current).toHaveBeenCalled()
    expect(mockNoteManagement.refreshNotes).toHaveBeenCalled()
    expect(editorSave.current.mock.invocationCallOrder[0]).toBeLessThan(
      mockNoteManagement.refreshNotes.mock.invocationCallOrder[0],
    )
    expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledWith('chat-task')
  })

  it('stays on the current note when saving edits before opening a chat note fails', async () => {
    const note = { taskId: 'chat-task', fileName: 'Chat.md', title: 'Chat' }
    mockNoteManagement.refreshNotes.mockResolvedValue([{ id: 'chat-task', taskId: 'chat-task' }])
    editorSave.current = vi.fn().mockResolvedValue(false)
    render(<HtmlNotes />)
    await waitFor(() => expect(chatNoteActions.current.onOpenNote).toBeDefined())

    await act(async () => {
      await chatNoteActions.current.onOpenNote!(note)
    })

    expect(editorSave.current).toHaveBeenCalled()
    expect(mockNoteManagement.refreshNotes).not.toHaveBeenCalled()
    expect(mockNoteManagement.handleSelectNote).not.toHaveBeenCalled()
  })

  it('keeps the current note when the refreshed list does not contain the saved chat note', async () => {
    const note = { taskId: 'chat-task', fileName: 'Chat.md', title: 'Chat' }
    mockNoteManagement.refreshNotes.mockResolvedValue([{ id: 'task-1-note.md', taskId: 'task-1' }])
    editorSave.current = vi.fn().mockResolvedValue(true)
    render(<HtmlNotes />)
    await waitFor(() => expect(chatNoteActions.current.onOpenNote).toBeDefined())

    await act(async () => {
      await chatNoteActions.current.onOpenNote!(note)
    })

    expect(mockNoteManagement.refreshNotes).toHaveBeenCalled()
    expect(mockNoteManagement.handleSelectNote).not.toHaveBeenCalled()
  })

  it('binds chat tools to the selected HTML note resource', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-renamed-note.md',
      title: 'Renamed note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'renamed-note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.selectedNoteId = 'task-1-renamed-note.md'
    window.history.replaceState({}, '', '/html-notes?panel=chat')

    render(<HtmlNotes />)

    await waitFor(() => {
      expect(screen.getByTestId('chat-interface')).toHaveAttribute(
        'data-resource-scope',
        JSON.stringify({ kind: 'html_note', task_id: 'task-1', file_name: 'renamed-note.md' }),
      )
    })
    expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-note-id', 'task-1')
    expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-note-id', 'task-1')
  })

  it('binds chat history to the stable task id for a long Chinese note title', async () => {
    const fileName = `${'长'.repeat(70)}.md`
    const taskId = 'chat-stable-task'
    mockNoteManagement.selectedNote = {
      id: `${taskId}-${fileName}`,
      title: '长'.repeat(70),
      htmlContent: '',
      createdAt: new Date(),
      taskId,
      fileName,
      noteType: 'markdown',
    }
    mockNoteManagement.selectedNoteId = `${taskId}-${fileName}`
    window.history.replaceState({}, '', '/html-notes?panel=chat')

    render(<HtmlNotes />)

    await waitFor(() => {
      expect(screen.getByTestId('chat-interface')).toHaveAttribute(
        'data-resource-scope',
        JSON.stringify({ kind: 'html_note', task_id: taskId, file_name: fileName }),
      )
    })
    expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-note-id', taskId)
  })

  describe('Chat opening', () => {
    it('tells Chat the note list is still loading', async () => {
      mockNoteManagement.notes = []
      mockNoteManagement.notesLoaded = false
      mockNoteManagement.loadingNotes = true
      mockNoteManagement.notesError = null
      render(<HtmlNotes />)

      await waitFor(() => expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-opening', 'loading'))
      expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-surface', 'note')
    })

    it('marks the opening failed when the note list could not be read and retries the list', async () => {
      mockNoteManagement.notes = []
      mockNoteManagement.notesLoaded = false
      mockNoteManagement.loadingNotes = false
      mockNoteManagement.notesError = new Error('offline')
      const user = userEvent.setup()
      render(<HtmlNotes />)

      await waitFor(() => expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-opening', 'failed'))
      await user.click(screen.getByTestId('chat-opening-retry'))
      expect(mockNoteManagement.fetchNotes).toHaveBeenCalled()
    })

    it('clears the opening once a note is selected', async () => {
      mockNoteManagement.notes = []
      mockNoteManagement.notesLoaded = false
      mockNoteManagement.loadingNotes = true
      mockNoteManagement.selectedNote = null
      mockNoteManagement.selectedNoteId = null
      const view = render(<HtmlNotes />)

      await waitFor(() => expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-opening', 'loading'))

      mockNoteManagement.selectedNote = {
        id: 'task-1-note.md',
        title: 'Lecture',
        htmlContent: '',
        createdAt: new Date(),
        taskId: 'task-1',
        fileName: 'note.md',
        noteType: 'markdown',
      }
      mockNoteManagement.selectedNoteId = 'task-1-note.md'
      view.rerender(<HtmlNotes />)

      await waitFor(() => expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-opening', 'none'))
    })

    it('clears the opening once an empty note list is known to have no notes', async () => {
      mockNoteManagement.notes = []
      mockNoteManagement.notesLoaded = false
      mockNoteManagement.loadingNotes = true
      mockNoteManagement.selectedNote = null
      mockNoteManagement.selectedNoteId = null
      const view = render(<HtmlNotes />)

      await waitFor(() => expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-opening', 'loading'))

      mockNoteManagement.notesLoaded = true
      mockNoteManagement.loadingNotes = false
      view.rerender(<HtmlNotes />)

      await waitFor(() => expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-opening', 'none'))
    })
  })

  describe('URL state', () => {
    const makeNote = (taskId: string) => ({
      id: `${taskId}-note.md`,
      title: `Note ${taskId}`,
      htmlContent: '',
      createdAt: new Date(),
      taskId,
      fileName: 'note.md',
      noteType: 'markdown',
    })

    it('selects the note named by ?note= when the list has it', async () => {
      mockNoteManagement.notes = [makeNote('task-1'), makeNote('task-2')]
      window.history.replaceState({}, '', '/html-notes?note=task-2')

      render(<HtmlNotes />)

      await waitFor(() => expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledWith('task-2-note.md'))
      expect(mockNoteGeneration.setSelectedGeneratingNoteId).toHaveBeenCalledWith(null)
    })

    it('saves pending edits before Back selects another note', async () => {
      mockNoteManagement.notes = [makeNote('task-1'), makeNote('task-2')]
      mockNoteManagement.selectedNote = makeNote('task-1')
      mockNoteManagement.selectedNoteId = 'task-1-note.md'
      editorSave.current = vi.fn().mockResolvedValue(true)
      window.history.replaceState({}, '', '/html-notes?note=task-1')
      render(<HtmlNotes />)
      await waitFor(() => expect(window.location.search).toBe('?note=task-1&panel=chat'))

      act(() => {
        window.history.pushState({}, '', '/html-notes?note=task-2')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })

      await waitFor(() => expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledWith('task-2-note.md'))
      expect(editorSave.current).toHaveBeenCalled()
    })

    it('stays on the open note and keeps the URL naming it when the save before Back fails', async () => {
      mockNoteManagement.notes = [makeNote('task-1'), makeNote('task-2')]
      mockNoteManagement.selectedNote = makeNote('task-1')
      mockNoteManagement.selectedNoteId = 'task-1-note.md'
      editorSave.current = vi.fn().mockResolvedValue(false)
      window.history.replaceState({}, '', '/html-notes?note=task-1')
      render(<HtmlNotes />)
      await waitFor(() => expect(window.location.search).toBe('?note=task-1&panel=chat'))

      act(() => {
        window.history.pushState({}, '', '/html-notes?note=task-2')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })

      await waitFor(() => expect(editorSave.current).toHaveBeenCalled())
      await waitFor(() => expect(window.location.search).toBe('?note=task-1'))
      expect(mockNoteManagement.handleSelectNote).not.toHaveBeenCalled()
    })

    it('keeps the open note when ?note= names a note that is not in the list', async () => {
      mockNoteManagement.notes = [makeNote('task-1')]
      mockNoteManagement.selectedNote = makeNote('task-1')
      mockNoteManagement.selectedNoteId = 'task-1-note.md'
      window.history.replaceState({}, '', '/html-notes?note=foreign-task')

      render(<HtmlNotes />)

      await waitFor(() => expect(window.location.search).toBe('?note=task-1&panel=chat'))
      expect(mockNoteManagement.handleSelectNote).not.toHaveBeenCalled()
      expect(screen.getByTestId('note-content-panel')).toBeInTheDocument()
    })

    it('pushes a history entry when another note is selected', async () => {
      mockNoteManagement.notes = [makeNote('task-1'), makeNote('task-2')]
      mockNoteManagement.selectedNote = makeNote('task-1')
      mockNoteManagement.selectedNoteId = 'task-1-note.md'
      const { rerender } = render(<HtmlNotes />)
      await waitFor(() => expect(window.location.search).toBe('?note=task-1&panel=chat'))
      const entries = window.history.length

      mockNoteManagement.selectedNote = makeNote('task-2')
      mockNoteManagement.selectedNoteId = 'task-2-note.md'
      rerender(<HtmlNotes />)

      await waitFor(() => expect(window.location.search).toBe('?note=task-2&panel=chat'))
      expect(window.history.length).toBe(entries + 1)
    })

    it('opens the chat for panel=chat and keeps the URL in step with the chat toggle', async () => {
      const user = userEvent.setup()
      mockNoteManagement.selectedNote = makeNote('task-1')
      mockNoteManagement.selectedNoteId = 'task-1-note.md'
      window.history.replaceState({}, '', '/html-notes?note=task-1&panel=chat')

      render(<HtmlNotes />)
      expect(screen.getByTestId('chat-interface')).toBeInTheDocument()

      await user.click(
        within(screen.getByRole('toolbar', { name: 'Right panels' })).getByRole('button', { name: 'Chat' }),
      )
      expect(screen.getByTestId('chat-interface')).not.toBeVisible()
      expect(new URLSearchParams(window.location.search).has('panel')).toBe(false)

      await user.click(
        within(screen.getByRole('toolbar', { name: 'Right panels' })).getByRole('button', { name: 'Chat' }),
      )
      expect(screen.getByTestId('chat-interface')).toBeVisible()
      expect(new URLSearchParams(window.location.search).get('panel')).toBe('chat')
    })

    describe('layout actions that rewrite panel=', () => {
      const panelParam = () => new URLSearchParams(window.location.search).get('panel')

      beforeEach(() => {
        // No PDF, so the hidden PDF panel does not disturb the left slot during the test.
        mockGetPdfManifest.mockResolvedValue({})
        mockNoteManagement.selectedNote = makeNote('task-1')
        mockNoteManagement.selectedNoteId = 'task-1-note.md'
        window.history.replaceState({}, '', '/html-notes?note=task-1&panel=chat')
      })

      it('shows the default panel, Vibe Study, and names it in the URL when the layout is reset', async () => {
        const user = userEvent.setup()
        render(<HtmlNotes />)
        expect(screen.getByTestId('chat-interface')).toBeVisible()

        await user.click(screen.getByRole('button', { name: 'Reset layout' }))
        await act(async () => {})
        expect(screen.getByRole('heading', { name: 'Vibe Study' })).toBeVisible()
        expect(screen.getByTestId('chat-interface')).not.toBeVisible()
        expect(panelParam()).toBe('vibe')
      })

      it('keeps the new panel open when the user switches from Chat to Vibe Study', async () => {
        const user = userEvent.setup()
        render(<HtmlNotes />)
        await user.click(screen.getByRole('button', { name: 'Vibe Study' }))
        await act(async () => {})
        expect(screen.getByRole('heading', { name: 'Vibe Study' })).toBeVisible()
        expect(panelParam()).toBe('vibe')
        expect(screen.getByRole('button', { name: 'Collapse right panel' })).toBeInTheDocument()
      })

      it('keeps Chat open and named when the user moves it to the left rail', async () => {
        render(<HtmlNotes />)
        fireEvent.keyDown(screen.getByRole('button', { name: 'Chat' }), { code: 'KeyL', altKey: true, shiftKey: true })
        await act(async () => {})
        expect(screen.getByTestId('chat-interface')).toBeVisible()
        expect(panelParam()).toBe('chat')
      })
    })

    describe('MindMap panel', () => {
      const noteMap = {
        task_id: 'task-1',
        title: 'Lecture 1',
        course_id: null,
        sections: [{ id: 'methods', title: 'Methods', level: 2, parent_id: null }],
        points: [
          {
            id: 'p1',
            term: 'Gradient',
            kind: 'concept',
            mastery: 20,
            needs_attention: true,
            in_note: true,
            status: 'new',
            occurrences: [{ task_id: 'task-1', section_id: 'methods', count: 1 }],
            learned_in: null,
            definition: '',
            definition_source: '',
            source_url: null,
          },
        ],
        suggestions: [],
        suggestions_enabled: true,
        edges: [],
        earlier_truncated: false,
      }

      beforeEach(() => {
        mockGetPdfManifest.mockResolvedValue({})
        mockGetNoteMap.mockReset()
        mockGetNoteMap.mockResolvedValue(noteMap)
        mockNoteManagement.selectedNote = makeNote('task-1')
        mockNoteManagement.selectedNoteId = 'task-1-note.md'
      })

      afterEach(() => {
        // Unmount first: leaving the note records its reading position.
        cleanup()
        window.sessionStorage.clear()
        window.history.replaceState({}, '', '/html-notes')
      })

      it('shows the note map for panel=map and highlights the node the URL names', async () => {
        window.history.replaceState({}, '', '/html-notes?note=task-1&panel=map&node=p1')

        render(<HtmlNotes />)
        await settleLazyContent()

        const node = await screen.findByRole('treeitem', { name: 'Gradient' })
        expect(node).toHaveAttribute('aria-current', 'true')
        expect(mockGetNoteMap).toHaveBeenCalledWith('task-1', expect.anything())
        expect(screen.queryByText('A concept map of this note will live here.')).not.toBeInTheDocument()
      })

      it('reads the open map again after the Trash view restored a relation', async () => {
        window.history.replaceState({}, '', '/html-notes?note=task-1&panel=map')
        render(<HtmlNotes />)
        await settleLazyContent()
        await screen.findByRole('treeitem', { name: 'Gradient' })
        mockGetNoteMap.mockClear()
        mockNoteManagement.fetchNotes.mockClear()

        vi.useFakeTimers()
        try {
          fireEvent.click(screen.getByTestId('relation-restored'))
          // The map re-reads in the background after its refresh delay.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(1500)
          })
        } finally {
          vi.useRealTimers()
        }
        expect(mockGetNoteMap).toHaveBeenCalledTimes(1)
        expect(mockNoteManagement.fetchNotes).not.toHaveBeenCalled()
      })

      it('opens the map from its icon, and a node click writes its section and node into a new history entry', async () => {
        const user = userEvent.setup()
        window.history.replaceState({}, '', '/html-notes?note=task-1')
        render(<HtmlNotes />)

        await user.click(screen.getByRole('button', { name: 'MindMap' }))
        const entries = window.history.length
        await settleLazyContent()
        await user.click(await screen.findByRole('treeitem', { name: 'Gradient' }))

        expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
          note: 'task-1',
          sec: 'methods',
          panel: 'map',
          node: 'p1',
        })
        expect(window.history.length).toBe(entries + 1)
      })

      it('opens the new-note dialog for ?newNote= with the topic and removes the parameter', async () => {
        window.history.replaceState({}, '', '/html-notes?newNote=Eigenvalue&note=task-1')

        render(<HtmlNotes />)

        await waitFor(() => expect(screen.getByTestId('new-note-dialog')).toHaveAttribute('data-topic', 'Eigenvalue'))
        expect(mockNoteManagement.setIsDialogOpen).toHaveBeenCalledWith(true)
        expect(new URLSearchParams(window.location.search).has('newNote')).toBe(false)
        expect(new URLSearchParams(window.location.search).get('note')).toBe('task-1')
      })

      it('forgets the topic when the new-note dialog is cancelled', async () => {
        window.history.replaceState({}, '', '/html-notes?newNote=Eigenvalue')
        render(<HtmlNotes />)
        await waitFor(() => expect(screen.getByTestId('new-note-dialog')).toHaveAttribute('data-topic', 'Eigenvalue'))

        await userEvent.click(screen.getByRole('button', { name: 'cancel new note' }))

        expect(screen.getByTestId('new-note-dialog')).toHaveAttribute('data-topic', '')
      })
    })

    it('closes the chat when Back or Forward reaches an entry without the chat panel', async () => {
      mockNoteManagement.selectedNote = makeNote('task-1')
      mockNoteManagement.selectedNoteId = 'task-1-note.md'
      window.history.replaceState({}, '', '/html-notes?note=task-1&panel=chat')
      render(<HtmlNotes />)
      expect(screen.getByTestId('chat-interface')).toBeInTheDocument()

      act(() => {
        window.history.pushState({}, '', '/html-notes?note=task-1')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })

      await waitFor(() => expect(screen.getByTestId('chat-interface')).not.toBeVisible())
    })

    it('switches panels when Back or Forward reaches an entry that names another panel', async () => {
      mockNoteManagement.selectedNote = makeNote('task-1')
      mockNoteManagement.selectedNoteId = 'task-1-note.md'
      window.history.replaceState({}, '', '/html-notes?note=task-1&panel=vibe')
      render(<HtmlNotes />)
      expect(screen.getByRole('heading', { name: 'Vibe Study' })).toBeInTheDocument()

      act(() => {
        window.history.pushState({}, '', '/html-notes?note=task-1&panel=chat')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      await waitFor(() => expect(screen.getByTestId('chat-interface')).toBeVisible())
    })
  })

  describe('Chat write-back handle', () => {
    const markdownNote = {
      id: 'task-1-note.md',
      title: 'Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    }

    beforeEach(() => {
      window.history.replaceState({}, '', '/html-notes?panel=chat')
    })

    afterEach(() => {
      mockNoteManagement.isNoteEditEnabled = false
      editorSave.current = null
      editorEdits.current = {}
    })

    it('gives Chat a handle only while an editable markdown note is open', async () => {
      mockNoteManagement.selectedNote = markdownNote
      mockNoteManagement.selectedNoteId = markdownNote.id
      mockNoteManagement.isNoteEditEnabled = false
      const { unmount } = render(<HtmlNotes />)
      await waitFor(() => expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-has-writeback', 'false'))
      unmount()

      mockNoteManagement.isNoteEditEnabled = true
      mockNoteManagement.selectedNote = { ...markdownNote, fileName: 'note.html', noteType: 'html' }
      const htmlRender = render(<HtmlNotes />)
      await waitFor(() => expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-has-writeback', 'false'))
      htmlRender.unmount()

      mockNoteManagement.selectedNote = markdownNote
      render(<HtmlNotes />)
      await waitFor(() => expect(screen.getByTestId('chat-interface')).toHaveAttribute('data-has-writeback', 'true'))
    })

    it('routes Chat edits to the note editor, adding the reading position to insertions', async () => {
      mockNoteManagement.selectedNote = markdownNote
      mockNoteManagement.selectedNoteId = markdownNote.id
      mockNoteManagement.isNoteEditEnabled = true
      editorSave.current = vi.fn(async () => true)
      const insertBelowSelection = vi.fn(async () => ({ status: 'saved' as const }))
      const replaceParagraph = vi.fn(async () => ({ status: 'changed' as const }))
      const selectedParagraph = { markdown: 'A paragraph.', target: 'paragraph-target' }
      editorEdits.current = { insertBelowSelection, replaceParagraph, selectedParagraph: () => selectedParagraph }
      render(<HtmlNotes />)
      await waitFor(() => expect(chatWriteback.current).toBeDefined())

      const writeback = chatWriteback.current as NoteWriteback
      expect(writeback.selectedParagraph()).toEqual(selectedParagraph)
      await expect(writeback.insertBelowSelection('Text', 'From Chat')).resolves.toEqual({ status: 'saved' })
      expect(insertBelowSelection).toHaveBeenCalledWith('Text', 'From Chat', {})
      await expect(writeback.replaceParagraph('A paragraph.', 'B paragraph.', 'paragraph-target')).resolves.toEqual({
        status: 'changed',
      })
      expect(replaceParagraph).toHaveBeenCalledWith('A paragraph.', 'B paragraph.', 'paragraph-target')
    })

    it('reports the note as unavailable when the editor is not mounted', async () => {
      mockNoteManagement.selectedNote = markdownNote
      mockNoteManagement.selectedNoteId = markdownNote.id
      mockNoteManagement.isNoteEditEnabled = true
      editorSave.current = null
      render(<HtmlNotes />)
      await waitFor(() => expect(chatWriteback.current).toBeDefined())
      const writeback = chatWriteback.current as NoteWriteback
      await expect(writeback.insertBelowSelection('Text', 'From Chat')).resolves.toEqual({ status: 'unavailable' })
      await expect(writeback.replaceParagraph('a', 'b')).resolves.toEqual({ status: 'unavailable' })
      expect(writeback.selectedParagraph()).toBeNull()
    })
  })

  it('should render new note dialog', async () => {
    render(<HtmlNotes />)

    await waitFor(() => {
      expect(screen.getByTestId('new-note-dialog')).toBeInTheDocument()
    })
  })

  it('keeps the PDF sidebar shell as a flex-1 min-h-0 overflow-hidden container so viewer scrolling works', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note1.html',
      title: 'PDF Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note1.html',
      noteType: 'html',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'

    await act(async () => {
      render(<HtmlNotes />)
      await Promise.resolve()
    })

    const pdfButton = await screen.findByRole('button', { name: 'PDF' })
    await waitFor(() => expect(pdfButton).not.toHaveAttribute('aria-disabled', 'true'))
    await userEvent.click(pdfButton)
    const pdfViewer = await screen.findByTestId('sidebar-pdf-viewer')
    const pdfShell = pdfViewer.parentElement
    expect(pdfShell).toHaveClass('flex', 'flex-1', 'min-h-0', 'flex-col', 'overflow-hidden')
    const panel = pdfShell?.closest('[data-panel="pdf"]')
    expect(panel).toHaveClass('flex', 'min-h-0', 'min-w-0', 'flex-1', 'flex-col', 'overflow-hidden')
    expect(panel).toHaveAttribute('data-panel', 'pdf')
  })

  it('falls back to the note list when the manifest shows the open note has no PDF', async () => {
    mockGetPdfManifest.mockResolvedValue({})
    window.localStorage.setItem(
      'skiplec.workbench.layout',
      JSON.stringify({
        version: 1,
        slots: {
          left: { panels: ['notes', 'pdf'], open: ['pdf'], collapsed: false, size: 300 },
          right: { panels: ['vibe', 'chat'], open: ['vibe'], collapsed: false, size: 400 },
          top: { panels: ['map'], open: ['map'], collapsed: true, size: 240 },
        },
      }),
    )
    mockNoteManagement.selectedNote = {
      id: 'task-1-note1.html',
      title: 'No PDF Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note1.html',
      noteType: 'html',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'
    const stored = parseStoredLayout(window.localStorage.getItem(NOTES_LAYOUT_STORAGE_KEY), TEST_PANEL_METAS)
    render(<HtmlNotes />)
    expect(await screen.findByTestId('sidebar')).toBeVisible()
    expect(parseStoredLayout(window.localStorage.getItem(NOTES_LAYOUT_STORAGE_KEY), TEST_PANEL_METAS)).toEqual(stored)
  })

  it('keeps a split of the note list and the reader when a note block is clicked', async () => {
    mockGetMineruLayout.mockResolvedValue({
      pages: [
        {
          pageIndex: 0,
          width: 600,
          height: 800,
          blocks: [{ id: 'p0-b0', pageIndex: 0, type: 'text', bbox: [0, 0, 200, 80], text: 'Summary' }],
        },
      ],
      source_file: null,
    })
    window.localStorage.setItem(
      'skiplec.workbench.layout',
      JSON.stringify({
        version: 1,
        slots: {
          left: { panels: ['notes', 'pdf'], open: ['notes', 'pdf'], collapsed: false, size: 300 },
          right: { panels: ['vibe', 'chat'], open: ['vibe'], collapsed: false, size: 400 },
          top: { panels: ['map'], open: ['map'], collapsed: true, size: 240 },
        },
      }),
    )
    mockNoteManagement.selectedNote = {
      id: 'task-1-note1.html',
      title: 'PDF Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note1.html',
      noteType: 'html',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'
    render(<HtmlNotes />)
    expect(await screen.findByTestId('sidebar-pdf-viewer')).toBeVisible()

    // A block in the note jumps the reader to its page; the reader is already on screen, so the
    // split the user set up stays.
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Open source block p0-b0' }))
    const left = document.querySelector('[data-slot="left"]') as HTMLElement
    expect(left.querySelectorAll('[data-panel]:not([hidden])')).toHaveLength(2)
    expect(left.querySelector('[data-split-handle]')).not.toBeNull()
  })

  it('keeps a split of the note list and the reader on a citation jump', async () => {
    window.localStorage.setItem(
      'skiplec.workbench.layout',
      JSON.stringify({
        version: 1,
        slots: {
          left: { panels: ['notes', 'pdf'], open: ['notes', 'pdf'], collapsed: false, size: 300 },
          right: { panels: ['vibe', 'chat'], open: ['vibe'], collapsed: false, size: 400 },
          top: { panels: ['map'], open: ['map'], collapsed: true, size: 240 },
        },
      }),
    )
    mockNoteManagement.selectedNote = {
      id: 'task-1-note1.html',
      title: 'PDF Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note1.html',
      noteType: 'html',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'
    render(<HtmlNotes />)
    expect(await screen.findByTestId('sidebar-pdf-viewer')).toBeVisible()

    // A citation in the note turns the reader to another file; the reader is already on screen,
    // so the split the user set up stays.
    act(() => {
      window.dispatchEvent(new CustomEvent('citation-jump', { detail: { hash: 'hashB', page: 4 } }))
    })
    await waitFor(() =>
      expect(screen.getByTestId('sidebar-pdf-viewer')).toHaveTextContent('task/task-1/file/hashB.pdf'),
    )
    const left = document.querySelector('[data-slot="left"]') as HTMLElement
    expect(left.querySelectorAll('[data-panel]:not([hidden])')).toHaveLength(2)
    expect(left.querySelector('[data-split-handle]')).not.toBeNull()
  })

  it('keeps a stored split of the note list and the reader while the note loads', async () => {
    window.localStorage.setItem(
      'skiplec.workbench.layout',
      JSON.stringify({
        version: 1,
        slots: {
          left: { panels: ['notes', 'pdf'], open: ['notes', 'pdf'], collapsed: false, size: 300 },
          right: { panels: ['vibe', 'chat'], open: ['vibe'], collapsed: false, size: 400 },
          top: { panels: ['map'], open: ['map'], collapsed: true, size: 240 },
        },
      }),
    )
    // The page opens before a note is selected: no manifest is known yet, and that moment must
    // leave the stored layout alone instead of reading it as "this note has no PDF".
    let view: ReturnType<typeof render> | undefined
    await act(async () => {
      view = render(<HtmlNotes />)
      await Promise.resolve()
    })
    mockNoteManagement.selectedNote = {
      id: 'task-1-note1.html',
      title: 'PDF Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note1.html',
      noteType: 'html',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'
    await act(async () => {
      view?.rerender(<HtmlNotes />)
      await Promise.resolve()
    })

    expect(await screen.findByTestId('sidebar-pdf-viewer')).toBeVisible()
    await waitFor(() => expect(mockGetPdfManifest).toHaveBeenCalledWith('task-1'))
    expect(screen.getByTestId('sidebar')).toBeVisible()
    const left = document.querySelector('[data-slot="left"]') as HTMLElement
    expect(left.querySelectorAll('[data-panel]:not([hidden])')).toHaveLength(2)
    expect(left.querySelector('[data-split-handle]')).not.toBeNull()
  })

  it("shows the slot's next panel instead of an empty PDF reader on another side when the note has no PDF", async () => {
    mockGetPdfManifest.mockResolvedValue({})
    window.localStorage.setItem(
      'skiplec.workbench.layout',
      JSON.stringify({
        version: 1,
        slots: {
          left: { panels: ['notes'], open: ['notes'], collapsed: false, size: 300 },
          right: { panels: ['vibe', 'chat', 'pdf'], open: ['pdf'], collapsed: false, size: 400 },
          top: { panels: ['map'], open: ['map'], collapsed: true, size: 240 },
        },
      }),
    )
    mockNoteManagement.selectedNote = {
      id: 'task-1-note1.html',
      title: 'No PDF Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note1.html',
      noteType: 'html',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'
    render(<HtmlNotes />)
    expect(await screen.findByRole('heading', { name: 'Vibe Study' })).toBeVisible()
    expect(screen.queryByRole('heading', { name: 'PDF Viewer' })).not.toBeInTheDocument()
  })

  it('leaves a PDF panel the user moved to another side alone when a note with a PDF opens', async () => {
    window.localStorage.setItem(
      'skiplec.workbench.layout',
      JSON.stringify({
        version: 1,
        slots: {
          left: { panels: ['notes'], open: ['notes'], collapsed: false, size: 300 },
          right: { panels: ['vibe', 'chat', 'pdf'], open: ['vibe'], collapsed: false, size: 400 },
          top: { panels: ['map'], open: ['map'], collapsed: true, size: 240 },
        },
      }),
    )
    mockNoteManagement.selectedNote = {
      id: 'task-1-note1.html',
      title: 'PDF Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note1.html',
      noteType: 'html',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'
    render(<HtmlNotes />)
    const user = userEvent.setup()
    await waitFor(() =>
      expect(
        within(screen.getByRole('toolbar', { name: 'Right panels' })).getByRole('button', { name: 'PDF' }),
      ).not.toHaveAttribute('aria-disabled'),
    )
    expect(screen.queryByTestId('sidebar-pdf-viewer')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Vibe Study' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'PDF' }))
    expect(await screen.findByTestId('sidebar-pdf-viewer')).toBeVisible()
  })

  it('switches to the referenced PDF and opens the PDF sidebar on citation jump without a selector UI', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note1.html',
      title: 'PDF Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note1.html',
      noteType: 'html',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'

    await act(async () => {
      render(<HtmlNotes />)
      await Promise.resolve()
    })

    expect(screen.queryByText('PDF switcher')).not.toBeInTheDocument()

    act(() => {
      window.dispatchEvent(
        new CustomEvent('citation-jump', {
          detail: { hash: 'hashB', page: 4 },
        }),
      )
    })

    await waitFor(() => {
      expect(screen.getByTestId('sidebar-pdf-viewer')).toHaveTextContent(
        'https://api.example.com/html_notes/task/task-1/file/hashB.pdf',
      )
    })
  })

  it('never requests the previous note PDF hash under the newly selected note', async () => {
    const noteFor = (taskId: string) => ({
      id: `${taskId}-note1.html`,
      title: `Note ${taskId}`,
      htmlContent: '',
      createdAt: new Date(),
      taskId,
      fileName: 'note1.html',
      noteType: 'html' as const,
    })
    mockNoteManagement.selectedNote = noteFor('task-1')
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'
    mockGetPdfManifest.mockImplementation(async (taskId: string) =>
      taskId === 'task-1'
        ? {
            hashA: { original_name: 'a.pdf', hash_name: 'hashA.pdf', pages: 10 },
            hashB: { original_name: 'b.pdf', hash_name: 'hashB.pdf', pages: 8 },
          }
        : { hashC: { original_name: 'c.pdf', hash_name: 'hashC.pdf', pages: 3 } },
    )

    let view: ReturnType<typeof render> | undefined
    await act(async () => {
      view = render(<HtmlNotes />)
      await Promise.resolve()
    })
    act(() => {
      window.dispatchEvent(new CustomEvent('citation-jump', { detail: { hash: 'hashB', page: 4 } }))
    })
    await waitFor(() =>
      expect(screen.getByTestId('sidebar-pdf-viewer')).toHaveTextContent('task/task-1/file/hashB.pdf'),
    )
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>
    fetchMock.mockClear()

    mockNoteManagement.selectedNote = noteFor('task-2')
    mockNoteManagement.selectedNoteId = 'task-2-note1.html'
    await act(async () => {
      view?.rerender(<HtmlNotes />)
      await Promise.resolve()
    })

    await waitFor(() => expect(mockGetPdfManifest).toHaveBeenCalledWith('task-2'))
    await act(async () => {
      await Promise.resolve()
    })
    const requested = fetchMock.mock.calls.map(([url]) => String(url))
    expect(requested.filter((url) => url.includes('task/task-2/file/') && !url.includes('hashC'))).toEqual([])
  })

  it('opens the source PDF named by a shared link at its page', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note1.html',
      title: 'PDF Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note1.html',
      noteType: 'html',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'
    window.history.replaceState({}, '', '/html-notes?note=task-1&pdf=hashB&p=5')

    render(<HtmlNotes />)

    const viewer = await screen.findByTestId('sidebar-pdf-viewer')
    await waitFor(() => {
      expect(viewer).toHaveTextContent('https://api.example.com/html_notes/task/task-1/file/hashB.pdf')
      expect(viewer).toHaveAttribute('data-jump-page', '5')
    })
  })

  it('keeps the list and layout for a shared-link PDF hash the note does not have until the reader is opened', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note1.html',
      title: 'PDF Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note1.html',
      noteType: 'html',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'
    window.history.replaceState({}, '', '/html-notes?note=task-1&pdf=missing&p=5')
    const stored = window.localStorage.getItem(NOTES_LAYOUT_STORAGE_KEY)

    render(<HtmlNotes />)

    expect(await screen.findByTestId('sidebar')).toBeVisible()
    expect(screen.queryByTestId('sidebar-pdf-viewer')).not.toBeInTheDocument()
    expect(window.localStorage.getItem(NOTES_LAYOUT_STORAGE_KEY)).toBe(stored)
    const pdfButton = await screen.findByRole('button', { name: 'PDF' })
    await waitFor(() => expect(pdfButton).not.toHaveAttribute('aria-disabled', 'true'))
    await userEvent.click(pdfButton)
    const viewer = await screen.findByTestId('sidebar-pdf-viewer')
    expect(viewer).toHaveTextContent('hashA.pdf')
    expect(viewer).toHaveAttribute('data-jump-page', '')
  })

  it('opens the mobile PDF drawer at the referenced page on citation jump', async () => {
    mockUseIsMobile.mockReturnValue(true)
    mockNoteManagement.selectedNote = {
      id: 'task-1-note.md',
      title: 'PDF Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note.md'

    render(<HtmlNotes />)
    await waitFor(() => expect(mockGetPdfManifest).toHaveBeenCalledWith('task-1'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    act(() => {
      window.dispatchEvent(
        new CustomEvent('citation-jump', {
          detail: { hash: 'hashB', page: 4 },
        }),
      )
    })

    const drawer = await screen.findByRole('dialog')
    expect(drawer).toContainElement(screen.getByTestId('sidebar-pdf-viewer'))
    expect(screen.getByTestId('sidebar-pdf-viewer')).toHaveAttribute('data-jump-page', '4')
    expect(screen.getByTestId('sidebar-pdf-viewer')).toHaveTextContent(
      'https://api.example.com/html_notes/task/task-1/file/hashB.pdf',
    )
  })

  it('uses the manifest hash_name when building the PDF viewer URL', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note1.html',
      title: 'PDF Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note1.html',
      noteType: 'html',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'
    mockGetPdfManifest.mockResolvedValue({
      logicalHash: {
        original_name: 'calculus source.pdf',
        hash_name: 'stored calculus.pdf',
        pages: 0,
      },
    })

    render(<HtmlNotes />)

    const pdfButton = await screen.findByRole('button', { name: 'PDF' })
    await waitFor(() => expect(pdfButton).not.toHaveAttribute('aria-disabled', 'true'))
    await userEvent.click(pdfButton)
    expect(await screen.findByTestId('sidebar-pdf-viewer')).toHaveTextContent(
      'https://api.example.com/html_notes/task/task-1/file/stored%20calculus.pdf',
    )
  })

  it('resolves a replaced citation hash alias to the current PDF at the cited page', async () => {
    mockNoteManagement.selectedNote = {
      id: 'task-1-note1.html',
      title: 'PDF Note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'task-1',
      fileName: 'note1.html',
      noteType: 'html',
    }
    mockNoteManagement.selectedNoteId = 'task-1-note1.html'
    mockGetPdfManifest.mockResolvedValue({
      newHash: {
        original_name: 'new-slides.pdf',
        hash_name: 'new-slides.pdf',
        pages: 2,
        aliases: ['oldHash'],
      },
      appendixHash: {
        original_name: 'appendix.pdf',
        hash_name: 'appendix.pdf',
        pages: 3,
      },
    })

    render(<HtmlNotes />)
    const pdfButton = await screen.findByRole('button', { name: 'PDF' })
    await waitFor(() => expect(pdfButton).not.toHaveAttribute('aria-disabled', 'true'))
    await userEvent.click(pdfButton)
    const viewer = await screen.findByTestId('sidebar-pdf-viewer')
    await waitFor(() =>
      expect(viewer).toHaveTextContent('https://api.example.com/html_notes/task/task-1/file/new-slides.pdf'),
    )

    act(() => {
      window.dispatchEvent(new CustomEvent('citation-jump', { detail: { hash: 'oldHash', page: 4 } }))
    })

    await waitFor(() => expect(viewer).toHaveAttribute('data-jump-page', '4'))
    expect(viewer).toHaveTextContent('https://api.example.com/html_notes/task/task-1/file/new-slides.pdf')
    expect(viewer).not.toHaveTextContent('oldHash.pdf')
  })

  describe('retrying a missing PDF after the manifest changes', () => {
    const note = (taskId: string) => ({
      id: `${taskId}-note1.html`,
      title: `Note ${taskId}`,
      htmlContent: '',
      createdAt: new Date(),
      taskId,
      fileName: 'note1.html',
      noteType: 'html' as const,
    })
    const oldManifest = { oldHash: { original_name: 'old.pdf', hash_name: 'old.pdf', pages: 4 } }
    const replacedManifest = {
      newHash: { original_name: 'new.pdf', hash_name: 'new.pdf', pages: 6, aliases: ['oldHash'] },
    }
    async function openMissingPdf(page = 3) {
      mockNoteManagement.selectedNote = note('task-1')
      mockNoteManagement.selectedNoteId = 'task-1-note1.html'
      let resolveManifest: ((manifest: Record<string, unknown>) => void) | undefined
      mockGetPdfManifest.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveManifest = resolve
          }),
      )
      await act(async () => {
        render(<HtmlNotes />)
        await Promise.resolve()
      })
      await act(async () => {
        resolveManifest?.(oldManifest)
        await Promise.resolve()
        await Promise.resolve()
      })
      act(() => {
        window.dispatchEvent(new CustomEvent('citation-jump', { detail: { hash: 'oldHash', page } }))
      })
      const viewer = await screen.findByTestId('sidebar-pdf-viewer')
      await waitFor(() =>
        expect(viewer).toHaveTextContent('https://api.example.com/html_notes/task/task-1/file/old.pdf'),
      )
      expect(viewer).toHaveAttribute('data-jump-page', String(page))
      return viewer
    }

    it('opens the aliased replacement at the cited page', async () => {
      mockGetPdfManifest.mockResolvedValue(oldManifest)
      const viewer = await openMissingPdf()
      mockGetPdfManifest.mockResolvedValue(replacedManifest)

      await userEvent.click(screen.getByRole('button', { name: 'Retry missing PDF' }))

      await waitFor(() =>
        expect(screen.getByTestId('sidebar-pdf-viewer')).toHaveTextContent(
          'https://api.example.com/html_notes/task/task-1/file/new.pdf',
        ),
      )
      expect(screen.getByTestId('sidebar-pdf-viewer')).toHaveAttribute('data-jump-page', '3')
      expect(viewer).not.toBeInTheDocument()
    })

    it('keeps the old address when the new manifest has no entry for the old hash', async () => {
      mockGetPdfManifest.mockResolvedValue(oldManifest)
      const viewer = await openMissingPdf()
      mockGetPdfManifest.mockResolvedValue({
        otherHash: { original_name: 'other.pdf', hash_name: 'other.pdf', pages: 2 },
      })

      await userEvent.click(screen.getByRole('button', { name: 'Retry missing PDF' }))

      await waitFor(() => expect(mockGetPdfManifest).toHaveBeenCalledTimes(2))
      await act(async () => {
        await Promise.resolve()
      })
      expect(viewer).toBeInTheDocument()
      expect(viewer).toHaveTextContent('https://api.example.com/html_notes/task/task-1/file/old.pdf')
      expect(viewer).toHaveAttribute('data-jump-page', '3')
    })

    it('keeps the old address when the manifest request fails', async () => {
      mockGetPdfManifest.mockResolvedValue(oldManifest)
      const viewer = await openMissingPdf()
      mockGetPdfManifest.mockRejectedValueOnce(new Error('offline'))

      await userEvent.click(screen.getByRole('button', { name: 'Retry missing PDF' }))

      await waitFor(() => expect(mockGetPdfManifest).toHaveBeenCalledTimes(2))
      await act(async () => {
        await Promise.resolve()
      })
      expect(viewer).toBeInTheDocument()
      expect(viewer).toHaveTextContent('https://api.example.com/html_notes/task/task-1/file/old.pdf')
      expect(viewer).toHaveAttribute('data-jump-page', '3')
    })

    it('ignores the answer when the note switched while the manifest was loading', async () => {
      let resolveInitial: ((manifest: Record<string, unknown>) => void) | undefined
      let resolveRetry: ((manifest: Record<string, unknown>) => void) | undefined
      mockGetPdfManifest
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveInitial = resolve
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveRetry = resolve
            }),
        )
        .mockResolvedValue({ task2Hash: { original_name: 'task2.pdf', hash_name: 'task2.pdf', pages: 2 } })
      let view: ReturnType<typeof render> | undefined
      mockNoteManagement.selectedNote = note('task-1')
      mockNoteManagement.selectedNoteId = 'task-1-note1.html'
      await act(async () => {
        view = render(<HtmlNotes />)
        await Promise.resolve()
      })
      await act(async () => {
        resolveInitial?.(oldManifest)
        await Promise.resolve()
        await Promise.resolve()
      })
      act(() => {
        window.dispatchEvent(new CustomEvent('citation-jump', { detail: { hash: 'oldHash', page: 3 } }))
      })
      const firstViewer = await screen.findByTestId('sidebar-pdf-viewer')
      await waitFor(() =>
        expect(firstViewer).toHaveTextContent('https://api.example.com/html_notes/task/task-1/file/old.pdf'),
      )
      await waitFor(() => expect(firstViewer).toHaveAttribute('data-jump-page', '3'))

      await userEvent.click(screen.getByRole('button', { name: 'Retry missing PDF' }))
      await waitFor(() => expect(mockGetPdfManifest).toHaveBeenCalledTimes(2))

      mockNoteManagement.selectedNote = note('task-2')
      mockNoteManagement.selectedNoteId = 'task-2-note1.html'
      await act(async () => {
        view?.rerender(<HtmlNotes />)
        await Promise.resolve()
      })
      const secondViewer = await screen.findByTestId('sidebar-pdf-viewer')
      await waitFor(() =>
        expect(secondViewer).toHaveTextContent('https://api.example.com/html_notes/task/task-2/file/task2.pdf'),
      )
      expect(secondViewer).toHaveAttribute('data-jump-page', '')

      await act(async () => {
        resolveRetry?.(replacedManifest)
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(secondViewer).toBeInTheDocument()
      expect(secondViewer).toHaveTextContent('https://api.example.com/html_notes/task/task-2/file/task2.pdf')
      expect(secondViewer).toHaveAttribute('data-jump-page', '')
      expect(mockGetPdfManifest).toHaveBeenCalledTimes(3)
    })
  })

  it('keeps the left reader on the attached PDF while its refreshed manifest is loading', async () => {
    const importedNote = {
      id: 'imported-task-note.md',
      title: 'Imported note',
      htmlContent: '',
      createdAt: new Date(),
      taskId: 'imported-task',
      fileName: 'note.md',
      noteType: 'markdown',
      sharedSourceTaskId: 'source-task',
    }
    mockNoteManagement.notes = [importedNote]
    mockNoteManagement.selectedNote = importedNote
    mockNoteManagement.selectedNoteId = importedNote.id
    window.history.replaceState({}, '', '/html-notes?importedTaskId=imported-task')

    let resolveRefreshedManifest: ((manifest: Record<string, unknown>) => void) | undefined
    mockGetPdfManifest.mockResolvedValueOnce({}).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefreshedManifest = resolve
        }),
    )

    render(<HtmlNotes />)

    const user = userEvent.setup()
    const pdf = new File(['%PDF-1.7'], 'attached.pdf', { type: 'application/pdf' })
    await user.upload(await screen.findByLabelText('PDF file'), pdf)
    await user.click(screen.getByRole('button', { name: 'Upload PDF' }))
    await waitFor(() => expect(mockGetPdfManifest).toHaveBeenCalledTimes(2))

    await act(async () => {
      resolveRefreshedManifest?.({
        attachedHash: {
          original_name: 'attached.pdf',
          hash_name: 'attachedHash.pdf',
          pages: 0,
        },
      })
    })

    expect(await screen.findByTestId('sidebar-pdf-viewer')).toHaveTextContent(
      'https://api.example.com/html_notes/task/imported-task/file/attachedHash.pdf',
    )
  })

  it('should display generating note title when generating note is selected', async () => {
    mockNoteGeneration.selectedGeneratingNote = {
      id: 'gen-1',
      title: 'Generating Note Title',
      status: 'generating',
      content: '',
      taskId: 'gen-task-1',
      taskFolder: 'folder-1',
      createdAt: new Date(),
    }

    render(<HtmlNotes />)

    await waitFor(() => {
      expect(screen.getByText('Generating Note Title')).toBeInTheDocument()
    })
  })

  it.each(['Retry slides', 'Retry images'])('keeps a recovered failure visible after %s', async (action) => {
    const card = { id: 'card-1', recovery: 'history', status: action === 'Retry slides' ? 'error' : 'partial_failure' }
    mockNoteGeneration.generatingNotes = [card]
    mockNoteGeneration.selectedGeneratingNoteId = card.id
    mockNoteGeneration.selectedGeneratingNote = card
    render(<HtmlNotes />)
    await userEvent.click(screen.getByRole('button', { name: action }))
    if (action === 'Retry slides') expect(mockNoteGeneration.handleRetryStage.mock.calls[0][0]).toBe(card.id)
    const update = mockNoteGeneration.setGeneratingNotes.mock.lastCall?.[0]
    expect(update([card])).toEqual([{ ...card, recovery: 'session' }])
  })

  describe('Delete functionality', () => {
    const note = { id: 'note-1', taskId: 'folder-1', title: 'Lecture', fileName: 'lecture.md' }
    const card = { id: 'card-1', taskFolder: 'folder-1', title: 'Lecture' }

    function openDeleteDialog(target: typeof card | typeof note) {
      mockNoteManagement.deleteDialogOpen = true
      mockNoteManagement.noteToDelete = {
        id: target.id,
        title: target.title,
        taskId: 'taskId' in target ? target.taskId : '',
      }
      render(<HtmlNotes />)
      return within(screen.getByTestId('delete-confirm-dialog'))
    }

    it.each([
      ['en', 'Delete Unfinished Task'],
      ['zh', '删除未完成任务'],
    ] as const)('names the unfinished task and warns of permanent deletion in %s', (language, title) => {
      mockNoteGeneration.generatingNotes = [card]
      const dialog = openDeleteDialog(card)
      const heading = dialog.getByRole('heading').textContent ?? ''
      expect(createLocaleI18n(language).getResource(language, 'translation', heading)).toBe(title)
      expect(dialog.getByText('permanent')).toBeInTheDocument()
      expect(dialog.getByTestId('delete-description')).toHaveTextContent(
        'This note is not finished, so its files and progress are permanently deleted.',
      )
    })

    it.each([
      { name: 'a regeneration card', target: card, cards: [{ ...card, regenerate: true }], notes: [] },
      { name: 'a card sharing a listed note folder', target: card, cards: [card], notes: [note] },
      { name: 'a regular note', target: note, cards: [], notes: [note] },
    ])('shows Trash recovery for $name', ({ target, cards, notes }) => {
      mockNoteManagement.notes = notes
      mockNoteGeneration.generatingNotes = cards
      const dialog = openDeleteDialog(target)
      expect(dialog.getByRole('heading', { name: 'Delete Note' })).toBeInTheDocument()
      expect(dialog.getByText('trash')).toBeInTheDocument()
      expect(dialog.queryByTestId('delete-description')).not.toBeInTheDocument()
    })

    it.each([
      ['en', 'Remove this enrichment', 'The note stays. This enrichment result will not be written to it.'],
      ['zh', '移除这次丰富', '笔记保留，这次的丰富结果不会写入。'],
    ] as const)(
      'asks to remove an enrichment card and keep the note in %s',
      (language, expectedTitle, expectedDescription) => {
        mockNoteManagement.notes = []
        mockNoteGeneration.generatingNotes = [{ ...card, enrichment: true }]
        const dialog = openDeleteDialog(card)
        const heading = dialog.getByRole('heading').textContent ?? ''
        expect(createLocaleI18n(language).getResource(language, 'translation', heading)).toBe(expectedTitle)
        const description = dialog.getByTestId('delete-description').textContent ?? ''
        expect(createLocaleI18n(language).getResource(language, 'translation', description)).toBe(
          expectedDescription,
        )
        expect(dialog.getByText('permanent')).toBeInTheDocument()
        expect(dialog.queryByText('trash')).not.toBeInTheDocument()
      },
    )

    it('should call handleDeleteNoteRequest when delete is clicked', async () => {
      mockNoteManagement.notes = [
        {
          id: 'task-1-note1.html',
          title: 'Test Note',
          htmlContent: '',
          createdAt: new Date(),
          taskId: 'task-1',
          fileName: 'note1.html',
          noteType: 'html',
        },
      ]

      render(<HtmlNotes />)

      const deleteButton = await screen.findByTestId('delete-note-task-1-note1.html')
      await userEvent.click(deleteButton)

      expect(mockNoteManagement.handleDeleteNoteRequest).toHaveBeenCalledWith('task-1-note1.html', 'Test Note')
    })
  })

  describe('layout with missing PDF or video', () => {
    const meta = TEST_PANEL_METAS
    const makeNote = (taskId: string, noteType: 'markdown' | 'html' = 'markdown') => ({
      id: `${taskId}-note.${noteType === 'markdown' ? 'md' : 'html'}`,
      title: `Note ${taskId}`,
      htmlContent: '',
      createdAt: new Date(),
      taskId,
      fileName: `note.${noteType === 'markdown' ? 'md' : 'html'}`,
      noteType,
    })
    const pdfManifest = { hashA: { original_name: 'slides.pdf', hash_name: 'hashA.pdf', pages: 10 } }
    const videoFile = { file_name: 'lecture.mp4', content_type: 'video/mp4', size: 1024, modified_at: 1 }
    const storedLayout = () => parseStoredLayout(window.localStorage.getItem(NOTES_LAYOUT_STORAGE_KEY), meta)
    const writeLayout = (layout: ReturnType<typeof defaultLayout>) =>
      window.localStorage.setItem(NOTES_LAYOUT_STORAGE_KEY, serializeLayout(layout))
    const slotEl = (slot: string) => document.querySelector(`[data-slot="${slot}"]`) as HTMLElement
    const shownPanels = (slot: string) =>
      Array.from(slotEl(slot).querySelectorAll('[data-panel]:not([hidden])')).map((el) => el.getAttribute('data-panel'))
    const splitHandle = (slot: string) => slotEl(slot).querySelector('[data-split-handle]') as HTMLElement | null
    const showNote = (view: ReturnType<typeof render>, note: ReturnType<typeof makeNote>) => {
      mockNoteManagement.selectedNote = note
      mockNoteManagement.selectedNoteId = note.id
      view.rerender(<HtmlNotes />)
    }
    const reloadView = (view: ReturnType<typeof render>) => {
      view.unmount()
      return render(<HtmlNotes />)
    }
    const clickPanelIcon = (panel: string, shiftKey = false) => {
      const button = document.querySelector(`[data-panel-icon="${panel}"]`)
      expect(button).not.toBeNull()
      fireEvent.click(button as HTMLElement, { shiftKey })
    }
    const setManifests = (pdf: Record<string, Record<string, unknown>>, video: Record<string, unknown[]> = {}) => {
      mockGetPdfManifest.mockImplementation(async (taskId: string) => pdf[taskId] ?? {})
      mockGetVideoManifest.mockImplementation(async (taskId: string) => ({ videos: video[taskId] ?? [] }))
    }
    const splitLeftNotesAnd = (panel: 'pdf' | 'video') => {
      let layout = layoutReducer(defaultLayout(meta), { type: 'activate', panel: 'notes' }, meta)
      if (panel === 'video') {
        layout = layoutReducer(layout, { type: 'toggleSplit', panel: 'video' }, meta)
        return layoutReducer(layout, { type: 'setSplitRatio', slot: 'left', ratio: 0.4 }, meta)
      }
      layout = layoutReducer(layout, { type: 'toggleSplit', panel: 'pdf' }, meta)
      layout = layoutReducer(layout, { type: 'setSplitRatio', slot: 'left', ratio: 0.3 }, meta)
      return layoutReducer(layout, { type: 'resize', slot: 'left', size: 480 }, meta)
    }
    const rightSlotWith = (panel: 'pdf' | 'vibe' | 'chat') =>
      parseStoredLayout(
        JSON.stringify({
          version: 1,
          slots: {
            left: {
              panels: ['notes', 'video'],
              view: { kind: 'one', panel: 'notes' },
              collapsed: false,
              size: 300,
            },
            right: {
              panels: ['pdf', 'vibe', 'chat'],
              view: { kind: 'one', panel },
              collapsed: false,
              size: 400,
            },
            top: { panels: ['map'], view: { kind: 'one', panel: 'map' }, collapsed: true, size: 240 },
          },
        }),
        meta,
      )

    beforeEach(() => {
      mockGetNoteMap.mockResolvedValue({
        task_id: 'task-1',
        title: 'Note',
        course_id: null,
        sections: [],
        points: [],
        edges: [],
        earlier_truncated: false,
      })
    })

    it(
      'restores the PDF split after switching through a note without PDF',
      async () => {
        const slot = 'left'
        const expectedRemaining = 'notes'
        const orientation = 'horizontal'
        const layout = splitLeftNotesAnd('pdf')
        writeLayout(layout)
        const pdfNote = makeNote('task-1', 'html')
        const noPdfNote = makeNote('task-2')
        mockNoteManagement.notes = [pdfNote, noPdfNote]
        mockNoteManagement.selectedNote = pdfNote
        mockNoteManagement.selectedNoteId = pdfNote.id
        setManifests({ 'task-1': pdfManifest })
        const view = render(<HtmlNotes />)

        await waitFor(() => expect(shownPanels(slot)).toHaveLength(2))
        const conflict = splitHandle(slot)
        expect(conflict).not.toBeNull()
        expect(conflict).toHaveAttribute('aria-orientation', orientation)
        const before = {
          snapshot: {
            style: slotEl(slot).getAttribute('style'),
            panels: shownPanels(slot),
            orientation: conflict?.getAttribute('aria-orientation'),
            ratio: conflict?.getAttribute('aria-valuenow'),
            collapsed: slotEl(slot).getAttribute('data-collapsed'),
          },
        }
        expect(storedLayout()).toEqual(layout)

        showNote(view, noPdfNote)
        await waitFor(() => expect(shownPanels(slot)).toEqual([expectedRemaining]))
        expect(splitHandle(slot)).toBeNull()
        expect(slotEl(slot).getAttribute('style')).toBe(before.snapshot.style)
        expect(slotEl(slot).getAttribute('data-collapsed')).toBe(before.snapshot.collapsed)
        expect(storedLayout()).toEqual(layout)

        showNote(view, pdfNote)
        await waitFor(() => expect(shownPanels(slot)).toHaveLength(2))
        const restored = splitHandle(slot)
        expect({
          style: slotEl(slot).getAttribute('style'),
          panels: shownPanels(slot),
          orientation: restored?.getAttribute('aria-orientation'),
          ratio: restored?.getAttribute('aria-valuenow'),
          collapsed: slotEl(slot).getAttribute('data-collapsed'),
        }).toEqual(before.snapshot)
        expect(storedLayout()).toEqual(layout)
      },
    )

    it('replaces a missing PDF with the next panel, disables its icon and restores after a reload', async () => {
      const saved = layoutReducer(
        layoutReducer(defaultLayout(meta), { type: 'activate', panel: 'pdf' }, meta),
        { type: 'resize', slot: 'left', size: 333 },
        meta,
      )
      writeLayout(saved)
      const withPdf = makeNote('task-1', 'html')
      const noPdfWithVideo = makeNote('task-2')
      mockNoteManagement.notes = [withPdf, noPdfWithVideo]
      mockNoteManagement.selectedNote = noPdfWithVideo
      mockNoteManagement.selectedNoteId = noPdfWithVideo.id
      setManifests({ 'task-1': pdfManifest }, { 'task-2': [videoFile] })
      let view = render(<HtmlNotes />)

      await waitFor(() => expect(shownPanels('left')).toEqual(['video']))
      expect(screen.getByRole('button', { name: 'PDF' })).toHaveAttribute('aria-disabled', 'true')
      expect(storedLayout()).toEqual(saved)

      // A reload on the same note keeps the replacement and the saved layout.
      view.unmount()
      view = render(<HtmlNotes />)
      await waitFor(() => expect(shownPanels('left')).toEqual(['video']))
      expect(screen.getByRole('button', { name: 'PDF' })).toHaveAttribute('aria-disabled', 'true')
      expect(storedLayout()).toEqual(saved)

      showNote(view, withPdf)
      await waitFor(() => expect(shownPanels('left')).toEqual(['pdf']))
      expect(screen.getByRole('button', { name: 'PDF' })).not.toHaveAttribute('aria-disabled', 'true')
      expect(storedLayout()).toEqual(saved)
    })

    it('keeps a panel the user picked in a note without PDF when switching back', async () => {
      const saved = layoutReducer(defaultLayout(meta), { type: 'activate', panel: 'pdf' }, meta)
      writeLayout(saved)
      const pdfNote = makeNote('task-1', 'html')
      const noPdfNote = makeNote('task-2')
      mockNoteManagement.notes = [pdfNote, noPdfNote]
      mockNoteManagement.selectedNote = noPdfNote
      mockNoteManagement.selectedNoteId = noPdfNote.id
      setManifests({ 'task-1': pdfManifest }, { 'task-2': [videoFile], 'task-1': [videoFile] })
      const view = render(<HtmlNotes />)

      await waitFor(() => expect(shownPanels('left')).toEqual(['video']))
      await userEvent.click(screen.getByRole('button', { name: 'Notes' }))
      await waitFor(() => expect(shownPanels('left')).toEqual(['notes']))
      await waitFor(() => expect(storedLayout().slots.left.view).toEqual({ kind: 'one', panel: 'notes' }))

      showNote(view, pdfNote)
      await waitFor(() => expect(mockGetPdfManifest).toHaveBeenCalledWith('task-1'))
      await waitFor(() => expect(shownPanels('left')).toEqual(['notes']))
      expect(screen.queryByTestId('sidebar-pdf-viewer')).not.toBeInTheDocument()
      expect(storedLayout().slots.left.view).toEqual({ kind: 'one', panel: 'notes' })
    })

    it('keeps the list across several notes picked from it until the user opens PDF', async () => {
      const firstPdf = makeNote('task-1', 'html')
      const noPdf = makeNote('task-2')
      const secondPdf = makeNote('task-3', 'html')
      mockNoteManagement.notes = [firstPdf, noPdf, secondPdf]
      mockNoteManagement.selectedNote = firstPdf
      mockNoteManagement.selectedNoteId = firstPdf.id
      const saved = splitLeftNotesAnd('pdf')
      writeLayout(saved)
      setManifests({ 'task-1': pdfManifest, 'task-3': pdfManifest })
      const view = render(<HtmlNotes />)

      await waitFor(() => expect(shownPanels('left')).toEqual(['notes', 'pdf']))
      const sidebar = screen.getByTestId('sidebar')

      await userEvent.click(screen.getByTestId(`select-note-${noPdf.id}`))
      expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledWith(noPdf.id)
      showNote(view, noPdf)
      await waitFor(() => expect(shownPanels('left')).toEqual(['notes']))
      expect(screen.getByTestId('sidebar')).toBe(sidebar)
      expect(storedLayout()).toEqual(saved)

      await userEvent.click(screen.getByTestId(`select-note-${secondPdf.id}`))
      showNote(view, secondPdf)
      await waitFor(() => expect(shownPanels('left')).toEqual(['notes', 'pdf']))
      expect(screen.getByTestId('sidebar')).toBe(sidebar)
      expect(storedLayout()).toEqual(saved)

      await userEvent.click(screen.getByRole('button', { name: 'PDF' }))
      await waitFor(() => expect(shownPanels('left')).toEqual(['pdf']))
      expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument()
    })

    it('restores the note and its sources after 2 storage 503s per read', async () => {
      const failures = 2
      const actual = await vi.importActual<typeof import('./useNoteManagement')>('./useNoteManagement')
      const mocked = vi.mocked(useNoteManagement)
      const original = mocked.getMockImplementation()
      if (!original) throw new Error('Missing note management mock')
      mocked.mockImplementation(actual.useNoteManagement)
      fetchNotesList.mockResolvedValue([
        { task_id: 'task-0', file_name: 'intro.html', mtime: 1 },
        { task_id: 'task-1', file_name: 'note.md', mtime: 2 },
      ])
      const saved = splitLeftNotesAnd('pdf')
      writeLayout(saved)
      const api = registerHtmlNotesApi(new ApiClient())
      mockGetPdfManifest.mockImplementation(api.getPdfManifest)
      mockGetVideoManifest.mockImplementation(api.getVideoManifest)
      mockGetMineruLayout.mockImplementation(api.getMineruLayout)
      fetchAllPagesJson.mockImplementation(api.getAllPagesJson)
      const data: Record<string, unknown> = {
        content: loadedMarkdownContent(),
        slides_img: { page_001: { brief_summary: 'Slide' } },
        'pdf-manifest': pdfManifest,
        'video-manifest': { videos: [videoFile] },
        'mineru-layout': { pages: [{ blocks: [{ id: 'p0-b0' }] }] },
      }
      const calls: Record<string, number> = {}
      vi.stubGlobal('fetch', async (url: string) => {
        const key = url.split('/').at(url.endsWith('/all_pages.json') ? -2 : -1) ?? ''
        if (!url.includes('/task-1/') || !(key in data)) return new Response('{}')
        calls[key] = (calls[key] ?? 0) + 1
        return calls[key] <= failures
          ? new Response('{}', { status: 503 })
          : new Response(JSON.stringify(data[key]), { headers: { 'Content-Type': 'application/json' } })
      })
      window.history.replaceState({}, '', '/html-notes?note=task-0')
      try {
        render(<HtmlNotes />)
        await waitFor(() => expect(mockGetMineruLayout).toHaveBeenCalledWith('task-0'))
        await userEvent.click(await screen.findByTestId('select-note-task-1'))
        const retry = await screen.findByText('Retry body')
        await screen.findByText(/Could not load the PDF list/)
        await waitFor(() => expect(shownPanels('left')).toEqual(['notes']))
        expect(Object.values(calls)).toEqual([2, 2, 2, 2, 2])
        expect(storedLayout()).toEqual(saved)
        fireEvent.click(retry)
        const panel = screen.getByTestId('note-content-panel')
        await waitFor(() => expect(panel).toHaveAttribute('data-note-content', '# Lecture'))
        await waitFor(() => expect(panel).toHaveAttribute('data-blocks', '1'))
        await waitFor(() => expect(shownPanels('left')).toContain('pdf'))
        expect(screen.getByRole('button', { name: 'Video' })).not.toHaveAttribute('aria-disabled', 'true')
        await waitFor(() =>
          expect(
            screen.queryByText(/Could not load the PDF list|Some (materials|image descriptions) could not be loaded/),
          ).toBeNull(),
        )
        expect(Object.values(calls)).toEqual(Array(5).fill(failures + 1))
        expect(
          fetchAllPagesJson.mock.calls.filter(([task, folder]) => task === 'task-1' && folder === 'frames'),
        ).toHaveLength(1)
        expect(storedLayout()).toEqual(saved)
      } finally {
        mocked.mockImplementation(original)
        fetchAllPagesJson.mockResolvedValue(null)
        fetchNotesList.mockResolvedValue([])
      }
    })

    it('retries only the failed PDF list', async () => {
      const note = makeNote('task-1')
      mockNoteManagement.notes = [note]
      mockNoteManagement.selectedNote = note
      mockNoteManagement.selectedNoteId = note.id
      mockNoteManagement.noteContentData = loadedMarkdownContent()
      mockGetPdfManifest.mockRejectedValueOnce(new Error('Storage unavailable')).mockResolvedValue(pdfManifest)
      render(<HtmlNotes />)
      const notice = await screen.findByRole('alert')
      expect(notice).toHaveTextContent('Could not load the PDF list.')
      expect(notice).toHaveTextContent('Storage unavailable')
      const pdf = () => screen.getByRole('button', { name: 'PDF' })
      const hint = 'Could not load the PDF list. Use Retry above the note.'
      expect(pdf()).toHaveAttribute('aria-description', hint)
      expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-note-content', '# Lecture')
      fireEvent.click(within(notice).getByText('Retry'))
      await waitFor(() => expect(notice).not.toBeInTheDocument())
      expect(pdf()).not.toHaveAttribute('aria-description', hint)
      expect(pdf()).not.toHaveAttribute('aria-disabled', 'true')
      expect(mockGetPdfManifest).toHaveBeenCalledTimes(2)
      expect(mockGetVideoManifest).toHaveBeenCalledTimes(1)
      expect(mockGetMineruLayout).toHaveBeenCalledTimes(1)
      expect(mockNoteManagement.retryLoadNoteContent).not.toHaveBeenCalled()
    })

    it('keeps the materials notice for a video failure', async () => {
      const note = makeNote('task-1')
      mockNoteManagement.notes = [note]
      mockNoteManagement.selectedNote = note
      mockNoteManagement.selectedNoteId = note.id
      mockGetVideoManifest.mockRejectedValueOnce(new Error('Storage unavailable'))
      render(<HtmlNotes />)
      expect(await screen.findByRole('alert')).toHaveTextContent('Some materials could not be loaded.')
    })

    it('keeps the previous layout until both manifests arrive and ignores a late answer from a note left behind', async () => {
      const saved = splitLeftNotesAnd('pdf')
      writeLayout(saved)
      const noteA = makeNote('task-a', 'html')
      const noteB = makeNote('task-b')
      const noteC = makeNote('task-c', 'html')
      mockNoteManagement.notes = [noteA, noteB, noteC]
      mockNoteManagement.selectedNote = noteA
      mockNoteManagement.selectedNoteId = noteA.id
      let resolvePdfB!: (value: Record<string, unknown>) => void
      let resolveVideoB!: (value: { videos: unknown[] }) => void
      mockGetPdfManifest.mockImplementation((taskId: string) => {
        if (taskId === 'task-b')
          return new Promise((resolve) => {
            resolvePdfB = resolve
          })
        return Promise.resolve(pdfManifest)
      })
      mockGetVideoManifest.mockImplementation((taskId: string) => {
        if (taskId === 'task-b')
          return new Promise((resolve) => {
            resolveVideoB = resolve
          })
        return Promise.resolve({ videos: [videoFile] })
      })
      const view = render(<HtmlNotes />)

      await waitFor(() => expect(shownPanels('left')).toEqual(['notes', 'pdf']))

      showNote(view, noteB)
      await waitFor(() => expect(mockGetPdfManifest).toHaveBeenCalledWith('task-b'))
      expect(shownPanels('left')).toEqual(['notes', 'pdf'])
      expect(storedLayout()).toEqual(saved)

      await act(async () => {
        resolvePdfB({})
        await Promise.resolve()
      })
      // The video manifest of the same note is still in flight, so the previous layout stays.
      expect(shownPanels('left')).toEqual(['notes', 'pdf'])

      showNote(view, noteC)
      await waitFor(() => expect(mockGetVideoManifest).toHaveBeenCalledWith('task-c'))
      await waitFor(() => expect(shownPanels('left')).toEqual(['notes', 'pdf']))

      await act(async () => {
        resolveVideoB({ videos: [] })
        await Promise.resolve()
      })
      expect(shownPanels('left')).toEqual(['notes', 'pdf'])
      expect(storedLayout()).toEqual(saved)
    })

    it('keeps the desktop layout when the mobile drawer opens a panel or selects a note', async () => {
      mockUseIsMobile.mockReturnValue(true)
      const noPdf = makeNote('task-1')
      const withPdf = makeNote('task-2', 'html')
      mockNoteManagement.notes = [noPdf, withPdf]
      mockNoteManagement.selectedNote = noPdf
      mockNoteManagement.selectedNoteId = noPdf.id
      const saved = splitLeftNotesAnd('pdf')
      writeLayout(saved)
      setManifests({ 'task-2': pdfManifest })
      const view = render(<HtmlNotes />)

      await userEvent.click(screen.getByRole('button', { name: 'Open Notes' }))
      await waitFor(() => expect(screen.getByRole('dialog')).toBeVisible())
      await userEvent.click(screen.getByTestId(`select-note-${withPdf.id}`))
      expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledWith(withPdf.id)
      showNote(view, withPdf)
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(storedLayout()).toEqual(saved)

      act(() => {
        window.dispatchEvent(new CustomEvent('citation-jump', { detail: { hash: 'hashA', page: 2 } }))
      })
      await waitFor(() => expect(screen.getByRole('dialog')).toBeVisible())
      expect(screen.getByTestId('sidebar-pdf-viewer')).toBeVisible()
      expect(storedLayout()).toEqual(saved)
    })

    it('keeps the Notes panel on reload after a PDF link opened and the user returned to Notes', async () => {
      writeLayout(defaultLayout(meta))
      const pdfNote = makeNote('task-1', 'html')
      mockNoteManagement.notes = [pdfNote]
      mockNoteManagement.selectedNote = pdfNote
      mockNoteManagement.selectedNoteId = pdfNote.id
      setManifests({ 'task-1': pdfManifest })
      window.history.replaceState({}, '', '/html-notes?note=task-1&pdf=hashA&p=1')
      const view = render(<HtmlNotes />)

      await waitFor(() => expect(shownPanels('left')).toEqual(['pdf']))
      clickPanelIcon('notes')
      await waitFor(() => expect(shownPanels('left')).toEqual(['notes']))
      await waitFor(() => expect(storedLayout().slots.left.view).toEqual({ kind: 'one', panel: 'notes' }))

      reloadView(view)
      await waitFor(() => expect(mockGetPdfManifest.mock.calls.length).toBeGreaterThanOrEqual(2))
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100))
      })
      expect(shownPanels('left')).toEqual(['notes'])
      expect(storedLayout().slots.left.view).toEqual({ kind: 'one', panel: 'notes' })
    })

    it('opens a PDF link on reload when its first manifest failed', async () => {
      writeLayout(rightSlotWith('vibe'))
      const pdfNote = makeNote('task-1', 'html')
      mockNoteManagement.notes = [pdfNote]
      mockNoteManagement.selectedNote = pdfNote
      mockNoteManagement.selectedNoteId = pdfNote.id
      mockGetVideoManifest.mockResolvedValue({ videos: [] })
      mockGetPdfManifest.mockResolvedValue(pdfManifest)
      mockGetPdfManifest.mockRejectedValueOnce(new Error('network down'))
      window.history.replaceState({}, '', '/html-notes?note=task-1&pdf=hashA&p=1')
      const view = render(<HtmlNotes />)

      await waitFor(() => expect(mockGetPdfManifest).toHaveBeenCalledTimes(1))
      await act(async () => {
        await Promise.resolve()
      })
      await waitFor(() => expect(screen.getByRole('button', { name: 'PDF' })).toHaveAttribute('aria-disabled', 'true'))
      act(() => writeHistoryReadingPosition('task-1', { headingId: 'task-1', hash: 'hashA', page: 1 }))

      reloadView(view)
      await waitFor(() => expect(shownPanels('right')).toEqual(['pdf']))
      await waitFor(() => expect(storedLayout().slots.right.view).toEqual({ kind: 'one', panel: 'pdf' }))
    })

    it('opens the PDF named by a shared link in a right slot that also holds panel=vibe', async () => {
      const pdfNote = makeNote('task-1', 'html')
      mockNoteManagement.notes = [pdfNote]
      mockNoteManagement.selectedNote = pdfNote
      mockNoteManagement.selectedNoteId = pdfNote.id
      setManifests({ 'task-1': pdfManifest })
      writeLayout(rightSlotWith('vibe'))
      window.history.replaceState({}, '', '/html-notes?note=task-1&panel=vibe&pdf=hashA&p=5')

      render(<HtmlNotes />)

      await waitFor(() => expect(shownPanels('right')).toEqual(['pdf']))
      const viewer = await screen.findByTestId('sidebar-pdf-viewer')
      expect(viewer).toHaveTextContent('hashA.pdf')
      expect(viewer).toHaveAttribute('data-jump-page', '5')
      expect(storedLayout().slots.right.view).toEqual({ kind: 'one', panel: 'pdf' })
    })

    it('keeps a PDF opened from a source block after visiting a note without PDF', async () => {
      mockGetMineruLayout.mockResolvedValue({
        pages: [
          {
            pageIndex: 0,
            width: 600,
            height: 800,
            blocks: [{ id: 'p0-b0', pageIndex: 0, type: 'text', bbox: [0, 0, 200, 80], text: 'Summary' }],
          },
        ],
        source_file: null,
      })
      const pdfNote = makeNote('task-1', 'html')
      const noPdfNote = makeNote('task-2')
      mockNoteManagement.notes = [pdfNote, noPdfNote]
      mockNoteManagement.selectedNote = pdfNote
      mockNoteManagement.selectedNoteId = pdfNote.id
      setManifests({ 'task-1': pdfManifest })
      writeLayout(rightSlotWith('vibe'))
      window.history.replaceState({}, '', '/html-notes?note=task-1')

      const view = render(<HtmlNotes />)
      await waitFor(() => expect(mockGetPdfManifest).toHaveBeenCalledWith('task-1'))
      await userEvent.click(screen.getByRole('button', { name: 'Chat' }))
      await userEvent.click(screen.getByRole('button', { name: 'Vibe Study' }))
      await waitFor(() => expect(new URLSearchParams(window.location.search).get('panel')).toBe('vibe'))
      const block = await screen.findByRole('button', { name: 'Open source block p0-b0' })
      await userEvent.click(block)
      await waitFor(() => expect(shownPanels('right')).toEqual(['pdf']))

      showNote(view, noPdfNote)
      await waitFor(() => expect(screen.getByRole('button', { name: 'PDF' })).toHaveAttribute('aria-disabled', 'true'))
      expect(storedLayout().slots.right.view).toEqual({ kind: 'one', panel: 'pdf' })

      showNote(view, pdfNote)
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'PDF' })).not.toHaveAttribute('aria-disabled', 'true'),
      )
      expect(shownPanels('right')).toEqual(['pdf'])
      expect(storedLayout().slots.right.view).toEqual({ kind: 'one', panel: 'pdf' })
    })

    it('opens the cited PDF after the manifest request failed', async () => {
      const pdfNote = makeNote('task-1', 'html')
      mockNoteManagement.notes = [pdfNote]
      mockNoteManagement.selectedNote = pdfNote
      mockNoteManagement.selectedNoteId = pdfNote.id
      mockGetPdfManifest.mockRejectedValue(new Error('503'))
      mockGetVideoManifest.mockResolvedValue({ videos: [] })
      writeLayout(defaultLayout(meta))
      window.history.replaceState({}, '', '/html-notes?note=task-1')

      render(<HtmlNotes />)
      await waitFor(() => expect(screen.getByRole('button', { name: 'PDF' })).toHaveAttribute('aria-disabled', 'true'))

      act(() => {
        window.dispatchEvent(new CustomEvent('citation-jump', { detail: { hash: 'hashA', page: 4 } }))
      })

      await waitFor(() => expect(shownPanels('left')).toEqual(['pdf']))
      const viewer = await screen.findByTestId('sidebar-pdf-viewer')
      expect(viewer).toHaveTextContent('hashA.pdf')
      expect(viewer).toHaveAttribute('data-jump-page', '4')
    })

    it('keeps the saved PDF right panel when Vibe Study records a tab in a note without PDF', async () => {
      const saved = rightSlotWith('pdf')
      writeLayout(saved)
      const pdfNote = makeNote('task-1', 'html')
      const noPdfNote = makeNote('task-2')
      mockNoteManagement.notes = [pdfNote, noPdfNote]
      mockNoteManagement.selectedNote = noPdfNote
      mockNoteManagement.selectedNoteId = noPdfNote.id
      setManifests({ 'task-1': pdfManifest })
      const view = render(<HtmlNotes />)

      await waitFor(() => expect(shownPanels('right')).toEqual(['vibe']))
      await userEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
      await waitFor(() => expect(new URLSearchParams(window.location.search).get('panel')).toBe('vibe'))
      expect(storedLayout().slots.right.view).toEqual({ kind: 'one', panel: 'pdf' })

      showNote(view, pdfNote)
      await waitFor(() => expect(shownPanels('right')).toEqual(['pdf']))
      expect(storedLayout().slots.right.view).toEqual({ kind: 'one', panel: 'pdf' })
    })

    it('shows and saves Vibe Study for a fresh panel=vibe link', async () => {
      writeLayout(rightSlotWith('pdf'))
      const pdfNote = makeNote('task-1', 'html')
      mockNoteManagement.notes = [pdfNote]
      mockNoteManagement.selectedNote = pdfNote
      mockNoteManagement.selectedNoteId = pdfNote.id
      setManifests({ 'task-1': pdfManifest })
      window.history.replaceState({ usr: null, key: 'k1', idx: 1 }, '', '/html-notes?note=task-1&panel=vibe')

      render(<HtmlNotes />)
      await settleLazyContent()

      expect(storedLayout().slots.right.view).toEqual({ kind: 'one', panel: 'vibe' })
      expect(shownPanels('right')).toEqual(['vibe'])
    })
    it('keeps the saved PDF layout through Back and Forward between notes carrying the same panel=vibe', async () => {
      const pdfNote = makeNote('task-1', 'html')
      const otherPdfNote = makeNote('task-3', 'html')
      mockNoteManagement.notes = [pdfNote, otherPdfNote]
      mockNoteManagement.selectedNote = pdfNote
      mockNoteManagement.selectedNoteId = pdfNote.id
      setManifests({ 'task-1': pdfManifest, 'task-3': pdfManifest })
      const saved = rightSlotWith('pdf')
      writeLayout(saved)
      window.history.replaceState({}, '', '/html-notes?note=task-1&panel=vibe&pdf=hashA&p=1')
      const view = render(<HtmlNotes />)

      await waitFor(() => expect(shownPanels('right')).toEqual(['pdf']))
      expect(storedLayout()).toEqual(saved)

      act(() => {
        window.history.pushState({}, '', '/html-notes?note=task-3&panel=vibe')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      await waitFor(() => expect(mockNoteManagement.handleSelectNote).toHaveBeenCalledWith(otherPdfNote.id))
      showNote(view, otherPdfNote)
      await waitFor(() => expect(mockGetPdfManifest).toHaveBeenCalledWith('task-3'))
      expect(new URLSearchParams(window.location.search).get('panel')).toBe('vibe')
      await waitFor(() => expect(shownPanels('right')).toEqual(['pdf']))
      expect(storedLayout()).toEqual(saved)
    })

    describe('in-app navigation to the open note without panel=', () => {
      const urlParam = (name: string) => new URLSearchParams(window.location.search).get(name)
      const LoadingPage = lazy(() => new Promise<never>(() => {}))
      let navigate!: ReturnType<typeof useNavigate>
      function NavigateProbe() {
        navigate = useNavigate()
        return null
      }
      // Like the app: a page whose code is still loading hides the notes page and keeps it mounted.
      const renderRoutes = () =>
        render((slotProps) => (
          <>
            <NavigateProbe />
            <Suspense fallback={<p>Loading page</p>}>
              <Routes>
                <Route path="/html-notes" element={cloneElement(<HtmlNotes />, { ...slotProps } as object)} />
                <Route path="/paper-reader" element={<LoadingPage />} />
                <Route path="/courses" element={<p>Loaded page</p>} />
              </Routes>
            </Suspense>
          </>
        ))
      const go = async (to: string) => {
        await act(async () => navigate(to))
      }
      const goBack = async () => {
        await act(async () => {
          const popped = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }))
          navigate(-1)
          await popped
        })
      }

      beforeEach(() => {
        const note = makeNote('task-1')
        mockNoteManagement.notes = [note]
        mockNoteManagement.selectedNote = note
        mockNoteManagement.selectedNoteId = note.id
        setManifests({})
        writeLayout(rightSlotWith('vibe'))
        window.history.replaceState({}, '', '/html-notes?note=task-1')
      })
      const roundTrip = async () => {
        await go('/courses')
        await screen.findByText('Loaded page')
        expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument()
        await go('/html-notes')
        await waitFor(() => expect(urlParam('note')).toBe('task-1'))
      }

      it(
        'keeps the right panel open and named, and Back to an entry without a panel collapses it',
        async () => {
          renderRoutes()
          await waitFor(() => expect(shownPanels('right')).toEqual(['vibe']))
          await userEvent.click(screen.getByRole('button', { name: 'Collapse right panel' }))
          expect(storedLayout().slots.right.collapsed).toBe(true)
          expect(urlParam('panel')).toBeNull()
          await go('/html-notes?note=task-1&panel=vibe')
          await waitFor(() => expect(shownPanels('right')).toEqual(['vibe']))
          const saved = storedLayout()

          await go('/html-notes')

          expect(shownPanels('right')).toEqual(['vibe'])
          expect(storedLayout()).toEqual(saved)
          expect(urlParam('note')).toBe('task-1')
          expect(urlParam('panel')).toBe('vibe')

          await goBack()
          expect(shownPanels('right')).toEqual(['vibe'])
          await goBack()
          expect(urlParam('panel')).toBeNull()
          expect(storedLayout().slots.right.collapsed).toBe(true)
        },
      )

      it('writes the visible panel back into the address after the notes page remounts', async () => {
        renderRoutes()
        await go('/html-notes?note=task-1&panel=vibe')
        await waitFor(() => expect(shownPanels('right')).toEqual(['vibe']))
        const saved = storedLayout()

        await roundTrip()
        await waitFor(() => expect(urlParam('panel')).toBe('vibe'))
        expect(shownPanels('right')).toEqual(['vibe'])
        expect(storedLayout()).toEqual(saved)
      })

      it('writes the saved panel into the address when the page is reloaded without one', async () => {
        writeLayout(rightSlotWith('vibe'))
        window.history.replaceState({}, '', '/html-notes?note=task-1')
        renderRoutes()

        await waitFor(() => expect(urlParam('panel')).toBe('vibe'))
        expect(urlParam('note')).toBe('task-1')
        expect(shownPanels('right')).toEqual(['vibe'])
      })

      it('keeps the right panel open when the reader returns while another page is still loading', async () => {
        renderRoutes()
        await go('/html-notes?note=task-1&panel=vibe')
        await waitFor(() => expect(shownPanels('right')).toEqual(['vibe']))
        const saved = storedLayout()

        await go('/paper-reader')
        expect(screen.getByText('Loading page')).toBeInTheDocument()
        await go('/html-notes')

        expect(screen.queryByText('Loading page')).not.toBeInTheDocument()
        expect(shownPanels('right')).toEqual(['vibe'])
        expect(storedLayout()).toEqual(saved)
        expect(urlParam('note')).toBe('task-1')
        expect(urlParam('panel')).toBe('vibe')
      })

      it('stays collapsed after the reader collapsed the panel', async () => {
        renderRoutes()
        await go('/html-notes?note=task-1&panel=vibe')
        await waitFor(() => expect(shownPanels('right')).toEqual(['vibe']))
        await userEvent.click(screen.getByRole('button', { name: 'Collapse right panel' }))
        expect(storedLayout().slots.right.collapsed).toBe(true)

        await go('/html-notes')

        expect(storedLayout().slots.right.collapsed).toBe(true)
        expect(urlParam('note')).toBe('task-1')
        expect(urlParam('panel')).toBeNull()
      })
    })
  })

  describe('video panel', () => {
    const selectMarkdownNote = () => {
      mockNoteManagement.selectedNote = {
        id: 'task-1-note.md',
        title: 'Video note',
        htmlContent: '',
        createdAt: new Date(),
        taskId: 'task-1',
        fileName: 'note.md',
        noteType: 'markdown',
      }
      mockNoteManagement.selectedNoteId = 'task-1-note.md'
    }

    const videoFile = {
      file_name: 'lecture.mp4',
      content_type: 'video/mp4',
      size: 1024,
      modified_at: 100,
    }

    it('disables the Video icon when the note has no video', async () => {
      mockGetPdfManifest.mockResolvedValue({})
      selectMarkdownNote()
      render(<HtmlNotes />)

      const button = await screen.findByRole('button', { name: 'Video' })
      await waitFor(() => expect(mockGetVideoManifest).toHaveBeenCalledWith('task-1'))
      await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'))
      expect(button).toHaveAttribute('data-tooltip', '')
      expect(button).toHaveAccessibleDescription('No video available')

      const user = userEvent.setup()
      await user.click(button)
      expect(screen.queryByTestId('video-panel')).not.toBeInTheDocument()
    })

    it('opens the native player for the current note video', async () => {
      mockGetPdfManifest.mockResolvedValue({})
      mockGetVideoManifest.mockResolvedValue({ videos: [videoFile] })
      selectMarkdownNote()
      render(<HtmlNotes />)

      const button = await screen.findByRole('button', { name: 'Video' })
      await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'))
      const user = userEvent.setup()
      await user.click(button)

      const player = (await screen.findByTestId('video-player')) as HTMLVideoElement
      expect(player).toHaveAttribute('src', 'https://api.example.com/html_notes/task/task-1/video/lecture.mp4')
      expect(player).toHaveAttribute('controls')
      expect(player.closest('[data-panel]')).toHaveAttribute('data-panel', 'video')
      expect(screen.getByText('lecture.mp4')).toBeInTheDocument()
    })

    it('opens the Video panel and seeks when a video citation is clicked', async () => {
      mockGetPdfManifest.mockResolvedValue({})
      mockGetVideoManifest.mockResolvedValue({
        videos: [videoFile, { ...videoFile, file_name: 'seminar.mp4', modified_at: 50 }],
      })
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
      try {
        selectMarkdownNote()
        render(<HtmlNotes />)

        await waitFor(() => expect(mockGetVideoManifest).toHaveBeenCalledWith('task-1'))
        await waitFor(() => expect(screen.getByRole('button', { name: 'Video' })).not.toHaveAttribute('aria-disabled'))

        act(() => {
          window.dispatchEvent(
            new CustomEvent('video-jump', {
              detail: { fileName: 'seminar.mp4', time: 90, label: '01:30' },
            }),
          )
        })

        const player = (await screen.findByTestId('video-player')) as HTMLVideoElement
        expect(player).toHaveAttribute('src', 'https://api.example.com/html_notes/task/task-1/video/seminar.mp4')
        const panel = player.closest('[data-panel]') as HTMLElement
        expect(panel).toHaveAttribute('data-panel', 'video')
        expect(panel).not.toHaveAttribute('hidden')

        Object.defineProperty(player, 'readyState', { configurable: true, value: 1 })
        fireEvent.loadedMetadata(player)
        expect(player.currentTime).toBe(90)
        expect(play).toHaveBeenCalled()
        fireEvent.timeUpdate(player)
        expect(screen.getByTestId('video-current-time')).toHaveTextContent('01:30')

        await waitFor(() => expect(new URLSearchParams(window.location.search).get('t')).toBe('90'), {
          timeout: 1500,
        })
      } finally {
        play.mockRestore()
      }
    })

    it('restores the video panel and seeks to t from the URL', async () => {
      mockGetPdfManifest.mockResolvedValue({})
      mockGetVideoManifest.mockResolvedValue({ videos: [videoFile] })
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
      try {
        selectMarkdownNote()
        window.history.replaceState({}, '', '/html-notes?note=task-1&t=42')
        render(<HtmlNotes />)

        const player = (await screen.findByTestId('video-player')) as HTMLVideoElement
        expect(player).toHaveAttribute('src', 'https://api.example.com/html_notes/task/task-1/video/lecture.mp4')
        expect(player.closest('[data-panel]')).not.toHaveAttribute('hidden')

        Object.defineProperty(player, 'readyState', { configurable: true, value: 1 })
        fireEvent.loadedMetadata(player)
        expect(player.currentTime).toBe(42)
        expect(play).not.toHaveBeenCalled()
      } finally {
        play.mockRestore()
      }
    })

    it('keeps the Video panel mounted when switching panels and does not replay an old jump', async () => {
      mockGetPdfManifest.mockResolvedValue({})
      mockGetVideoManifest.mockResolvedValue({ videos: [videoFile] })
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
      try {
        selectMarkdownNote()
        render(<HtmlNotes />)
        await waitFor(() => expect(mockGetVideoManifest).toHaveBeenCalledWith('task-1'))
        await waitFor(() => expect(screen.getByRole('button', { name: 'Video' })).not.toHaveAttribute('aria-disabled'))

        act(() => {
          window.dispatchEvent(
            new CustomEvent('video-jump', {
              detail: { fileName: 'lecture.mp4', time: 90, label: '01:30' },
            }),
          )
        })
        const player = (await screen.findByTestId('video-player')) as HTMLVideoElement
        let currentTime = 0
        Object.defineProperty(player, 'readyState', { configurable: true, value: 1 })
        Object.defineProperty(player, 'currentTime', {
          configurable: true,
          get: () => currentTime,
          set: (value: number) => {
            currentTime = value
          },
        })
        fireEvent.loadedMetadata(player)
        expect(currentTime).toBe(90)
        expect(play).toHaveBeenCalledTimes(1)

        currentTime = 600
        fireEvent.timeUpdate(player)
        await waitFor(() => expect(new URLSearchParams(window.location.search).get('t')).toBe('600'), {
          timeout: 1500,
        })

        const user = userEvent.setup()
        await user.click(screen.getByRole('button', { name: 'Notes' }))
        expect(screen.getByTestId('video-player')).toBe(player)
        expect(player.closest('[data-panel]')).toHaveAttribute('hidden')

        await user.click(screen.getByRole('button', { name: 'Video' }))
        await waitFor(() => expect(player.closest('[data-panel]')).not.toHaveAttribute('hidden'))
        expect(screen.getByTestId('video-player')).toBe(player)
        expect(player.currentTime).toBe(600)
        expect(play).toHaveBeenCalledTimes(1)
        expect(new URLSearchParams(window.location.search).get('t')).toBe('600')
      } finally {
        play.mockRestore()
      }
    })

    it('gives way to the slot next panel while the manifest shows no video', async () => {
      mockGetPdfManifest.mockResolvedValue({})
      mockGetVideoManifest.mockResolvedValue({ videos: [] })
      window.localStorage.setItem(
        NOTES_LAYOUT_STORAGE_KEY,
        JSON.stringify({
          version: 1,
          slots: {
            left: { panels: ['notes', 'pdf', 'video'], open: ['video'], collapsed: false, size: 300 },
            right: { panels: ['vibe', 'chat'], open: ['vibe'], collapsed: false, size: 400 },
            top: { panels: ['map'], open: ['map'], collapsed: true, size: 240 },
          },
        }),
      )
      selectMarkdownNote()
      render(<HtmlNotes />)

      expect(await screen.findByTestId('sidebar')).toBeVisible()
      await waitFor(() => expect(mockGetVideoManifest).toHaveBeenCalledWith('task-1'))
      expect(screen.queryByTestId('video-panel')).not.toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Video player' })).not.toBeInTheDocument()
    })

    it('drops Video from a PDF and Video split when the note has no video', async () => {
      mockGetPdfManifest.mockResolvedValue({
        hashA: { original_name: 'slides-a.pdf', hash_name: 'hashA.pdf', pages: 10 },
      })
      mockGetVideoManifest.mockResolvedValue({ videos: [] })
      window.localStorage.setItem(
        NOTES_LAYOUT_STORAGE_KEY,
        JSON.stringify({
          version: 1,
          slots: {
            left: { panels: ['notes', 'pdf', 'video'], open: ['pdf', 'video'], collapsed: false, size: 300 },
            right: { panels: ['vibe', 'chat'], open: ['vibe'], collapsed: false, size: 400 },
            top: { panels: ['map'], open: ['map'], collapsed: true, size: 240 },
          },
        }),
      )
      selectMarkdownNote()
      render(<HtmlNotes />)

      expect(await screen.findByTestId('sidebar-pdf-viewer')).toBeVisible()
      await waitFor(() => expect(mockGetVideoManifest).toHaveBeenCalledWith('task-1'))
      await waitFor(() => {
        const left = document.querySelector('[data-slot="left"]') as HTMLElement
        expect(left.querySelector('[data-split-handle]')).toBeNull()
        expect(left.querySelectorAll('[data-panel]:not([hidden])')).toHaveLength(1)
      })
      expect(screen.queryByTestId('video-panel')).not.toBeInTheDocument()
    })
  })

  describe('saving the open draft before note actions', () => {
    const openNote = { id: 'task-1', title: 'First', taskId: 'task-1', fileName: 'note.md', noteType: 'markdown' as const }
    const otherNote = { id: 'task-2', title: 'Second', taskId: 'task-2', fileName: 'other.md', noteType: 'markdown' as const }
    const draftMessage = 'Could not save the open note. Save it, then try again.'

    const openMarkdownNote = () => {
      mockNoteManagement.notes = [openNote]
      mockNoteManagement.selectedNoteId = openNote.id
      mockNoteManagement.selectedNote = openNote
      mockNoteManagement.noteContentData = {
        task_id: 'task-1',
        format: 'markdown',
        content: '# Draft',
        version: 1,
        updated_at: null,
      }
      return openNote
    }

    beforeEach(() => {
      mockNoteManagement.handleRenameNote.mockReset().mockResolvedValue(undefined)
      mockNoteManagement.handleDuplicateNote.mockReset().mockResolvedValue(undefined)
      mockNoteGeneration.handleCreateNote.mockReset()
      mockNoteGeneration.handleEnrichNote.mockReset().mockResolvedValue(undefined)
      mockMoveToFolder.mockReset().mockResolvedValue(undefined)
      mockMoveToCourse.mockReset().mockResolvedValue(undefined)
      mockFolderState.current = []
    })

    it('saves the open draft before renaming', async () => {
      const note = openMarkdownNote()
      const order: string[] = []
      editorSave.current = vi.fn(async () => {
        order.push('save')
        return true
      })
      mockNoteManagement.handleRenameNote.mockImplementation(async () => {
        order.push('rename')
      })
      render(<HtmlNotes />)

      await act(async () => {
        await sidebarActions.renameNote!(note.id, 'Renamed')
      })

      expect(order).toEqual(['save', 'rename'])
      expect(mockNoteManagement.handleRenameNote).toHaveBeenCalledWith(note.id, 'Renamed')
    })

    it('locks the editor during the rename save, keeps the draft when it fails, and completes on retry', async () => {
      const note = openMarkdownNote()
      const first = Promise.withResolvers<boolean>()
      editorSave.current = vi.fn()
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(async () => true)
      render(<HtmlNotes />)

      let renaming!: Promise<void>
      act(() => {
        renaming = sidebarActions.renameNote!(note.id, 'Renamed')
      })
      expect(screen.getByTestId('note-content-panel').closest('[inert]')).not.toBeNull()
      expect(screen.getByTestId('note-title-row').closest('[inert]')).not.toBeNull()

      await act(async () => {
        first.resolve(false)
        await expect(renaming).rejects.toThrow(draftMessage)
      })
      expect(mockNoteManagement.handleRenameNote).not.toHaveBeenCalled()
      expect(screen.getByTestId('note-content-panel').closest('[inert]')).toBeNull()
      expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-note-content', '# Draft')

      await act(async () => {
        await sidebarActions.renameNote!(note.id, 'Renamed')
      })
      expect(mockNoteManagement.handleRenameNote).toHaveBeenCalledWith(note.id, 'Renamed')
    })

    it('saves the open draft before moving to a course and keeps the note open when saving fails', async () => {
      const note = openMarkdownNote()
      const order: string[] = []
      editorSave.current = vi.fn()
        .mockImplementationOnce(async () => {
          order.push('save-failed')
          return false
        })
        .mockImplementationOnce(async () => {
          order.push('save')
          return true
        })
      mockMoveToCourse.mockImplementation(async () => {
        order.push('move')
      })
      render(<HtmlNotes />)

      await act(async () => {
        await sidebarActions.moveNoteToCourse!(note.id, 'c1')
      })
      expect(mockMoveToCourse).not.toHaveBeenCalled()
      expect(screen.getByTestId('move-error')).toHaveTextContent(draftMessage)
      expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-note-content', '# Draft')
      expect(mockNoteManagement.setSelectedNoteId).not.toHaveBeenCalledWith(null)

      await act(async () => {
        await sidebarActions.moveNoteToCourse!(note.id, 'c1')
      })
      expect(order).toEqual(['save-failed', 'save', 'move'])
      expect(screen.queryByTestId('move-error')).toBeNull()
    })

    it('saves the open draft before moving to a folder and moves into that folder course', async () => {
      const note = openMarkdownNote()
      mockFolderState.current = [
        { id: 'f1', name: 'Week 1', course_id: 'c1', is_collapsed: false, sort_order: 0, created_at: '', updated_at: '' },
      ]
      const order: string[] = []
      editorSave.current = vi.fn()
        .mockImplementationOnce(async () => {
          order.push('save-failed')
          return false
        })
        .mockImplementationOnce(async () => {
          order.push('save')
          return true
        })
      mockMoveToFolder.mockImplementation(async () => {
        order.push('move')
      })
      render(<HtmlNotes />)

      await act(async () => {
        await expect(sidebarActions.moveNoteToFolder!(note.id, 'f1')).rejects.toThrow(draftMessage)
      })
      expect(mockMoveToFolder).not.toHaveBeenCalled()
      expect(screen.getByTestId('note-content-panel')).toHaveAttribute('data-note-content', '# Draft')

      await act(async () => {
        await sidebarActions.moveNoteToFolder!(note.id, 'f1')
      })
      expect(order).toEqual(['save-failed', 'save', 'move'])
      expect(mockMoveToFolder).toHaveBeenCalledWith('task-1', 'f1')
      expect(mockUpdateNoteInCache).toHaveBeenCalledWith('task-1', { folder_id: 'f1', course_id: 'c1' })
      const update = mockNoteManagement.setNotes.mock.calls.at(-1)?.[0] as
        | ((previous: typeof openNote[]) => typeof openNote[])
        | undefined
      expect(update?.([note])).toEqual([expect.objectContaining({ folderId: 'f1', courseId: 'c1' })])
    })

    it('saves the open draft before duplicating and reports the save failure', async () => {
      const note = openMarkdownNote()
      const order: string[] = []
      editorSave.current = vi.fn()
        .mockImplementationOnce(async () => {
          order.push('save-failed')
          return false
        })
        .mockImplementationOnce(async () => {
          order.push('save')
          return true
        })
      mockNoteManagement.handleDuplicateNote.mockImplementation(async () => {
        order.push('duplicate')
      })
      render(<HtmlNotes />)

      await act(async () => {
        await sidebarActions.duplicateNote!(note.id)
      })
      expect(mockNoteManagement.handleDuplicateNote).not.toHaveBeenCalled()
      expect(mockNotifications.notifyError).toHaveBeenCalledWith('Task failed', draftMessage)

      await act(async () => {
        await sidebarActions.duplicateNote!(note.id)
      })
      expect(order).toEqual(['save-failed', 'save', 'duplicate'])
    })

    it('saves the open draft before creating a note and keeps the dialog files when saving fails', async () => {
      openMarkdownNote()
      const order: string[] = []
      editorSave.current = vi.fn()
        .mockImplementationOnce(async () => {
          order.push('save-failed')
          return false
        })
        .mockImplementationOnce(async () => {
          order.push('save')
          return true
        })
      mockNoteGeneration.handleCreateNote.mockImplementation(async () => {
        order.push('create')
      })
      const user = userEvent.setup()
      render(<HtmlNotes />)

      await user.click(screen.getByText('drop lecture'))
      const dialog = screen.getByTestId('new-note-dialog')
      expect(dialog).toHaveAttribute('data-files', '1')

      await user.click(screen.getByRole('button', { name: 'submit new note' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(draftMessage)
      expect(mockNoteGeneration.handleCreateNote).not.toHaveBeenCalled()
      expect(dialog).toHaveAttribute('data-files', '1')

      await user.click(screen.getByRole('button', { name: 'submit new note' }))
      await waitFor(() => expect(mockNoteGeneration.handleCreateNote).toHaveBeenCalled())
      expect(order).toEqual(['save-failed', 'save', 'create'])
      await waitFor(() => expect(dialog).toHaveAttribute('data-files', '0'))
    })

    it('tells the enrich dialog when the note has knowledge points switched off', async () => {
      openMarkdownNote()
      mockScanNoteSuggestions.mockResolvedValue({ state: 'off', job_id: null })
      try {
        render(<HtmlNotes />)
        await userEvent.click(screen.getByTestId('enrich-note'))
        await waitFor(() =>
          expect(screen.getByTestId('enrich-note-dialog')).toHaveAttribute('data-suggest-points', 'false'),
        )
      } finally {
        mockScanNoteSuggestions.mockResolvedValue({ state: 'idle', job_id: null })
      }
    })

    it('saves the open draft before enriching and keeps the dialog open when saving fails', async () => {
      openMarkdownNote()
      const order: string[] = []
      editorSave.current = vi.fn()
        .mockImplementationOnce(async () => {
          order.push('save-failed')
          return false
        })
        .mockImplementationOnce(async () => {
          order.push('save')
          return true
        })
      mockNoteGeneration.handleEnrichNote.mockImplementation(async () => {
        order.push('enrich')
      })
      const user = userEvent.setup()
      render(<HtmlNotes />)

      await user.click(screen.getByTestId('enrich-note'))
      expect(screen.getByTestId('enrich-note-dialog')).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'confirm enrich' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(draftMessage)
      expect(mockNoteGeneration.handleEnrichNote).not.toHaveBeenCalled()
      expect(screen.getByTestId('enrich-note-dialog')).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'confirm enrich' }))
      await waitFor(() => expect(mockNoteGeneration.handleEnrichNote).toHaveBeenCalled())
      expect(order).toEqual(['save-failed', 'save', 'enrich'])
      expect(screen.queryByTestId('enrich-note-dialog')).toBeNull()
    })

    it('does not save when the action targets another note', async () => {
      const note = openMarkdownNote()
      mockNoteManagement.notes = [note, otherNote]
      editorSave.current = vi.fn().mockResolvedValue(true)
      render(<HtmlNotes />)

      await act(async () => {
        await sidebarActions.renameNote!(otherNote.id, 'Renamed')
      })
      await act(async () => {
        await sidebarActions.duplicateNote!(otherNote.id)
      })
      await act(async () => {
        await sidebarActions.moveNoteToFolder!(otherNote.id, null)
      })
      await act(async () => {
        await sidebarActions.moveNoteToCourse!(otherNote.id, 'c1')
      })
      await act(async () => {
        await invokeBatch([otherNote.id], 'move_folder', 'f1')
      })

      expect(editorSave.current).not.toHaveBeenCalled()
      expect(mockNoteManagement.handleRenameNote).toHaveBeenCalledWith(otherNote.id, 'Renamed')
      expect(mockNoteManagement.handleDuplicateNote).toHaveBeenCalledWith(otherNote.id)
      expect(mockMoveToFolder).toHaveBeenCalledWith('task-2', null)
      expect(mockMoveToCourse).toHaveBeenCalledWith('task-2', 'c1')
      expect(mockNoteManagement.handleBatchNotes).toHaveBeenCalledWith([otherNote.id], 'move_folder', 'f1')
    })

    it('saves the open draft before a batch move to a folder', async () => {
      const note = openMarkdownNote()
      const order: string[] = []
      editorSave.current = vi.fn(async () => {
        order.push('save')
        return true
      })
      mockNoteManagement.handleBatchNotes.mockReset().mockImplementation(async () => {
        order.push('batch')
        return []
      })
      render(<HtmlNotes />)

      await act(async () => {
        await invokeBatch([note.id], 'move_folder', 'f1')
      })

      expect(order).toEqual(['save', 'batch'])
      expect(mockNoteManagement.handleBatchNotes).toHaveBeenCalledWith([note.id], 'move_folder', 'f1')
    })
  })
})
