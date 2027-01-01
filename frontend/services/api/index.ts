import { ApiClient } from './client'
import { registerAuthApi } from './authApi'
import { registerAccessTokensApi } from './accessTokensApi'
import { registerChatApi } from './chatApi'
import { registerCheatSheetApi } from './cheatSheetApi'
import { registerDocumentParsingApi } from './documentParsingApi'
import { registerTaskApi } from './taskApi'
import { registerNoteGenerationApi } from './noteGenerationApi'
import { registerConfigApi } from './configApi'
import { registerModelDefaultsApi } from './modelDefaultsApi'
import { registerAgentProfilesApi } from './agentProfilesApi'
import { registerToolbarPreferencesApi } from './toolbarPreferencesApi'
import { registerSuggestedPromptsApi } from './suggestedPromptsApi'
import { registerHtmlNotesApi } from './htmlNotesApi'
import { registerKnowledgeApi } from './knowledgeApi'
import { registerKnowledgeMapApi } from './knowledgeMapApi'
import { registerPaperReaderApi } from './paperReaderApi'
import { registerPluginsApi } from './pluginsApi'
import { registerProgressApi } from './progressApi'
export type { QuizAnswerResult, QuizExample, QuizQuestion, QuizResult, QuizSet } from './quizApi'
import { registerQuizApi } from './quizApi'
import { registerVibeStudyApi } from './vibeStudyApi'
import { registerAdminApi } from './adminApi'
import { registerAccountApi } from './accountApi'
import { registerProposalsApi } from './proposalsApi'
import { registerSourceMaterialsApi } from './sourceMaterialsApi'
import { registerTranscriptionApi } from './transcriptionApi'

// Re-export everything from sub-modules for backward compatibility
export { API_BASE_URL, ApiError, authFetch, getAuthHeaders, getAuthToken, readSse, setAuthToken } from './client'
export { hasPaperReaderDocumentListCache } from './paperReaderApi'
export { isDocumentScope, isSourceScope, normalizeSourceScope } from './chatScope'
export { MAX_CHAT_ATTACHMENTS, MAX_SCOPE_COURSES, MAX_SCOPE_NOTES } from './chatLimits'
export * from './types'
export { undoConflictReason } from './knowledgeApi'
export type {
  ChangeUndoResult,
  ImportCardError,
  ImportCardRow,
  ImportPlan,
  ImportResult,
  KnowledgeReview,
  LoggedAnswer,
  PointChangeSummary,
  PointRelation,
  PointRelations,
  RelationBlockedReason,
  RelationDecisions,
  RelationEnd,
  RelationKind,
  RelationRef,
  RelationSource,
  ReviewCard,
  ReviewDay,
  ReviewDue,
  ReviewGrade,
  ReviewOutcome,
  ReviewStats,
  UndoConflictReason,
} from './knowledgeApi'
export type {
  RelationScope,
  RelationSearchStart,
  RelationSuggestion,
  RelationSuggestions,
} from './knowledgeMapApi'
export type {
  ChapterProgress,
  ChapterQuizSummary,
  CourseCard,
  CourseCardLesson,
  CourseProgress,
  LessonProgress,
  NoteProgress,
  PaperProgress,
  PointProgress,
  ProgressStatus,
  ProgressSummary,
  QueuedPoint,
  ReadingReport,
  ReadingSaved,
  ReviewStatus,
} from './progressApi'

// Derive the shape of each domain API
type AuthApi = ReturnType<typeof registerAuthApi>
type AccessTokensApi = ReturnType<typeof registerAccessTokensApi>
type ChatApi = ReturnType<typeof registerChatApi>
type DocumentParsingApi = ReturnType<typeof registerDocumentParsingApi>
type TaskApi = ReturnType<typeof registerTaskApi>
type NoteGenerationApi = ReturnType<typeof registerNoteGenerationApi>
type ConfigApi = ReturnType<typeof registerConfigApi>
type ModelDefaultsApi = ReturnType<typeof registerModelDefaultsApi>
type AgentProfilesApi = ReturnType<typeof registerAgentProfilesApi>
type ToolbarPreferencesApi = ReturnType<typeof registerToolbarPreferencesApi>
type SuggestedPromptsApi = ReturnType<typeof registerSuggestedPromptsApi>
type HtmlNotesApi = ReturnType<typeof registerHtmlNotesApi>
type KnowledgeApi = ReturnType<typeof registerKnowledgeApi>
type KnowledgeMapApi = ReturnType<typeof registerKnowledgeMapApi>
type CheatSheetApi = ReturnType<typeof registerCheatSheetApi>
type ProgressApi = ReturnType<typeof registerProgressApi>
type QuizApi = ReturnType<typeof registerQuizApi>
type PaperReaderApi = ReturnType<typeof registerPaperReaderApi>
type PluginsApi = ReturnType<typeof registerPluginsApi>
type VibeStudyApi = ReturnType<typeof registerVibeStudyApi>
type AdminApi = ReturnType<typeof registerAdminApi>
type AccountApi = ReturnType<typeof registerAccountApi>
type ProposalsApi = ReturnType<typeof registerProposalsApi>
type SourceMaterialsApi = ReturnType<typeof registerSourceMaterialsApi>
type TranscriptionApi = ReturnType<typeof registerTranscriptionApi>

/**
 * Full ApiService that composes the base HTTP client with all domain-specific APIs.
 * Maintains the exact same public interface as the original monolithic ApiService.
 */
export type ApiService = ApiClient &
  AuthApi &
  AccessTokensApi &
  ChatApi &
  DocumentParsingApi &
  TaskApi &
  NoteGenerationApi &
  ConfigApi &
  ModelDefaultsApi &
  AgentProfilesApi &
  ToolbarPreferencesApi &
  SuggestedPromptsApi &
  HtmlNotesApi &
  KnowledgeApi &
  KnowledgeMapApi &
  CheatSheetApi &
  ProgressApi &
  QuizApi &
  PaperReaderApi &
  PluginsApi &
  VibeStudyApi &
  AdminApi &
  AccountApi &
  ProposalsApi &
  SourceMaterialsApi &
  TranscriptionApi

function createApiService(): ApiService {
  const client = new ApiClient()

  const auth = registerAuthApi(client)
  const accessTokens = registerAccessTokensApi(client)
  const chat = registerChatApi(client)
  const documentParsing = registerDocumentParsingApi(client)
  const task = registerTaskApi(client)
  const noteGeneration = registerNoteGenerationApi(client)
  const config = registerConfigApi(client)
  const modelDefaults = registerModelDefaultsApi(client)
  const agentProfiles = registerAgentProfilesApi(client)
  const toolbarPreferences = registerToolbarPreferencesApi(client)
  const suggestedPrompts = registerSuggestedPromptsApi(client)
  const htmlNotes = registerHtmlNotesApi(client)
  const knowledge = registerKnowledgeApi(client)
  const knowledgeMap = registerKnowledgeMapApi(client)
  const cheatSheet = registerCheatSheetApi(client)
  const progress = registerProgressApi(client)
  const quiz = registerQuizApi(client)
  const paperReader = registerPaperReaderApi(client)
  const plugins = registerPluginsApi(client)
  const vibeStudy = registerVibeStudyApi(client)
  const admin = registerAdminApi(client)
  const account = registerAccountApi(client)
  const proposals = registerProposalsApi(client)
  const sourceMaterials = registerSourceMaterialsApi(client)
  const transcription = registerTranscriptionApi(client)

  return Object.assign(
    client,
    auth,
    accessTokens,
    chat,
    documentParsing,
    task,
    noteGeneration,
    config,
    modelDefaults,
    agentProfiles,
    toolbarPreferences,
    suggestedPrompts,
    htmlNotes,
    knowledge,
    knowledgeMap,
    cheatSheet,
    progress,
    quiz,
    paperReader,
    plugins,
    vibeStudy,
    admin,
    account,
    proposals,
    sourceMaterials,
    transcription,
  ) as ApiService
}

export const apiService = createApiService()
