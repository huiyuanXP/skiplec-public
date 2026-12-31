import type { AgentStep, AgentToolStep } from '../../../agents/core/steps.ts'
import type { TurnItem } from '../agentTurns'
import type { HighlightColor } from '../../lib/highlightColors'
import type { NoteGenerationShape } from '../../types'

// Chat types

/** A stored chat message as `/api/conversations` returns it. */
export interface ConversationTokenUsage {
  prompt_tokens: number
  completion_tokens: number
  cost?: number | null
}

export interface ConversationMessageFeedback {
  message_id: string
  rating: 'up' | 'down' | null
  reason?: string | null
}

export interface ConversationMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  timestamp: string
  parent_id?: string | null
  quoted_text?: string | null
  model?: string | null
  provider?: string | null
  steps?: ChatAgentStep[] | null
  status?: 'stopped' | 'failed' | null
  error?: string | null
  error_kind?: 'insufficient_tokens' | null
  rewrite_of?: string | null
  usage?: ConversationTokenUsage | null
  feedback_rating?: 'up' | 'down' | null
  feedback_reason?: string | null
  attachments?: ChatAttachment[] | null
  sources?: UsedSource[] | null
  truncated?: boolean | null
  output_truncated?: boolean | null
}

/** A conversation as listed in the history: no messages, with their count. */
export interface ConversationSummary {
  id: string
  title: string
  /** Creation time (ISO 8601 with offset). */
  date: string
  /** Last update time (ISO 8601 with offset); the history is ordered by it. */
  updated_at: string
  note_id: string | null
  model: string | null
  provider?: string | null
  thinking?: string | null
  message_count: number
  resource_scope?: ChatSourceScope | null
  custom_instruction?: string | null
}

export interface Conversation extends Omit<ConversationSummary, 'message_count'> {
  messages: ConversationMessage[]
  active_turn: TurnItem | null
}

type TurnQuestion = Pick<ConversationMessageInput, 'id' | 'content' | 'parent_id' | 'quoted_text' | 'attachments'>

export type StartTurnRequest = {
  turn_id: string
  model: string
  provider?: string | null
  thinking?: string | null
  rewrite_of?: string | null
  document_scope?: ChatResourceScope | null
  resource_scope?: ChatSourceScope | null
  custom_instruction?: string | null
  create?: {
    note_id?: string | null
    note_id_format?: 'canonical'
    title?: string
    resource_scope?: ChatSourceScope | null
    custom_instruction?: string | null
  } | null
} & (
  | { user_message: TurnQuestion; parent_id?: null; replace_from?: null }
  | { user_message?: null; parent_id: string; replace_from?: string | null }
)

/** A finished message the browser hands to the server. */
export interface ConversationMessageInput {
  id: string
  role: 'user' | 'assistant'
  content: string
  parent_id?: string | null
  quoted_text?: string
  model?: string
  provider?: string
  steps?: ChatAgentStep[]
  status?: 'stopped' | 'failed'
  error?: string
  error_kind?: 'insufficient_tokens'
  rewrite_of?: string
  attachments?: ChatAttachment[]
  sources?: UsedSource[]
  truncated?: boolean
  output_truncated?: boolean
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    cost?: number
  }
  created_at?: string
}

export interface ConversationExport {
  file_name: string
  content: string
}

export interface ExportedNote {
  task_id: string
  file_name: string
  title: string
}

export interface ChatResourceScope {
  kind: 'paper_reader' | 'html_note'
  task_id: string
  file_name: string
  /** Reading position: the page on screen (1-based) within the PDF `current_hash`. */
  current_page?: number
  current_hash?: string
  /** Reading position in the lecture video, in seconds. */
  current_time?: number
}

/** Sources a chat answers from: selected notes and whole courses on the server. */
export interface ChatSourceScope {
  note_ids: string[]
  course_ids: string[]
}

export type ChatRequestScope = ChatResourceScope | ChatSourceScope

export type ChatAttachmentKind = 'image' | 'text' | 'pdf'

/** A file uploaded for one chat turn; the server stores and reads its text or image content. */
export interface ChatAttachment {
  id: string
  name: string
  mime_type: string
  kind: ChatAttachmentKind
  size: number
}

/** A note, course or attachment the server drew context from for an assistant reply. */
export interface UsedSource {
  kind: 'note' | 'course' | 'attachment'
  id: string
  label: string
  task_id?: string | null
  course_id?: string | null
  chunks?: number
  truncated?: boolean
}

export interface ChatCustomInstructionResponse {
  instruction: string
  default_instruction: string
  is_custom: boolean
  max_length: number
}

/** Agent steps streamed with a chat reply; the shared pi Agent core defines them. */
export type ChatAgentToolStep = AgentToolStep
export type ChatAgentStep = AgentStep

export interface StreamingMessage {
  content: string
  done: boolean
  /** Why the model stopped; `length` means the output token limit cut the reply. */
  stop_reason?: 'stop' | 'length' | 'toolUse' | 'error' | 'aborted'
  /** Insert or replace (by id) one step in the reply's trail. A note step clears the streamed draft. */
  step?: ChatAgentStep
  final_content?: string
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    cost: number
  }
}

interface StreamingNoteOutlineChapter {
  id: number
  title: string
  summary: string
  max_chars: number
}

/** One chapter of the outline document exchanged with `/file_parser/notes/{task}/outline-review`. */
export interface OutlineChapterDoc {
  id: number
  title: string
  summary: string
  /** Primary pages of the chapter; every slide belongs to exactly one chapter or to `skipped_keys`. */
  slide_keys: string[]
  context_keys: string[]
  /** Seconds in the recording; `null` for slides-only lectures. */
  time_range: [number, number] | null
  max_chars: number
  refers_to: number[]
}

/** The chapter outline a chaptered note is generated from (backend `Outline`). */
export interface OutlineDoc {
  lecture_title: string
  summary: string
  glossary: { term: string; definition: string; first_chapter: number }[]
  chapters: OutlineChapterDoc[]
  /** Slides left out of the note. */
  skipped_keys: string[]
}

/** Why a chaptered outline was split deterministically instead of by the model. */
export interface OutlineFallback {
  reason: 'invalid_reply' | 'no_usable_chapters'
  split_by: 'pages' | 'duration'
}

/** Response of `GET /file_parser/notes/{task}/outline-review`: the outline a paused generation waits on. */
export interface OutlineReviewResponse {
  task_id: string
  task_folder: string
  outline: OutlineDoc
  fallback?: OutlineFallback | null
}

/**
 * SSE message from `/file_parser/generate-note-stream`.
 * Single mode sends `content` deltas; chaptered mode sends `outline`, then
 * interleaved `chapter_text` full-draft snapshots, `chapter_done`, and `stage`.
 * With outline review the chaptered stream ends after `outline` with `outline_review`
 * (the full outline to edit); `POST .../outline-review` then streams the chapters.
 */
export interface StreamingNoteMessage {
  type:
    | 'start'
    | 'content'
    | 'outline'
    | 'outline_review'
    | 'chapter_text'
    | 'chapter_done'
    | 'stage'
    | 'done'
    | 'error'
  task_id?: string
  /** Full outline to review (`outline_review`). */
  outline?: OutlineDoc
  /** Present when the outline was split deterministically instead of by the model (`outline_review`). */
  fallback?: OutlineFallback | null
  /** Machine-readable stream failure code, e.g. `outline_fallback` for an outline retry. */
  code?: string
  content?: string
  note_path?: string
  final_content?: string
  /** The user edited the note meanwhile: their text stays current and the result is in version history (`done`). */
  kept_current?: boolean
  message?: string
  lecture_title?: string
  chapters?: StreamingNoteOutlineChapter[]
  chapter_id?: number
  /** Full current draft of the chapter (replaces the previous snapshot). */
  text?: string
  chars?: number
  status?: 'done' | 'fallback'
  rewrite_rounds?: number
  stage?: 'merge' | 'repair'
}

/** SSE message of `POST /file_parser/notes/{task}/chapters/regenerate`. */
export interface ChapterRegenerateMessage {
  type: 'start' | 'chapter_text' | 'chapter_done' | 'done' | 'error'
  /** Rewrite task ID sent with `start`. */
  task_id?: string
  chapter_id?: number
  title?: string
  max_chars?: number
  /** Full current draft of the chapter (replaces the previous snapshot). */
  text?: string
  chars?: number
  status?: 'done' | 'fallback'
  rewrite_rounds?: number
  /** Finalized section markdown (`done`): the chapter H2 through the end of the chapter. */
  markdown?: string
  message?: string
}

/** Identifies the chapter to regenerate: its H2 text, and its 1-based position among the note's H2s. */
export interface ChapterRegenerateRequest {
  chapterTitle: string
  chapterIndex: number
  /** Text of every top-level H2 of the open note in order; the server matches chapters against it. */
  headings: string[]
}

export type RegenerateStepKind = 'slides' | 'transcript' | 'screenshots' | 'outline' | 'chapter' | 'repair' | 'note'

/** What a regeneration step reads. `slides` covers lecture slides/PDF/PPT; `media` covers video/audio. */
export type RegenerateSourceTag = 'slides' | 'media'

export type RegenerateStepAction = 'keep' | 'regenerate'

/** One pipeline step of a note, as listed by `GET /file_parser/notes/{task}/regenerate`. */
export interface RegenerateStep {
  id: string
  kind: RegenerateStepKind
  title: string
  description: string
  reads: RegenerateSourceTag[]
  depends_on: string[]
  can_keep: boolean
  can_regenerate: boolean
  /** The saved output was produced from source materials that have since been replaced. */
  stale: boolean
  model: string | null
  /** Source that parsed this step: an Endpoint id or ``agent:<provider_id>``; null when unrecorded. */
  provider: string | null
  model_purpose: string | null
  chapter_id: number | null
}

/** The previous regeneration run that did not finish, replayed when the user continues it. */
export interface UnfinishedRegeneration {
  steps: RegeneratePlanChoice[]
  model: string
  provider: string
  language: string | null
  finished_chapters: number[]
}

/** The note's regeneration steps plus the defaults the page starts from. */
export interface RegenerateCatalog {
  task_folder: string
  mode: 'single' | 'chaptered'
  note_model: string
  language: string
  /** Model and source of the newest task that wrote this note; null without a writer record. */
  writer: GenerationModelSelection | null
  steps: RegenerateStep[]
  unfinished: UnfinishedRegeneration | null
}

/** Generation shape of `generateNoteStream`: one model writes everything, or an outline then chapters. */
export type NoteGenerationMode = 'single' | 'chaptered'

export interface GenerationModelSelection {
  model: string
  provider: string
}

/** One step's decision in the regeneration plan. */
export interface RegeneratePlanChoice {
  id: string
  action: RegenerateStepAction
  model?: string
  provider?: string
}

export interface RegenerateStepwiseRequest {
  steps: RegeneratePlanChoice[]
  model: string
  provider: string
  language?: string
}

/** SSE message of `POST /file_parser/generate-note-stream/notes/{task}/regenerate`. */
export interface RegenerateStepwiseMessage {
  type:
    | 'start'
    | 'step_start'
    | 'step_progress'
    | 'step_done'
    | 'outline'
    | 'chapter_text'
    | 'chapter_done'
    | 'stage'
    | 'content'
    | 'done'
    | 'error'
  task_id?: string
  step_id?: string
  kind?: RegenerateStepKind
  title?: string
  progress?: number
  status?: 'kept' | 'done' | 'skipped' | 'fallback'
  tokens?: number
  detail?: string
  lecture_title?: string
  chapters?: StreamingNoteOutlineChapter[]
  chapter_id?: number
  text?: string
  chars?: number
  rewrite_rounds?: number
  stage?: 'merge' | 'repair'
  content?: string
  final_content?: string
  note_path?: string
  updated?: boolean
  /** The user edited the note meanwhile: their text stays current and the result is in version history (`done`). */
  kept_current?: boolean
  message?: string
  step_title?: string
}

// Model types
export interface Model {
  id: string
  name: string
  description?: string
  /** Endpoint that serves this model; set on the merged multi-endpoint chat list. */
  endpoint_id?: string
}

// Task types
export interface TaskResponse {
  task_id: string
  task_folder?: string
  status: string
  message: string
}

/** Options for `POST /file_parser/notes/{taskFolder}/enrich`; the backend defaults model and language from the note. */
export interface EnrichNoteParams {
  model?: string
  language?: string
  provider?: string
  /** Recording parse task whose transcript feeds the enrichment. */
  recordingTaskId?: string
  /** Enrich again even when the note was already enriched with the same transcript. */
  force?: boolean
}

export interface FailedImage {
  filename: string
  error: string
  page_key: string
}

/** The model, source and external Agent writing shape of a note generation or regeneration task. */
export interface TaskNoteSelection extends GenerationModelSelection, Pick<NoteGenerationShape, 'mode'> {}

export interface ScreenshotFailure {
  reason: 'incomplete' | 'unreadable' | 'failed'
  readable_seconds: number | null
  expected_seconds: number | null
}

export interface NoteAcceptance {
  report_id: string
  previous_version_id: string | null
  issues: {
    kind: string
    code: string
    severity: 'error'
    message: string
    location: string | null
  }[]
}

export interface TaskResult {
  message?: string
  /** The user edited the note while it was generated: their text stays current and the draft is in version history. */
  kept_current?: boolean
  screenshot_failure?: ScreenshotFailure | null
  /** The selection a note stream started with, kept for unfinished-folder recovery. */
  note_selection?: TaskNoteSelection
  /** The Endpoint model that writes the chapters when an external Agent writes the outline. */
  chapter_selection?: GenerationModelSelection
  /** The selection and plan a stepwise regeneration started with. */
  regenerate?: TaskNoteSelection & { language?: string; plan?: unknown }
  file_path?: string
  transcription_path?: string
  image_folder?: string
  note_path?: string
  task_folder?: string
  failed_images?: FailedImage[]
  /** `cheatsheet_generation`: the stored sheet, readable at `GET /cheatsheets/{sheet_id}`. */
  sheet_id?: string
  /** `account_export`: the completed export, whose download link is requested from `/account/exports/{export_id}/download-link`. */
  export_id?: string
  /** Machine-readable failure category; the UI maps it to fixed copy. */
  error_code?: string
  /** `relation_extraction`: what one relation search looked at and found. */
  scope_type?: 'note' | 'course'
  scope_id?: string
  suggested?: number
  dropped?: number
  already_decided?: number
  point_count?: number
  note_count?: number
  sources_truncated?: boolean
  total_tokens?: number
  workflow?: {
    task_folder?: string
    provider?: string
    stepwise_source?: string
    note_model?: string
    slides_task_id?: string
    recording_task_id?: string | null
    note_task_id?: string
    document_id?: string
    pdf_file_name?: string
    username?: string
  }
}

export interface TaskStatus {
  task_id: string
  type: string
  status: string
  progress: number
  created_at: string
  updated_at: string
  model: string
  original_filename: string
  short_id?: string
  display_name?: string
  result?: TaskResult
  error_message?: string
  current_step?: string
}

export interface CombinedTaskResponse {
  slides_task_id: string
  recording_task_id: string
  note_task_id?: string
  task_folder?: string
  status: string
  message: string
}

// Auth types
export interface MeResponse {
  username: string
  role: 'user' | 'admin'
  email: string | null
  display_name: string | null
  deletion_purge_after?: string | null
}

export interface AuthOptions {
  auth_provider: 'clerk' | 'local'
}

// Account types

/** `POST /account/export`: the async export task; follow it with `getTaskStatus(task_id)`. */
export interface AccountExportStartResponse {
  task_id: string
  status: string
  /** True when an export was already in flight and its task was returned. */
  existing: boolean
}

/** `POST /account/exports/{export_id}/download-link`: one-time, time-limited download path. */
export interface AccountExportDownloadLink {
  url: string
  expires_at: string
}

/** `GET /account/deletion`: whether deletion is scheduled after the grace period. */
export interface AccountDeletionStatus {
  scheduled: boolean
  requested_at: string | null
  purge_after: string | null
  days_left: number | null
}

/** `POST /account/deletion`: the account is scheduled for deletion after the grace period. */
export interface AccountDeletionScheduled {
  scheduled: true
  requested_at: string
  purge_after: string
}

/** `POST /account/deletion/cancel`: the pending deletion was removed. */
export interface AccountDeletionCancelled {
  scheduled: false
}

// Note types
export type NoteBatchAction = 'move_folder' | 'move_course' | 'delete'

export interface NoteBatchResult {
  task_id: string
  ok: boolean
  changed?: boolean
  error?: 'not_found' | 'failed'
  retryable?: boolean
}

export interface HtmlNoteItem {
  task_id: string
  file_name: string
  mtime: number
  size: number
  display_name?: string
  heading?: string | null
  note_type?: 'html' | 'markdown'
  folder_id?: string | null
  course_id?: string | null
  sort_order?: number
  pinned?: boolean
  /** Epoch seconds the note was created; absent for legacy notes without a task row. */
  created_at?: number | null
  shared_source_task_id?: string | null
}

export type PaperReaderParseStatus = 'parsing' | 'completed' | 'failed'

export interface PaperReaderDocumentItem extends Omit<HtmlNoteItem, 'created_at'> {
  /** Upload time of this paper's metadata (ISO 8601); `""` when the metadata has none. */
  created_at: string
  note_type?: 'markdown'
  storage_prefix?: string | null
  pdf_file_name?: string | null
  json_file_name?: string | null
  parse_status?: PaperReaderParseStatus
  parse_error?: string | null
  parse_task_id?: string | null
  placement_version?: number
}

export interface PaperReaderUploadResponse extends PaperReaderDocumentItem {
  document_id: string
  markdown_file_name: string
  status?: 'pending' | 'completed'
}

export interface PaperFolder {
  id: string
  name: string
  sort_order: number
  is_collapsed: boolean
  course_id: string | null
  version: number
  created_at: string
  updated_at: string
}

/** Omit `course_id` to keep the paper's course when it leaves a folder; a folder always decides the course. */
export interface PaperMove {
  task_id: string
  base_version: number
  folder_id: string | null
  course_id?: string | null
}

export interface PaperMoveResult {
  task_id: string
  ok: boolean
  error?: 'not_found' | 'conflict' | 'failed' | null
  folder_id: string | null
  course_id: string | null
  placement_version: number
}

export interface PaperUploadTarget {
  folderId: string | null
  courseId: string | null
}

export interface PaperReaderParseRetryResponse {
  task_id: string
  status: string
}

export interface PaperReaderUploadNameMismatchDetail {
  reason: 'file_name_mismatch'
  pdf_base_name: string
  json_base_name: string
  suggestions: string[]
}

export class PaperReaderUploadError extends Error {
  readonly statusCode: number
  readonly detail?: PaperReaderUploadNameMismatchDetail

  constructor(message: string, statusCode: number, detail?: PaperReaderUploadNameMismatchDetail) {
    super(message)
    this.name = 'PaperReaderUploadError'
    this.statusCode = statusCode
    this.detail = detail
  }
}

/** A top-level learning container: a university course, a book, a recorded course. */
export interface Course {
  id: string
  name: string
  sort_order: number
  /** Logical dependencies; independent of `sort_order`. */
  prerequisite_ids: string[]
  created_at: string
  updated_at: string
}

export interface NoteFolder {
  id: string
  name: string
  sort_order: number
  is_collapsed: boolean
  /** null = uncategorized */
  course_id?: string | null
  created_at: string
  updated_at: string
}

export interface NoteShareStatus {
  is_revoked: boolean
  task_id: string
  title: string
  created_at: string
  visit_count: number
  last_visited_at: string | null
  share_id: string
  share_path: string
  is_active: boolean
  expires_at: string | null
}

export interface SharedNote {
  share_id: string
  title: string
  note_type: 'html' | 'markdown'
  content: string
  expires_at: string | null
  owner_display_name: string | null
}

export interface SharedImportResponse {
  success: boolean
  imported_task_id: string
  folder_name: string
}

export interface SharedRebuildResponse {
  success: boolean
  restored_citations: number
  restored_media: number
}

export interface SharedPdfAttachmentResponse {
  success: boolean
  pdf_hash: string
  original_name: string
  hash_name: string
  restored_citations: number
}

export interface RenameNoteResponse {
  success: boolean
  new_title: string
  new_file_name: string
}

export interface DeleteNoteResponse {
  success: boolean
  message: string
  task_id: string
  /** True when the note or paper went to the trash and can be restored (unfinished notes are removed for good). */
  restorable?: boolean
}

export type SourceMaterialKind = 'slides' | 'media'
export type SourceMaterialRole = 'slides' | 'media' | 'subtitle'

export interface SourceMaterial {
  id: string
  name: string
  kind: SourceMaterialKind
  role: SourceMaterialRole
}

export interface NoteSourceMaterials {
  task_id: string
  title: string
  course_id: string | null
  materials: SourceMaterial[]
}

export interface CourseSourceMaterials {
  id: string | null
  name: string | null
  notes: NoteSourceMaterials[]
}

export interface SourceMaterialsLibrary {
  courses: CourseSourceMaterials[]
}

export interface SourceChangeState {
  changed: boolean
  kinds: SourceMaterialKind[]
  changed_at: string | null
}

export interface ReplaceSourceMaterialResponse {
  success: boolean
  material: SourceMaterial | null
  materials: SourceMaterial[]
  source_change: SourceChangeState
}

export interface DeleteSourceMaterialResponse {
  success: boolean
  trash_id: string
  source_change: SourceChangeState
}

export interface NoteHighlightPassage {
  quote: string
  start: number
  prefix?: string
  suffix?: string
}

/** One stored annotation from note_highlights.json, anchored by quote, UTF-16 offset and surrounding context. */
export interface NoteHighlight {
  id: string
  color: HighlightColor
  quote: string
  start: number
  prefix: string
  suffix: string
  group_id?: string | null
  created_at: string
}

export interface NoteHighlightsResponse {
  highlights: NoteHighlight[]
}

export interface NoteHighlightCreateInput extends NoteHighlightPassage {
  color: HighlightColor
  more?: NoteHighlightPassage[]
}

export interface NoteHighlightUpdate {
  color?: HighlightColor
  start?: number
  prefix?: string
  suffix?: string
}

export interface NoteHighlightAnchorUpdate {
  id: string
  start: number
  prefix: string
  suffix: string
}

export interface NoteHighlightAnchorsResponse extends NoteHighlightsResponse {
  skipped_ids: string[]
}

export interface NoteHighlightChangeResponse extends NoteHighlightsResponse {
  undo_group_id: string | null
}

export interface NoteHighlightUpdateResponse extends NoteHighlightChangeResponse {
  highlight: NoteHighlight
}

export interface NoteHighlightCreateResponse extends NoteHighlightUpdateResponse {
  undo_group_id: string
  replaced_ids: string[]
}

export interface NoteHighlightUndoResponse extends NoteHighlightsResponse {
  undone: boolean
}


export type TrashKind =
  | 'endpoint'
  | 'note'
  | 'plugin_document'
  | 'paper'
  | 'folder'
  | 'paper_folder'
  | 'course'
  | 'study_branch'
  | 'conversation'
  | 'knowledge_point'
  | 'knowledge_merge'
  | 'cheatsheet'
  | 'explanation'
  | 'translation'
  | 'material'
  | 'knowledge_relation'

export interface TrashEntry {
  kind: TrashKind
  id: string
  name: string
  deleted_at: string
  expires_at: string
  days_left: number
}

interface ImageAnalysis {
  brief_summary: string
  detailed_markdown: string
}

export type AllPagesJson = Record<string, ImageAnalysis>

export interface MineruLayoutBlock {
  id: string
  pageIndex: number
  type: string
  bbox: [number, number, number, number]
  text: string
  isTranslatableText?: boolean
  translationSkipKind?: 'hard' | 'soft'
  translationSkipReason?: string
  mathSpans?: Array<{ type: 'inline_equation' | 'interline_equation'; text: string }>
  markdown?: string
  imagePath?: string
  html?: string
}

export interface MineruLayoutPage {
  pageIndex: number
  width: number
  height: number
  blocks: MineruLayoutBlock[]
}

export interface VideoFile {
  file_name: string
  content_type: string
  size: number
  modified_at: number | null
}

export interface VideoManifestResponse {
  videos: VideoFile[]
}

export interface MineruLayoutResponse {
  pages: MineruLayoutPage[]
  source_file?: string | null
}

export interface PaperReaderTranslationBlockRequest {
  id: string
  text: string
}

export interface PaperReaderTranslationRequest {
  file_name: string
  model: string
  provider?: string
  target_language?: string
  blocks: PaperReaderTranslationBlockRequest[]
}

export interface PaperReaderPdfExportRequest {
  title: string
  task_id: string
  html: string
}

export interface PaperReaderTranslationResponse {
  task_id: string
  file_name: string
  target_language: string
  translations: Record<string, string>
  failures?: Record<string, string>
}

export interface PaperReaderTranslationRetranslateRequest {
  file_name: string
  model: string
  provider?: string
  target_language?: string
  block: PaperReaderTranslationBlockRequest
}

export interface PaperReaderTranslationDeleted {
  success: boolean
  trash_id: string
}

export interface PaperReaderTranslationOptionsResponse {
  translate_tables: boolean
  translate_mineru_non_translatable_text: boolean
  table_skip_word_threshold: number
  force_translate_table_header_edges: boolean
}

export interface MinerUSettingsResponse {
  api_token_configured: boolean
  editable: boolean
}

export type TranscriptionTimestamps = 'segment' | 'text'

export interface TranscriptionSettings {
  endpoint_id: string
  model: string
  language: string
  chunk_seconds: number | null
  parallel: number | null
  timestamps: TranscriptionTimestamps | null
  updated_at: string
}

export interface TranscriptionIssue {
  code: 'not_configured' | 'endpoint_missing' | 'endpoint_disabled' | 'key_missing'
  message: string
}

export interface TranscriptionSettingsResponse {
  settings: TranscriptionSettings | null
  issue: TranscriptionIssue | null
}

export interface TranscriptionSettingsUpdateRequest {
  base_updated_at: string | null
  endpoint_id: string
  model: string
  language: string
  chunk_seconds: number | null
  parallel: number | null
}

export interface TranscriptionTestRequest {
  endpoint_id: string
  model: string
  language: string
}

export interface TranscriptionTestResponse {
  success: boolean
  message: string
  latency_ms: number | null
  text: string
  timestamps: TranscriptionTimestamps | null
}

export type ProviderName = string

export type ModelPurpose = string

export interface InvalidatedModelDefault {
  profile_id: string
  profile_name: string
  endpoint_id: string
  model: string
  reason: 'provider_unsupported' | 'provider_unavailable' | 'endpoint_missing' | 'endpoint_disabled' | 'model_unavailable'
}

export interface ModelDefaultEntry {
  profile_id: string | null
  profile_name: string | null
  endpoint_id: string
  model: string
  thinking: string
  source: 'saved' | 'fallback'
  invalidated: InvalidatedModelDefault | null
}

export interface ModelDefaultsResponse {
  defaults: Record<string, ModelDefaultEntry>
}

export type ModelDefaultUpdateRequest =
  | { profile_id: string | null }
  | { endpoint_id: string; model: string; thinking?: string }

export interface AgentProviderOption {
  id: string
  label: string
}

export interface AgentProviderModel {
  id: string
  label: string
  endpoint_id: string
  thinking_options: AgentProviderOption[]
  hidden: boolean
  added: boolean
}

export interface AgentProvider {
  provider_id: string
  label: string
  description: string
  extends: string
  enabled: boolean
  available: boolean
  unavailable_code: string
  unavailable_reason: string
  models: AgentProviderModel[]
  modes: AgentProviderOption[]
  thinking_options: AgentProviderOption[]
}

export interface AgentProviderUpdateRequest {
  enabled?: boolean
  hidden_models?: string[]
  additional_models?: string[]
}

export interface Profile {
  profile_id: string
  name: string
  provider_id: string
  endpoint_id: string
  model: string
  mode: string
  thinking: string
  system_prompt: string
}

export interface ProfileInput {
  name: string
  provider_id: string
  endpoint_id: string
  model: string
  mode: string
  thinking: string
  system_prompt: string
}

export type WriteTier = 'read' | 'propose' | 'auto'

export interface AccessTokenInfo {
  id: string
  name: string
  write_tier: WriteTier
  scopes: string[]
  created_at: string
  expires_at: string | null
  last_used_at: string | null
}

export interface AccessTokenList {
  creatable: boolean
  tokens: AccessTokenInfo[]
}

export interface CreateAccessTokenRequest {
  name: string
  write_tier: WriteTier
  expires_in_days?: number
}

export interface IssuedAccessToken extends AccessTokenInfo {
  token: string
}

export interface AgentNoteWrite {
  group_id: string
  task_id: string
  title: string | null
  writer_label: string | null
  created_at: string
  undoable: boolean
}

export interface AgentNoteWrites {
  writes: AgentNoteWrite[]
  checked_at: string
}

export interface CheckpointGroupUndo {
  group_id: string
  undo_group_id: string
  changes: { kind: string; key: string; target_version: number; head_version: number | null }[]
  conflicts: {
    kind: string
    key: string
    previous_head_version: number | null
    target_version: number
    new_version: number
  }[]
}

export type ProposalStatus = 'pending' | 'applying' | 'applied' | 'rejected' | 'failed'

export interface Proposal {
  id: string
  operation: string
  target_title: string | null
  input: Record<string, unknown>
  diff: string | null
  status: ProposalStatus
  writer_type: string
  writer_id: string | null
  writer_label: string | null
  created_at: string
  decided_at: string | null
  result: Record<string, unknown> | null
  error: string | null
  notice?: 'term_exists' | 'term_in_trash' | null
}

export interface ToolbarPreferencesDocument {
  version: number
  top: string[]
  floating: string[]
  hidden: string[]
}

export interface ToolbarPreferencesResponse {
  preferences: ToolbarPreferencesDocument | null
}

export interface SuggestedPromptDocument {
  id: string
  text: string
}

export interface SuggestedPromptsDocument {
  version: number
  from_chapters: boolean
  prompts: SuggestedPromptDocument[]
}

export interface SaveSuggestedPromptsRequest extends SuggestedPromptsDocument {
  base_version: number
}

export interface SuggestedPromptsResponse {
  base_version: number
  preferences: SuggestedPromptsDocument | null
}

// Config types
export interface TaskCall {
  task_id: string
  model: string
  endpoint: string
  estimated: boolean
  tokens: number | null
}

/** Why a model cannot serve a purpose, as `GET /settings/model-catalog` reports it. */
export interface ModelCatalogBlock {
  code: string
  reason: string
}

export interface ModelCatalogModel {
  id: string
  label: string
  thinking_options: AgentProviderOption[]
  /** purposes the model cannot serve; purposes it supports have no entry */
  blocked: Record<string, ModelCatalogBlock>
}

/** One selectable origin: an Endpoint behind `pi`, or an external Agent Provider. */
export interface ModelCatalogSource {
  source: string
  provider_id: string
  endpoint_id: string
  label: string
  kind: 'endpoint' | 'agent'
  /** Wire protocol of an Endpoint; empty for external Agents. */
  driver: EndpointConfig['driver'] | ''
  is_default: boolean
  usable: boolean
  code: string
  reason: string
  models: ModelCatalogModel[]
}

export interface ModelCatalogResponse {
  sources: ModelCatalogSource[]
}

export interface EndpointConfig {
  endpoint_id: string
  display_name: string
  driver: 'openai_chat' | 'openai_responses'
  base_url: string
  models_url: string
  default_model: string
  model_ids: string[]
  /** Administrator cap for platform model output tokens; null for regular users and uncapped endpoints. */
  max_output_tokens?: number | null
  is_active: boolean
  is_system: boolean
  /** A disabled endpoint and its models stay out of the model pickers. Absent means enabled. */
  enabled?: boolean
  api_key_configured: boolean
  /** Last four characters of the stored key; the key itself never reaches the browser. */
  api_key_hint?: string
}

export interface EndpointConfigListResponse {
  active_endpoint_id: string
  endpoints: EndpointConfig[]
}

export interface EndpointConfigUpsertRequest {
  endpoint_id: string
  display_name: string
  driver: EndpointConfig['driver']
  base_url: string
  models_url: string
  api_key?: string
  default_model: string
  model_ids: string[]
  max_output_tokens?: number
  is_active?: boolean
}

export interface EndpointConnectionResponse {
  success: boolean
  message: string
  /** Round trip of the last check, in milliseconds. */
  latency_ms?: number | null
  /** Model that answered the one-token probe, when one was requested. */
  model?: string | null
}

// Retry types
export interface RetryTaskResponse {
  task_id: string
  status: string
  message: string
}

export interface RetryImagesResponse {
  message: string
  failed_images: FailedImage[]
  retried_count: number
}

/** A persistent task folder that has no generated HTML/Markdown note. */
export interface UnfinishedTaskFolder {
  task_folder: string
  title: string
  created_at: string | null
  tasks: TaskStatus[]
  can_generate: boolean
  model: string
  provider: string
  note_model: string
  /** Empty when the note's Endpoint was never recorded. */
  note_provider: string
  /** Writing shape of an external Agent note: `single` or `chaptered`; empty when never recorded. */
  note_mode: string
  /** Endpoint model that writes the chapters of a chaptered external Agent note; empty otherwise. */
  chapter_model: string
  chapter_provider: string
  /** A recording added to the finished note whose enrichment has not started yet. */
  pending_enrichment?: {
    recording_task_id: string
    model: string
    provider: string
  } | null
}
