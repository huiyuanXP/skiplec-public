import { ApiError, type ApiClient } from './client'
import type { TaskResponse, CombinedTaskResponse } from './types'
import { uploadFilePresigned, shouldUsePresignedUpload } from './presignedUpload'

type Fields = Record<string, string>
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
      for (const [name, value] of Object.entries(submitted)) body.append(name, value)
      try {
        return await api.postForm<TaskResponse>(path, body, { waitSignal: signal })
      } catch (error) {
        if (!(error instanceof ApiError && error.modelRejection && resolveRejection)) throw error
        fields = await resolveRejection(error.modelRejection, error.message, submitted)
      }
    }
  }

  async function parseFile(
    path: string,
    file: File,
    fields: Fields,
    taskFolder: string,
    onProgress?: (percent: number) => void,
    signal?: AbortSignal,
    resolveRejection?: ResolveModelRejection,
    subtitleFile?: File,
  ): Promise<TaskResponse> {
    const { s3Key } = await uploadFilePresigned(
      file, taskFolder, ({ percent }) => onProgress?.(Math.round(percent * 0.95)), signal,
    )
    const upload = new FormData()
    upload.append('uploaded_s3_key', s3Key)
    upload.append('uploaded_filename', file.name)
    if (subtitleFile) upload.append('subtitle_file', subtitleFile)
    const result = await createFromUpload(path, upload, fields, signal, resolveRejection)
    onProgress?.(100)
    return result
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

    parseSlidesPresigned(
      file: File,
      formFields: Fields,
      taskFolder: string,
      onProgress?: (percent: number) => void,
      signal?: AbortSignal,
      resolveRejection?: ResolveModelRejection,
    ): Promise<TaskResponse> {
      return parseFile('/file_parser/slides', file, formFields, taskFolder, onProgress, signal, resolveRejection)
    },

    parseRecordingPresigned(
      file: File,
      formFields: Fields,
      taskFolder: string,
      onProgress?: (percent: number) => void,
      subtitleFile?: File,
      signal?: AbortSignal,
      resolveRejection?: ResolveModelRejection,
    ): Promise<TaskResponse> {
      // New notes need a reusable key even for small recordings. Enrichment can send them inline.
      if (!resolveRejection && !shouldUsePresignedUpload(file)) {
        const body = new FormData()
        body.append('file', file)
        for (const [name, value] of Object.entries(formFields)) body.append(name, value)
        if (subtitleFile) body.append('subtitle_file', subtitleFile)
        return api.postFormWithProgress('/file_parser/recording', body, onProgress, { waitSignal: signal })
      }
      return parseFile(
        '/file_parser/recording', file, formFields, taskFolder, onProgress, signal, resolveRejection, subtitleFile,
      )
    },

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
