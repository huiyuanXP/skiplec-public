import type { ApiClient } from './client'
import { API_BASE_URL, authFetch, readSse } from './client'
import type {
  ChapterRegenerateMessage,
  ChapterRegenerateRequest,
  EnrichNoteParams,
  GenerationModelSelection,
  NoteGenerationMode,
  OutlineDoc,
  OutlineReviewResponse,
  RegenerateCatalog,
  RegenerateStepwiseMessage,
  RegenerateStepwiseRequest,
  TaskResponse,
  StreamingNoteMessage,
} from './types'

export type { NoteGenerationMode } from './types'

/** POST `formData` to a note SSE route and relay each message; an `error` message rejects. */
async function streamNote(
  url: string,
  formData: FormData,
  fallbackTaskFolder: string,
  onChunk: (chunk: StreamingNoteMessage) => void,
  onError?: (error: Error) => void,
): Promise<{ taskId: string; taskFolder: string }> {
  try {
    const response = await authFetch(url, { method: 'POST', body: formData })
    const taskId = response.headers.get('X-Task-Id') || ''
    const taskFolder = response.headers.get('X-Task-Folder') || fallbackTaskFolder
    await readSse<StreamingNoteMessage>(response, (data) => {
      onChunk(data)
      if (data.type === 'error') {
        const error = new Error(data.message || 'Unknown error') as Error & { code?: string }
        error.code = data.code
        throw error
      }
    })
    return { taskId, taskFolder }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    onError?.(err)
    throw err
  }
}

function reviewForm(taskId: string, selection?: GenerationModelSelection): FormData {
  const formData = new FormData()
  formData.append('task_id', taskId)
  if (selection) {
    formData.append('model', selection.model)
    formData.append('provider', selection.provider)
  }
  return formData
}

export function registerNoteGenerationApi(api: ApiClient) {
  return {
    generateNote(formData: FormData): Promise<TaskResponse> {
      return api.postForm('/file_parser/generate-note', formData)
    },

    /** Start a `note_enrichment` task that adds the recording's explanations to an existing note. */
    enrichNote(taskFolder: string, params: EnrichNoteParams = {}): Promise<Required<TaskResponse>> {
      const formData = new FormData()
      if (params.model) formData.append('model', params.model)
      if (params.language) formData.append('language', params.language)
      if (params.provider) formData.append('provider', params.provider)
      if (params.recordingTaskId) formData.append('recording_task_id', params.recordingTaskId)
      if (params.force) formData.append('force', 'true')
      return api.postForm(`/file_parser/notes/${encodeURIComponent(taskFolder)}/enrich`, formData)
    },

    /**
     * Stream a note generation. `reviewOutline` (chaptered mode) ends the stream after the outline with an
     * `outline_review` message; the task then waits for `submitOutlineReview`. `mode` and the chapter
     * source let an external Agent write the outline and an Endpoint model write the chapters.
     */
    generateNoteStream(
      taskFolder: string,
      model: string,
      language: string,
      provider: string,
      onChunk: (chunk: StreamingNoteMessage) => void,
      onError?: (error: Error) => void,
      options: {
        reviewOutline?: boolean
        mode?: NoteGenerationMode
        chapterModel?: string
        chapterProvider?: string
      } = {},
    ): Promise<{ taskId: string; taskFolder: string }> {
      const formData = new FormData()
      formData.append('task_folder', taskFolder)
      formData.append('model', model)
      if (language) formData.append('language', language)
      formData.append('provider', provider)
      formData.append('max_tokens', '128000')
      if (options.reviewOutline) formData.append('review_outline', 'true')
      if (options.mode) formData.append('mode', options.mode)
      if (options.chapterModel) formData.append('chapter_model', options.chapterModel)
      if (options.chapterProvider) formData.append('chapter_provider', options.chapterProvider)
      return streamNote(`${API_BASE_URL}/file_parser/generate-note-stream`, formData, taskFolder, onChunk, onError)
    },

    /** The outline a paused note generation of the task folder waits on (404 when none waits). */
    getOutlineReview(taskFolder: string): Promise<OutlineReviewResponse> {
      return api.get(`/file_parser/notes/${encodeURIComponent(taskFolder)}/outline-review`)
    },

    /**
     * Submit the reviewed outline of a paused generation; the response streams the chapters like
     * `generateNoteStream`. Rejects with the server detail (422 invalid outline, 409 already resumed or cancelled).
     */
    submitOutlineReview(
      taskFolder: string,
      taskId: string,
      outline: OutlineDoc,
      onChunk: (chunk: StreamingNoteMessage) => void,
      onError?: (error: Error) => void,
      selection?: GenerationModelSelection,
    ): Promise<{ taskId: string; taskFolder: string }> {
      const formData = reviewForm(taskId, selection)
      formData.append('outline', JSON.stringify(outline))
      return streamNote(
        `${API_BASE_URL}/file_parser/notes/${encodeURIComponent(taskFolder)}/outline-review`,
        formData,
        taskFolder,
        onChunk,
        onError,
      )
    },

    /** Ask the model to regenerate the outline a paused generation waits on; ends with `outline_review` or `error`. */
    retryOutlineReview(
      taskFolder: string,
      taskId: string,
      onChunk: (chunk: StreamingNoteMessage) => void,
      onError?: (error: Error) => void,
      selection?: GenerationModelSelection,
    ): Promise<{ taskId: string; taskFolder: string }> {
      const formData = reviewForm(taskId, selection)
      return streamNote(
        `${API_BASE_URL}/file_parser/generate-note-stream/notes/${encodeURIComponent(taskFolder)}/outline-review/retry`,
        formData,
        taskFolder,
        onChunk,
        onError,
      )
    },

    /** Regenerate one chapter of a chaptered note; resolves after `done`, rejects on HTTP errors or `error`. */
    async regenerateChapterStream(
      taskFolder: string,
      request: ChapterRegenerateRequest,
      onMessage: (msg: ChapterRegenerateMessage) => void,
      signal?: AbortSignal,
    ): Promise<void> {
      const formData = new FormData()
      formData.append('chapter_title', request.chapterTitle)
      formData.append('chapter_index', String(request.chapterIndex))
      formData.append('headings', JSON.stringify(request.headings))
      const response = await authFetch(
        `${API_BASE_URL}/file_parser/notes/${encodeURIComponent(taskFolder)}/chapters/regenerate`,
        { method: 'POST', body: formData, signal },
      )
      await readSse<ChapterRegenerateMessage>(
        response,
        (msg) => {
          onMessage(msg)
          if (msg.type === 'error') throw new Error(msg.message || 'Unknown error')
        },
        signal,
      )
    },

    /** Every pipeline step of an existing note with its Keep / Regenerate availability and defaults. */
    getRegenerateCatalog(taskFolder: string): Promise<RegenerateCatalog> {
      return api.get(`/file_parser/notes/${encodeURIComponent(taskFolder)}/regenerate`)
    },

    /**
     * Run only the selected regeneration steps. Emits `step_*` progress, live chapter/content
     * events, then `done`; an `error` event names the failed step and rejects after relaying it.
     */
    async regenerateNoteStepsStream(
      taskFolder: string,
      request: RegenerateStepwiseRequest,
      onMessage: (msg: RegenerateStepwiseMessage) => void,
      signal?: AbortSignal,
    ): Promise<void> {
      const formData = new FormData()
      formData.append('plan', JSON.stringify({ steps: request.steps }))
      formData.append('model', request.model)
      formData.append('provider', request.provider)
      if (request.language) formData.append('language', request.language)
      const response = await authFetch(
        `${API_BASE_URL}/file_parser/generate-note-stream/notes/${encodeURIComponent(taskFolder)}/regenerate`,
        { method: 'POST', body: formData, signal },
      )
      await readSse<RegenerateStepwiseMessage>(
        response,
        (msg) => {
          onMessage(msg)
          if (msg.type === 'error') throw new Error(msg.message || 'Unknown error')
        },
        signal,
      )
    },
  }
}
