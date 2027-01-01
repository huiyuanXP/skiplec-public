import type {
  ApiError,
  ChatAgentStep,
  ChatAttachment,
  ChatSourceScope,
  FailedImage,
  GenerationModelSelection,
  NoteGenerationMode,
  OutlineDoc,
  OutlineFallback,
  ScreenshotFailure,
  UsedSource,
} from '../services/api'

export interface ChatTokenUsage {
  promptTokens: number
  completionTokens: number
  cost?: number
}

export type ChatFeedbackRating = 'up' | 'down'

/** A like or dislike on an assistant reply, with an optional one-line reason. */
export interface ChatMessageFeedback {
  rating: ChatFeedbackRating
  reason?: string
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  timestamp: Date
  /** The message this one answers; siblings sharing a parent are branches of the same turn. */
  parentId?: string | null
  /** Token usage reported for this assistant reply. */
  usage?: ChatTokenUsage
  /** The reader's like or dislike of this assistant reply. */
  feedback?: ChatMessageFeedback
  quotedText?: string
  /** Steps the agent took before this reply, shown above the answer. */
  steps?: ReadonlyArray<ChatAgentStep>
  /** Note markdown of the paragraph this reply is a suggested rewrite of; enables "Apply as edit". */
  rewriteOf?: string
  /** `stopped`: the reader stopped the reply and kept its text; `failed`: the turn ended in an error. */
  status?: 'stopped' | 'failed'
  /** Why a failed turn ended; `insufficient_tokens` offers the token purchase page instead of a message. */
  errorKind?: 'insufficient_tokens'
  /** Error text of a failed turn. */
  error?: string
  /** Model and provider that produced an assistant reply. */
  model?: string
  provider?: string
  /** Files the reader attached to this user message. */
  attachments?: ChatAttachment[]
  /** Notes, courses and attachments the server drew context from for this assistant reply. */
  sources?: UsedSource[]
  /** Some source context was trimmed to fit the turn's context budget. */
  truncated?: boolean
  /** The output limit cut this assistant reply short. */
  outputTruncated?: boolean
}

/** A conversation as listed in the history, without its messages. */
export interface ChatSessionSummary {
  readonly id: string
  readonly noteId: string
  readonly title: string
  /** Chat model selected in this conversation, restored when it is reopened. */
  readonly model?: string | null
  /** Source of the selected model; empty when the source is unknown. */
  readonly provider?: string | null
  /** Thinking effort of the selected model; empty for the model default. */
  readonly thinking?: string | null
  readonly messageCount: number
  readonly createdAt: number
  readonly updatedAt: number
  /** Notes and courses selected as this conversation's chat sources. */
  readonly resourceScope?: ChatSourceScope | null
  /** Per-conversation custom instruction; `null`/absent falls back to the user's instruction. */
  readonly customInstruction?: string | null
}

export interface ChatSession extends Omit<ChatSessionSummary, 'messageCount'> {
  readonly messages: ReadonlyArray<ChatMessage>
}

// Note types
export interface Note {
  id: string
  title: string
  heading?: string | null
  htmlContent: string
  hasRecording?: boolean
  hasSlides?: boolean
  hasSubtitle?: boolean
  /** When the note was created (the task row's creation time; the last modification for legacy notes). */
  createdAt: Date
  /** When the note file was last modified. */
  modifiedAt?: Date
  /** Pinned notes lead the sidebar list of their course. */
  pinned?: boolean
  folderId?: string | null
  /** null/undefined = uncategorized */
  courseId?: string | null
  taskId?: string
}

export type NoteFileType = 'recording' | 'slides' | 'subtitle'
export type NoteFileSource = 'screenshot' | 'transcript'

export interface NoteFile {
  type: NoteFileType
  file: File
  name: string
  selectedSources?: NoteFileSource[]
}

/** Agent-only generation shape: one writer for the whole note or an outline plus API chapters. */
export interface NoteGenerationShape {
  mode?: NoteGenerationMode
  chapterModel?: string
  chapterProvider?: string
}

export interface NoteStreamSelection extends GenerationModelSelection, NoteGenerationShape {}

/** A reviewed outline submitted to the paused generation, optionally with a new model choice. */
export interface OutlineReviewResume {
  taskId: string
  outline: OutlineDoc
  originalOutline?: OutlineDoc
  draft?: OutlineDoc
  fallback?: OutlineFallback | null
  revision?: number
  selection?: GenerationModelSelection
}

export interface NoteCreationOptions extends NoteGenerationShape {
  files: NoteFile[]
  language: string
  /** What the note is about; sent with the parsing uploads and stored with the note. */
  topic?: string
  /** False keeps this note from being annotated with knowledge points; on when absent. */
  explainPoints?: boolean
  slidesModel?: string
  recordingModel?: string
  noteModel?: string
  slidesProvider?: string
  recordingProvider?: string
  noteProvider?: string
}

// Stage status for multi-step note generation
export type StageStatus = 'pending' | 'uploading' | 'processing' | 'completed' | 'error'

/** Upload status for a single file of a source upload */
export type FileUploadStatus = 'pending' | 'uploading' | 'completed' | 'error' | 'skipped'

/** Per-file upload state; every source stage keeps one for its files */
export interface FileUploadState {
  fileName: string
  status: FileUploadStatus
  progress: number
  errorMessage?: string
  /** S3 key once upload succeeds — used for cleanup on skip */
  s3Key?: string
}

export interface GeneratingStage {
  /** Parsing and note generation can use the same model ID at different endpoints. */
  selection?: GenerationModelSelection
  name: 'slides' | 'recording' | 'note'
  label: string
  status: StageStatus
  progress: number
  taskId?: string
  errorMessage?: string
  screenshotFailure?: ScreenshotFailure
  /** Character count for note generation streaming progress */
  charCount?: number
  /** Current processing step from backend (e.g. 'extracting_frames', 'transcribing_and_analyzing') */
  currentStep?: string
  /** Per-file upload states of this source stage */
  fileUploads?: FileUploadState[]
}

type ChapterStreamStatus = 'generating' | 'done' | 'fallback'

/** One outline chapter of a chaptered note stream, with its latest draft snapshot. */
export interface ChapterStreamChapter {
  id: number
  title: string
  summary: string
  maxChars: number
  text: string
  chars: number
  status: ChapterStreamStatus
  rewriteRounds: number
}

/** Live state of a chaptered note stream: outline, per-chapter drafts, post-chapter stage. */
export interface ChapterStreamState {
  lectureTitle: string
  chapters: ChapterStreamChapter[]
  stage: 'merge' | 'repair' | null
}

// Generating note state (for streaming note generation)
export interface GeneratingNote {
  id: string
  taskId: string
  taskFolder: string
  title: string
  content: string
  status: 'pending' | 'generating' | 'completed' | 'error' | 'partial_failure' | 'awaiting_review'
  /** Restored tasks stay prominent once they run or are retried in this session. */
  recovery?: 'history' | 'session'
  canGenerateNote?: boolean
  /** Enriches an existing note with its recording; its stages are watched, never regenerated. */
  enrichment?: boolean
  /** Stepwise regeneration of an existing note; a failure continues on the regenerate page. */
  regenerate?: boolean
  errorMessage?: string
  createdAt: Date
  stages?: GeneratingStage[]
  /** Present while a chaptered note stream runs (outline received). */
  chapterStream?: ChapterStreamState
  /** The outline a paused generation waits on (`status` is `awaiting_review`); `error` is the server's refusal of the last submit. */
  outlineReview?: {
    taskId: string
    outline: OutlineDoc
    /** Unsubmitted editor edits, kept while the card is mounted out of view. */
    draft?: OutlineDoc
    fallback?: OutlineFallback | null
    /** Bumped after a successful model retry so the editor remounts with the new outline. */
    revision?: number
    /** A model retry is running: editing and submission wait for its result. */
    retrying?: boolean
    modelRejection?: ApiError['modelRejection']
    selection?: GenerationModelSelection
    retryError?: string
    /** `outline_fallback` when the model still produced no usable outline. */
    retryErrorCode?: string
    error?: string
  }
  /** Images that failed during parsing — present when status is 'partial_failure' */
  failedImages?: FailedImage[]
  /** Task ID of the parsing stage that produced failed images (for retry endpoint) */
  failedImagesTaskId?: string
  pendingImageRetries?: { failedImagesTaskId: string; failedImages: FailedImage[] }[]
  retryParams?: {
    files: { type: NoteFileType; name: string; selectedSources?: NoteFileSource[] }[]
    language: string
    model: string
    provider: string
    /** Note generation model — separate from parsing model used for slides/recording */
    noteModel?: string
  } & NoteGenerationShape
}
