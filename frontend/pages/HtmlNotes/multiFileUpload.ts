/**
 * Multi-file upload orchestrator for slides uploads.
 *
 * Handles parallel uploads with per-file progress, failure recovery (retry / skip),
 * and S3 cleanup for skipped/cancelled files.
 *
 * Design:
 * - Each file uploads independently with its own progress 0-100.
 * - On any failure, all states are surfaced to the caller via onStateChange.
 * - The caller pauses the flow and shows Retry / Skip / Force Continue UI.
 * - skipFile() cleans up partial S3 objects before marking a file skipped.
 * - uploadSlidesFiles() resolves only once all files are either completed or skipped.
 */

import { FileUploadState, FileUploadStatus } from '../../types'
import { uploadFilePresigned } from '../../services/api/presignedUpload'
import { apiService } from '../../services/api'

export interface MultiFileUploadResult {
  /** S3 keys for successfully uploaded files */
  successKeys: string[]
  /** Corresponding original filenames */
  successFilenames: string[]
  /** Names of files that were skipped */
  skippedFiles: string[]
}

type StateChangeCallback = (states: FileUploadState[]) => void

// Module-level map: generatingId → resolver for paused multi-file upload flows
const uploadWaiters = new Map<string, (settled: FileUploadState[]) => void>()

/**
 * Create a Promise that the flow awaits when files have errors.
 * The UI calls resolveFileSettlement() to unblock the flow once all files are settled.
 */
export function waitForFileSettlement(generatingId: string): Promise<FileUploadState[]> {
  return new Promise((resolve) => {
    uploadWaiters.set(generatingId, resolve)
  })
}

/**
 * Called by useNoteGeneration when the user has settled all errored files
 * (via retry, skip, or force continue). Unblocks the paused upload flow.
 */
export function resolveFileSettlement(generatingId: string, settledStates: FileUploadState[]): void {
  const resolver = uploadWaiters.get(generatingId)
  if (resolver) {
    resolver(settledStates)
    uploadWaiters.delete(generatingId)
  }
}

/** Check if all file uploads are settled (no pending or error states remaining) */
export function areAllFilesSettled(states: FileUploadState[]): boolean {
  return states.every((s) => s.status === 'completed' || s.status === 'skipped')
}

/**
 * Upload multiple slides files in parallel.
 *
 * Pauses after the first pass if any file failed — the caller is expected to
 * surface Retry / Skip / Force Continue UI and call the returned action functions
 * until all files are settled (completed | skipped).
 *
 * Returns the final FileUploadState[] after all parallel uploads complete.
 * Callers should check for 'error' states and call waitForFileSettlement() if needed.
 */
export async function uploadSlidesFiles(
  files: File[],
  taskFolder: string,
  onStateChange: StateChangeCallback,
  signal?: AbortSignal,
): Promise<FileUploadState[]> {
  // Initialise all files as pending
  let states: FileUploadState[] = files.map((f) => ({
    fileName: f.name,
    status: 'pending' as FileUploadStatus,
    progress: 0,
  }))

  function emit(nextStates: FileUploadState[]): void {
    states = nextStates
    onStateChange(nextStates)
  }

  // Mark all as uploading
  emit(states.map((s) => ({ ...s, status: 'uploading' as FileUploadStatus })))

  // Upload all files in parallel — individual failures are caught per-file
  await Promise.all(
    files.map(async (file, i) => {
      try {
        const result = await uploadFilePresigned(
          file,
          taskFolder,
          (progress) => {
            emit(states.map((s, idx) => (idx === i ? { ...s, progress: progress.percent } : s)))
          },
          signal,
        )
        emit(
          states.map((s, idx) =>
            idx === i ? { ...s, status: 'completed' as FileUploadStatus, progress: 100, s3Key: result.s3Key } : s,
          ),
        )
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : 'Upload failed'
        emit(
          states.map((s, idx) =>
            idx === i ? { ...s, status: 'error' as FileUploadStatus, errorMessage } : s,
          ),
        )
      }
    }),
  )

  return states
}

/**
 * Retry a single failed file upload and update the states array.
 *
 * Returns the updated states after the retry attempt.
 */
export async function retryFileUpload(
  file: File,
  fileIndex: number,
  taskFolder: string,
  currentStates: FileUploadState[],
  onStateChange: StateChangeCallback,
  signal?: AbortSignal,
): Promise<FileUploadState[]> {
  let states = currentStates.map((s, i) =>
    i === fileIndex ? { ...s, status: 'uploading' as FileUploadStatus, progress: 0, errorMessage: undefined } : s,
  )
  onStateChange(states)

  try {
    const result = await uploadFilePresigned(
      file,
      taskFolder,
      (progress) => {
        states = states.map((s, i) => (i === fileIndex ? { ...s, progress: progress.percent } : s))
        onStateChange(states)
      },
      signal,
    )
    states = states.map((s, i) =>
      i === fileIndex ? { ...s, status: 'completed' as FileUploadStatus, progress: 100, s3Key: result.s3Key } : s,
    )
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Upload failed'
    states = states.map((s, i) =>
      i === fileIndex ? { ...s, status: 'error' as FileUploadStatus, errorMessage } : s,
    )
  }

  onStateChange(states)
  return states
}

/**
 * Skip a file — cleans up any partial S3 object then marks it skipped.
 *
 * Returns the updated states after marking the file as skipped.
 */
export async function skipFileUpload(
  fileIndex: number,
  currentStates: FileUploadState[],
  onStateChange: StateChangeCallback,
): Promise<FileUploadState[]> {
  const target = currentStates[fileIndex]

  // Clean up partial S3 object if the upload was in progress or partially confirmed
  if (target.s3Key) {
    try {
      await apiService.deletePresignedKey(target.s3Key)
    } catch {
      // Best-effort cleanup — do not block skipping on cleanup failure
    }
  }

  const states = currentStates.map((s, i) =>
    i === fileIndex
      ? { ...s, status: 'skipped' as FileUploadStatus, errorMessage: undefined, s3Key: undefined }
      : s,
  )
  onStateChange(states)
  return states
}

/**
 * Force-skip all files currently in error state.
 *
 * Returns the updated states after skipping all errored files.
 */
export async function skipAllFailedUploads(
  currentStates: FileUploadState[],
  onStateChange: StateChangeCallback,
): Promise<FileUploadState[]> {
  let states = currentStates

  // Clean up in parallel, then mark all errored as skipped
  await Promise.all(
    currentStates.map(async (s, i) => {
      if (s.status !== 'error') return
      if (s.s3Key) {
        try {
          await apiService.deletePresignedKey(s.s3Key)
        } catch {
          // Best-effort — ignore cleanup failures
        }
      }
      states = states.map((st, idx) =>
        idx === i ? { ...st, status: 'skipped' as FileUploadStatus, errorMessage: undefined, s3Key: undefined } : st,
      )
    }),
  )

  onStateChange(states)
  return states
}

/**
 * Build a MultiFileUploadResult from settled states.
 */
export function buildMultiUploadResult(states: FileUploadState[]): MultiFileUploadResult {
  return _buildResult(states)
}

function _buildResult(states: FileUploadState[]): MultiFileUploadResult {
  const successKeys: string[] = []
  const successFilenames: string[] = []
  const skippedFiles: string[] = []

  for (const s of states) {
    if (s.status === 'completed' && s.s3Key) {
      successKeys.push(s.s3Key)
      successFilenames.push(s.fileName)
    } else if (s.status === 'skipped') {
      skippedFiles.push(s.fileName)
    }
  }

  return { successKeys, successFilenames, skippedFiles }
}
