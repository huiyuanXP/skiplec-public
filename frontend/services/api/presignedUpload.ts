/**
 * Presigned URL upload service for direct browser-to-S3 uploads.
 *
 * Flow:
 * 1. Request a presigned PUT URL from the backend
 * 2. PUT the file directly to S3 with XMLHttpRequest (for progress tracking)
 * 3. Confirm the upload with the backend (integrity verification via HeadObject)
 *
 * This bypasses the backend for data transfer entirely, eliminating
 * server-side bandwidth and memory constraints for large video files.
 * No chunking is needed since S3 handles the full upload natively.
 */

import { API_BASE_URL, ApiError, authFetch } from './client'

interface PresignResponse {
  presigned_url: string
  s3_key: string
  task_folder: string
  filename: string
  content_type: string
  expires_in: number
}

interface ConfirmResponse {
  s3_key: string
  verified: boolean
  actual_size: number
  message: string
}

export interface PresignedUploadProgress {
  /** Overall upload progress 0-100 */
  percent: number
  /** Current phase: 'presigning' | 'uploading' | 'confirming' */
  phase: 'presigning' | 'uploading' | 'confirming'
}

export interface PresignedUploadResult {
  s3Key: string
  filename: string
}

async function postJson<T>(endpoint: string, body: Record<string, unknown>): Promise<T> {
  const url = `${API_BASE_URL}${endpoint}`
  const response = await authFetch(url, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  })
  return (await response.json()) as T
}

function uploadToS3WithProgress(
  presignedUrl: string,
  file: File,
  contentType: string,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiError('Upload cancelled', 0, 'Aborted'))
      return
    }

    const xhr = new XMLHttpRequest()

    xhr.open('PUT', presignedUrl)
    xhr.setRequestHeader('Content-Type', contentType)

    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          xhr.abort()
          reject(new ApiError('Upload cancelled', 0, 'Aborted'))
        },
        { once: true },
      )
    }

    if (onProgress) {
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          onProgress(event.loaded, event.total)
        }
      }
    }

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve()
      } else {
        reject(
          new ApiError(
            `S3 upload failed: ${xhr.status} ${xhr.statusText}`,
            xhr.status,
            xhr.statusText,
          ),
        )
      }
    }

    xhr.onerror = () => {
      reject(new ApiError('Network error during S3 upload', 0, 'Network Error'))
    }

    xhr.send(file)
  })
}

/**
 * Upload a file directly to S3 via a presigned URL.
 *
 * 1. Requests a presigned PUT URL from the backend
 * 2. PUTs the file to S3 with progress tracking
 * 3. Confirms the upload with the backend (size verification)
 *
 * @param file - The file to upload
 * @param taskFolder - Task folder identifier
 * @param onProgress - Optional progress callback
 * @param signal - Optional AbortSignal for cancellation
 * @param onUploaded - Optional callback fired after the S3 PUT succeeds and before confirmation
 * @returns The S3 key and sanitized filename
 */
export async function uploadFilePresigned(
  file: File,
  taskFolder: string,
  onProgress?: (progress: PresignedUploadProgress) => void,
  signal?: AbortSignal,
  onUploaded?: (s3Key: string) => void,
): Promise<PresignedUploadResult> {
  return uploadFilePresignedFromEndpoint(
    file,
    '/file_parser/upload/presign',
    {
      filename: file.name,
      task_folder: taskFolder,
      file_size: file.size,
      content_type: file.type || 'application/octet-stream',
    },
    onProgress,
    signal,
    onUploaded,
  )
}

/**
 * Upload a material addition file into the note's dedicated staging prefix.
 *
 * The backend derives the staging destination from the authenticated user and task folder
 * and returns an unused staging key, so adding a recording never overwrites a file already
 * in the note folder. The caller confirms the returned key before the parse request.
 */
export async function uploadMaterialAdditionPresigned(
  file: File,
  taskFolder: string,
  onProgress?: (progress: PresignedUploadProgress) => void,
  signal?: AbortSignal,
): Promise<PresignedUploadResult> {
  return uploadFilePresignedFromEndpoint(
    file,
    '/file_parser/upload/presign/material-addition',
    {
      filename: file.name,
      task_folder: taskFolder,
      file_size: file.size,
      content_type: file.type || 'application/octet-stream',
    },
    onProgress,
    signal,
  )
}

/**
 * Upload a material replacement file into the note's dedicated staging prefix.
 *
 * The backend derives the staging destination from the authenticated user, task folder
 * and material id, then confirms the returned key before the replacement request.
 */
export async function uploadMaterialReplacementPresigned(
  file: File,
  taskFolder: string,
  materialId: string,
  onProgress?: (progress: PresignedUploadProgress) => void,
  signal?: AbortSignal,
  onUploaded?: (s3Key: string) => void,
): Promise<PresignedUploadResult> {
  return uploadFilePresignedFromEndpoint(
    file,
    '/file_parser/upload/presign/material-replacement',
    {
      filename: file.name,
      task_folder: taskFolder,
      material_id: materialId,
      file_size: file.size,
      content_type: file.type || 'application/octet-stream',
    },
    onProgress,
    signal,
    onUploaded,
  )
}

async function uploadFilePresignedFromEndpoint(
  file: File,
  presignEndpoint: string,
  presignBody: Record<string, unknown>,
  onProgress?: (progress: PresignedUploadProgress) => void,
  signal?: AbortSignal,
  onUploaded?: (s3Key: string) => void,
): Promise<PresignedUploadResult> {
  // Phase 1: Get presigned URL (quick API call)
  if (onProgress) {
    onProgress({ percent: 0, phase: 'presigning' })
  }

  const presignResult = await postJson<PresignResponse>(presignEndpoint, presignBody)

  // Phase 2: Upload directly to S3 (bulk of the time)
  if (onProgress) {
    onProgress({ percent: 1, phase: 'uploading' })
  }

  await uploadToS3WithProgress(
    presignResult.presigned_url,
    file,
    presignResult.content_type,
    (loaded, total) => {
      if (onProgress) {
        // Scale S3 upload progress to 1-95%
        const uploadPercent = Math.round((loaded / total) * 94) + 1
        onProgress({ percent: Math.min(uploadPercent, 95), phase: 'uploading' })
      }
    },
    signal,
  )
  if (onUploaded) {
    onUploaded(presignResult.s3_key)
  }

  // Phase 3: Confirm upload with backend (integrity check)
  if (onProgress) {
    onProgress({ percent: 96, phase: 'confirming' })
  }

  await postJson<ConfirmResponse>('/file_parser/upload/confirm', {
    s3_key: presignResult.s3_key,
  })

  if (onProgress) {
    onProgress({ percent: 100, phase: 'confirming' })
  }

  return {
    s3Key: presignResult.s3_key,
    filename: presignResult.filename,
  }
}
