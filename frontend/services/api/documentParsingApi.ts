import { ApiError, type ApiClient } from './client'
import type { TaskResponse, CombinedTaskResponse } from './types'
import { uploadMaterialAdditionPresigned } from './presignedUpload'

type Fields = Record<string, string | undefined>

/** Skip fields whose getter cleared them, such as Agent-only fields after switching to an Endpoint. */
function appendFields(body: FormData, fields: Fields): void {
  for (const [name, value] of Object.entries(fields)) {
    if (value !== undefined) body.append(name, value)
  }
}

export type ResolveModelRejection = (
  rejection: NonNullable<ApiError['modelRejection']>,
  message: string,
  submitted: Readonly<Fields>,
) => Promise<Fields>

export function registerDocumentParsingApi(api: ApiClient) {
  // Each attempt gets a fresh multipart body so a changed pair replaces both fields exactly once.
  async function createFromUpload(
    path: string,
    upload: FormData,
    fields: Fields,
    signal?: AbortSignal,
    resolveRejection?: ResolveModelRejection,
  ): Promise<TaskResponse> {
    for (;;) {
      const submitted = { ...fields }
      const body = new FormData()
      upload.forEach((value, name) => body.append(name, value))
      appendFields(body, submitted)
      try {
        return await api.postForm<TaskResponse>(path, body, { waitSignal: signal })
      } catch (error) {
        if (!(error instanceof ApiError && error.modelRejection && resolveRejection)) throw error
        fields = await resolveRejection(error.modelRejection, error.message, submitted)
      }
    }
  }

  function parseRecordingFromPresignedKey(
    s3Key: string,
    filename: string,
    formFields: Fields,
    subtitleFile?: File,
    signal?: AbortSignal,
    resolveRejection?: ResolveModelRejection,
  ): Promise<TaskResponse> {
    const upload = new FormData()
    upload.append('uploaded_s3_key', s3Key)
    upload.append('uploaded_filename', filename)
    if (subtitleFile) upload.append('subtitle_file', subtitleFile)
    return createFromUpload('/file_parser/recording', upload, formFields, signal, resolveRejection)
  }

  return {
    parseSlides(formData: FormData): Promise<TaskResponse> {
      return api.postForm('/file_parser/slides', formData)
    },

    parseRecording(formData: FormData): Promise<TaskResponse> {
      return api.postForm('/file_parser/recording', formData)
    },

    parseSlidesAndRecording(formData: FormData): Promise<CombinedTaskResponse> {
      return api.postForm('/file_parser/slides-and-recording', formData)
    },

    parseSlidesWithProgress(
      formData: FormData,
      onProgress?: (percent: number) => void,
    ): Promise<TaskResponse> {
      return api.postFormWithProgress('/file_parser/slides', formData, onProgress)
    },

    parseRecordingWithProgress(
      formData: FormData,
      onProgress?: (percent: number) => void,
    ): Promise<TaskResponse> {
      return api.postFormWithProgress('/file_parser/recording', formData, onProgress)
    },

    async addRecording(
      file: File,
      formFields: Fields,
      taskFolder: string,
      onProgress?: (percent: number) => void,
      signal?: AbortSignal,
    ): Promise<TaskResponse> {
      const { s3Key } = await uploadMaterialAdditionPresigned(
        file,
        taskFolder,
        ({ percent }) => onProgress?.(Math.round(percent * 0.95)),
        signal,
      )
      const result = await parseRecordingFromPresignedKey(s3Key, file.name, formFields, undefined, signal)
      onProgress?.(100)
      return result
    },

    parseRecordingFromPresignedKey,

    parseSlidesFromPresignedKeys(
      s3Keys: string[],
      filenames: string[],
      formFields: Fields,
      signal?: AbortSignal,
      resolveRejection?: ResolveModelRejection,
    ): Promise<TaskResponse> {
      const upload = new FormData()
      s3Keys.forEach((key) => upload.append('uploaded_s3_keys', key))
      filenames.forEach((name) => upload.append('uploaded_filenames', name))
      return createFromUpload('/file_parser/slides', upload, formFields, signal, resolveRejection)
    },

    /**
     * Delete a single S3 object that was uploaded via presigned URL.
     *
     * Call this when a file upload is skipped or cancelled to avoid
     * leaving partial objects in S3.
     */
    async deletePresignedKey(s3Key: string): Promise<void> {
      await api.post('/file_parser/upload/delete-key', { s3_key: s3Key })
    },
  }
}
