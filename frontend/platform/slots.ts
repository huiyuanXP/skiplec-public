import type { ComponentProps, ReactNode } from 'react'
import type { Editor } from '@tiptap/core'
import type { TFunction } from 'i18next'
import type { PropsRuntime, SlotMap, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { Sidebar } from '../components/Sidebar'
import type { MapJump } from '../components/KnowledgeMap/NoteMapPanel'
import type { VideoJumpRequest } from '../components/VideoPanel/VideoPanel'
import type { ChatInterface, ChatOpening, SavedChatNote } from '../components/ChatInterface'
import type { SidebarPdfViewer } from '../components/SidebarPdfViewer/SidebarPdfViewer'
import type { QuotedContext } from '../components/QuotedContextPopup'
import type { LayoutAction, WorkbenchLayout } from '../components/Workbench/workbenchLayout'
import type { ChatResourceScope, Course, MineruLayoutPage, VideoFile } from '../services/api/types'
import type { MineruBlockEventSource } from '../lib/mineruBlockEvents'
import type { NoteWriteback } from '../types/noteWriteback'
import type { PurposeModelSelection } from '../hooks/usePurposeModelSelection'
import type { HtmlNoteView } from '../pages/HtmlNotes/types'
import type { PaperReaderAnnotationsOverview } from '../pages/PaperReader/PaperReaderAnnotationsOverview'
import type { PaperReaderLensPanel } from '../pages/PaperReader/PaperReaderLensPanel'
import type { PaperReaderLibrary } from '../pages/PaperReader/PaperReaderLibrary'
import type { NoteContent } from '../services/noteContentService'
import type { StudyPassage } from '../pages/HtmlNotes/renderedText'
import type { PanelCatalogSnapshot } from './workbenchPanels'
import type { PurposeSnapshot } from './purposes'
import type { CommandCatalogSnapshot } from './commands'
import type { RouteCatalogSnapshot } from './routeCatalog'
import type { SettingsCatalogSnapshot, SettingsItemMeta } from './settingsCatalog'

type SidebarProps = ComponentProps<typeof Sidebar>
export type SlotRender = (key: string, owner: object, opts?: { only?: string; fallback?: ReactNode }) => ReactNode
type RenderSlotFn = SlotRender

export interface WorkbenchNotesOwner {
  props: Omit<SidebarProps, 'width' | 'isCollapsed' | 'onToggle' | 'onResizeStart' | 'isMobile' | 'embedded'>
  highlightFolderId: string | null
  clearFilterToken: number
  onToggle: () => void
}

export interface WorkbenchPdfOwner {
  url: string
  manifestFailed?: boolean
  jumpRequest: { page: number; requestId: number } | null
  onPageChange: (page: number) => void
  /** The viewer found its file missing and the user asked to retry from `page`. */
  onMissingRetry: (page: number) => void
  mineruPages: MineruLayoutPage[]
  onBlockHover: (blockId: string | null, source: MineruBlockEventSource) => void
  onBlockClick: (blockId: string, source: MineruBlockEventSource) => void
}

export interface WorkbenchVideoOwner {
  video: VideoFile | null
  url: string
  jumpRequest: VideoJumpRequest | null
  onJumpConsumed: (requestId: number) => void
  onTimeChange: (seconds: number) => void
}

export interface WorkbenchMapOwner {
  noteTaskId: string | null
  activeNodeId?: string
  onJump: (jump: MapJump) => void
  onSelectNode: (nodeId: string | undefined) => void
  revision: unknown
}

export interface WorkbenchChatOwner {
  selection: PurposeModelSelection
  noteId: string | null
  documentMarkdown?: string
  openSession: { sessionId: string; nonce: number } | null
  resourceScope: ChatResourceScope | undefined
  noteWriteback: NoteWriteback
  quotedContext: QuotedContext | null
  quotedContextVersion: number
  autoConfirmQuotedContext: boolean
  onClearQuotedContext: () => void
  onConfirmQuotedContext: () => void
  onNoteSaved: () => void
  onOpenNote: (note: SavedChatNote) => void | Promise<void>
  /** Set while the note list has not named the document yet; null once the open note is known. */
  opening: ChatOpening | null
}

export interface WorkbenchPanelOwner {
  t: TFunction
  isMobile: boolean
  inDrawer: boolean
  layout: WorkbenchLayout
  applyLayoutAction: (action: LayoutAction) => void
  getLayout: () => WorkbenchLayout
  closeMobilePanel: () => void
  openPanel: (panelId: string) => void
  isPanelVisible: (panelId: string) => boolean
  mobilePanel: string | null
  urlPanel?: string
  urlNode?: string
  setUrlNode: (node: string | undefined, panelId?: string) => void
  trashRestored: number
  /** Increments when the reader clicks Retry in the note body. */
  readRetries: number
  requestNoteSearch: (query: string, start?: number) => void
  note: {
    selectedNoteId: string | null
    selectedNote: HtmlNoteView | null
    taskId: string | null
    title: string
    contentVersion?: number
    content: NoteContent | null
    resourceScope: ChatResourceScope | undefined
  }
  notes: WorkbenchNotesOwner
  pdf: WorkbenchPdfOwner
  video: WorkbenchVideoOwner
  map: WorkbenchMapOwner
  chat: WorkbenchChatOwner
}

export interface PaperPanelOwner {
  library: ComponentProps<typeof PaperReaderLibrary>
  /** `url` is empty until the paper has a PDF. */
  pdf: { url: string } & Pick<
    ComponentProps<typeof SidebarPdfViewer>,
    'jumpRequest' | 'onPageChange' | 'mineruPages' | 'onBlockHover' | 'onBlockClick'
  >
  lens: Omit<ComponentProps<typeof PaperReaderLensPanel>, 'view'>
  notes: {
    scope: 'paper' | 'all'
    onScopeChange: (scope: 'paper' | 'all') => void
    exportDisabled: boolean
    onExport: () => void
    overview: ComponentProps<typeof PaperReaderAnnotationsOverview>
  }
  chat: ComponentProps<typeof ChatInterface>
}

export interface SelectionActionOwner {
  t: TFunction
  surface: 'editor' | 'body'
  selectedText: string
  passage?: StudyPassage
  editor?: Editor
  onDismiss?: () => void
  openPanel: (panelId: string) => void
  isPanelVisible: (panelId: string) => boolean
  setUrlNode: (node: string | undefined, panelId?: string) => void
  mobilePanel: string | null
  taskId: string | null
  addKnowledgePoint?: (term: string) => void
}

export interface DecorationOwner {
  t: TFunction
  surface: 'edit' | 'read' | 'html'
  taskId: string
  scrollerRef: { current: HTMLElement | null }
  rootRef: { current: HTMLElement | null }
  iframeRef: { current: HTMLIFrameElement | null }
  editable: boolean
  renderSlot: RenderSlotFn
  openPanel: (panelId: string) => void
  isPanelVisible: (panelId: string) => boolean
  setUrlNode: (node: string | undefined, panelId?: string) => void
  mobilePanel: string | null
  addTerm: string | null
  onAddClose: () => void
  /** Save unsaved edits of the open note; resolves false when the save failed. */
  saveNote: () => Promise<boolean>
  /** The saved version of the open note's content; it changes on every save. */
  noteVersion?: number
}

export interface TermActionOwner {
  t: TFunction
  pointId: string
  term: string
  close: () => void
  explain: {
    status: 'absent' | 'ready' | 'running' | 'unavailable' | 'failed'
    open: boolean
    activate: () => void
  }
  openPanel: (panelId: string) => void
  isPanelVisible: (panelId: string) => boolean
  setUrlNode: (node: string | undefined, panelId?: string) => void
  mobilePanel: string | null
  taskId: string | null
}

export interface ToolbarActionOwner {
  t: TFunction
  selectedNote: HtmlNoteView
  compact: boolean
  isDownloading: boolean
  closeMenu: () => void
  onShareNote: () => void
  onOpenHistory?: () => void
  canReconnectSharedMedia: boolean
  onReconnectSharedMedia?: () => void
  onRegenerateNote: () => void
  onEnrichNote?: () => void
  openDownload: () => void
}

export interface CourseActionOwner {
  t: TFunction
  course: Course
}

export interface SettingsSectionOwner {
  activeId: string
  items: readonly SettingsItemMeta[]
  renderSlot?: SlotRender
}

export interface SettingsItemOwner {
  groupId: string
  activeId: string
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'workbench.panel': { kind: 'list'; scope: 'root'; owner: WorkbenchPanelOwner }
    'paper.panel': { kind: 'list'; scope: 'root'; owner: PaperPanelOwner }
    'note.selectionAction': { kind: 'list'; scope: 'root'; owner: SelectionActionOwner }
    'note.decoration': { kind: 'list'; scope: 'root'; owner: DecorationOwner }
    'term.action': { kind: 'list'; scope: 'root'; owner: TermActionOwner }
    'note.toolbarAction': { kind: 'list'; scope: 'root'; owner: ToolbarActionOwner }
    'course.action': { kind: 'list'; scope: 'root'; owner: CourseActionOwner }
    'settings.section': { kind: 'list'; scope: 'root'; owner: SettingsSectionOwner }
    'settings.item': { kind: 'list'; scope: 'root'; owner: SettingsItemOwner }
  }

  interface GlobalStandardProps {
    useWorkbenchPanels: SnapshotSelectorHook<PanelCatalogSnapshot>
    usePaperPanels: SnapshotSelectorHook<PanelCatalogSnapshot<'paper.panel'>>
    usePurposes: SnapshotSelectorHook<PurposeSnapshot>
    useCommands: SnapshotSelectorHook<CommandCatalogSnapshot>
    useRoutes: SnapshotSelectorHook<RouteCatalogSnapshot>
    useSettingsSections: SnapshotSelectorHook<SettingsCatalogSnapshot>
  }
}

export type SlotProps<K extends keyof SlotMap & string> = PropsRuntime<K>

export const SLOT_DECLARATIONS = {
  'workbench.panel': { kind: 'list', scope: 'root' },
  'paper.panel': { kind: 'list', scope: 'root' },
  'note.selectionAction': { kind: 'list', scope: 'root' },
  'note.decoration': { kind: 'list', scope: 'root' },
  'term.action': { kind: 'list', scope: 'root' },
  'note.toolbarAction': { kind: 'list', scope: 'root' },
  'course.action': { kind: 'list', scope: 'root' },
  'settings.section': { kind: 'list', scope: 'root' },
  'settings.item': { kind: 'list', scope: 'root' },
} as const
