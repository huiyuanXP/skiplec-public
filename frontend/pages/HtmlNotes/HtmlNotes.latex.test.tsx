import { describe, expect, it, vi } from 'vitest'
import { render as renderWithoutRouter, waitFor } from '@testing-library/react'
import React from 'react'
import { BrowserRouter } from 'react-router-dom'
import { HtmlNotes } from './HtmlNotes'
import { renderSlotTree, type SlotPropsBundle } from '../../test/slotHarness'

void renderWithoutRouter
const render = (ui: React.ReactElement) =>
  renderSlotTree((slotProps: SlotPropsBundle) => (
    <BrowserRouter>{React.cloneElement(ui as React.ReactElement<Record<string, unknown>>, { ...slotProps })}</BrowserRouter>
  ))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('../../hooks/useTrashUndo', () => ({ useTrashUndo: () => vi.fn() }))
vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn() }),
}))

vi.mock('../../hooks/useIsMobile', () => ({
  useIsMobile: () => false,
}))

vi.mock('../../hooks/useOnboarding', () => ({
  useOnboarding: vi.fn(),
}))

vi.mock('../../contexts/ModelCatalogContext', () => {
  const catalog = { sources: [], status: 'ready', error: null, refresh: async () => undefined }
  return {
    useModelCatalog: () => catalog,
    useOptionalModelCatalog: () => catalog,
  }
})

vi.mock('../../contexts/EndpointConfigContext', () => ({
  useOptionalEndpointConfig: () => undefined,
  useEndpointConfig: () => ({ endpointId: 'openai' }),
}))

vi.mock('../../contexts/CacheContext', () => ({
  useCache: () => ({
    clearMarkdownCache: vi.fn().mockResolvedValue(undefined),
  }),
}))

vi.mock('../../services/api', () => ({
  API_BASE_URL: 'https://api.example.com',
  ApiError: class ApiError extends Error {
    statusCode = 0
  },
  apiService: {
    getPdfManifest: vi.fn().mockResolvedValue({}),
    getVideoManifest: vi.fn().mockResolvedValue({ videos: [] }),
    getMineruLayout: vi.fn().mockResolvedValue({ pages: [], source_file: null }),
    getSourceChange: vi.fn().mockResolvedValue({ changed: false, kinds: [], changed_at: null }),
  },
}))

vi.mock('./useNoteDownload', () => ({
  BATCH_EXPORT_NOTE_LIMIT: 100,
  useNoteDownload: () => ({
    isDownloading: false,
    handleDownloadNote: vi.fn(),
  }),
}))

vi.mock('./useNoteGeneration', () => ({
  useNoteGeneration: () => ({
    generatingNotes: [],
    setGeneratingNotes: vi.fn(),
    selectedGeneratingNoteId: null,
    setSelectedGeneratingNoteId: vi.fn(),
    selectedGeneratingNote: undefined,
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
    handleRetryStage: vi.fn(),
    handleSelectGeneratingNote: vi.fn(),
    recoverActiveTasks: vi.fn(),
  }),
}))

vi.mock('./useFolders', () => ({
  useFolders: () => ({
    folders: [],
    fetchFolders: vi.fn(),
    createFolder: vi.fn(),
    renameFolder: vi.fn(),
    deleteFolder: vi.fn(),
    toggleFolderCollapse: vi.fn(),
    moveNoteToFolder: vi.fn(),
    reorderNotes: vi.fn(),
  }),
}))

vi.mock('./useNoteManagement', () => ({
  useNoteManagement: () => ({
    notes: [
      {
        id: 'task-1-note.md',
        title: 'Math Note',
        htmlContent: '',
        createdAt: new Date(),
        hasRecording: true,
        hasSlides: true,
        hasSubtitle: false,
        taskId: 'task-1',
        fileName: 'note.md',
        noteType: 'markdown',
      },
    ],
    setNotes: vi.fn(),
    selectedNoteId: 'task-1-note.md',
    setSelectedNoteId: vi.fn(),
    loadingNotes: false,
    notesLoaded: true,
    isDialogOpen: false,
    setIsDialogOpen: vi.fn(),
    selectedNote: {
      id: 'task-1-note.md',
      title: 'Math Note',
      htmlContent: '',
      createdAt: new Date(),
      hasRecording: true,
      hasSlides: true,
      hasSubtitle: false,
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown',
    },
    noteContentData: {
      taskId: 'task-1',
      content: '命题：$$a^2+b^2=c^2$$',
      version: 1,
      updatedAt: new Date().toISOString(),
    },
    setNoteContentData: vi.fn(),
    loadingNoteContent: false,
    noteContentError: null,
    isNoteEditEnabled: true,
    deleteDialogOpen: false,
    setDeleteDialogOpen: vi.fn(),
    noteToDelete: null,
    setNoteToDelete: vi.fn(),
    isDeleting: false,
    quotedContext: null,
    quotedContextVersion: 0,
    autoConfirmQuotedContext: false,
    imageDescriptions: { slides: null, frames: null },
    fetchNotes: vi.fn(),
    retryLoadNoteContent: vi.fn(),
    handleSelectNote: vi.fn(),
    handleDeleteNoteRequest: vi.fn(),
    handleDeleteNoteConfirm: vi.fn(),
    handleDeleteNoteCancel: vi.fn(),
    handleDeleteGeneratingNote: vi.fn(),
    handleDeleteGeneratingNoteConfirm: vi.fn(),
    handleClearQuotedContext: vi.fn(),
    handleConfirmQuotedContext: vi.fn(),
    handleEditorTextSelect: vi.fn(),
    handleAttachQuotedContext: vi.fn(),
    chatSelection: { model: 'gpt-4o', provider: 'openai', thinking: '', select: vi.fn() },
  }),
}))

vi.mock('../../components/Sidebar', () => ({
  Sidebar: () => <div data-testid="sidebar" />,
}))

vi.mock('../../components/ChatInterface', () => ({
  ChatInterface: () => <div data-testid="chat-interface" />,
}))

vi.mock('../../components/VibeStudy/VibeStudyPanel', () => ({
  VibeStudyPanel: () => <div data-testid="vibe-study-panel" />,
}))

vi.mock('../../components/NewNoteDialog', () => ({
  NewNoteDialog: () => null,
}))

vi.mock('../../components/DeleteConfirmDialog', () => ({
  DeleteConfirmDialog: () => null,
}))

vi.mock('../../components/MobileDrawer', () => ({
  MobileDrawer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock('./GeneratingNotePanel', () => ({
  GeneratingNotePanel: () => <div data-testid="generating-note-panel" />,
}))

vi.mock('../../components/TiptapEditor', () => ({
  TiptapEditor: React.forwardRef(({ content }: { content?: string }) => (
    <div data-testid="mock-tiptap" dangerouslySetInnerHTML={{ __html: content || '' }} />
  )),
}))

describe('HtmlNotes latex rendering', () => {
  it('passes editable math nodes to the note editor', async () => {
    const { container } = render(<HtmlNotes />)
    await waitFor(() => {
      expect(container.querySelector('[data-type="inlineMath"][data-latex="a^2+b^2=c^2"]')).toBeInTheDocument()
    })
  })
})
