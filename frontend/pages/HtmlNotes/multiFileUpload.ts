/**
 * Multi-file upload orchestrator for slides and recording uploads.
 *
 * A card owns one UploadBatch per parse stage. The batch keeps a single
 * per-file state array; first upload, retry and skip all update that array
 * through one path so files never overwrite each other's progress.
 *
 * Design:
 * - Each file uploads independently with its own progress 0-100.
 * - A failed file becomes 'error'; run() waits until the user retries or
 *   skips every file, then resolves with the settled states.
 * - Skipping an errored file cleans up its S3 object (when one was already
 *   uploaded before confirmation failed) and marks it 'skipped'.
 * - Aborting deletionSignal rejects run() with Error('cancelled') and stops
 *   further state updates; aborting cardSignal rejects only when failed files
 *   remain and no transfer is running.
 */

import { FileUploadState } from '../../types'
import { uploadFilePresigned } from '../../services/api/presignedUpload'
import { apiService } from '../../services/api'

export interface MultiFileUploadResult {
  /** S3 keys for successfully uploaded files */
  successKeys: string[]
  /** Corresponding original filenames */
  successFilenames: string[]
}

export interface UploadBatchOptions {
  files: File[]
  taskFolder: string
  onChange: (states: FileUploadState[]) => void
  /** Aborts the transfers: the card was deleted. */
  deletionSignal?: AbortSignal
  /** Aborted when nobody can press Retry any more: the page is gone. Running transfers still finish. */
  cardSignal?: AbortSignal
}

export type UploadStage = 'slides' | 'recording'

export class UploadBatch {
  private readonly files: File[]
  private readonly taskFolder: string
  private readonly onChange: (states: FileUploadState[]) => void
  private readonly deletionSignal?: AbortSignal
  private readonly cardSignal?: AbortSignal
  private states: FileUploadState[]
  private runPromise?: Promise<FileUploadState[]>
  private resolveRun?: (states: FileUploadState[]) => void
  private rejectRun?: (error: Error) => void
  private finished = false
  private onDeletionAbort?: () => void
  private onCardAbort?: () => void

  constructor(options: UploadBatchOptions) {
    this.files = options.files
    this.taskFolder = options.taskFolder
    this.onChange = options.onChange
    this.deletionSignal = options.deletionSignal
    this.cardSignal = options.cardSignal
    this.states = options.files.map((file) => ({
      fileName: file.name,
      status: 'pending',
      progress: 0,
    }))
  }

  /** Uploads every file; resolves once each one is completed or skipped, rejects with Error('cancelled'). */
  run(): Promise<FileUploadState[]> {
    if (this.runPromise) return this.runPromise
    this.runPromise = new Promise<FileUploadState[]>((resolve, reject) => {
      this.resolveRun = resolve
      this.rejectRun = reject
    })

    if (this.deletionSignal) {
      if (this.deletionSignal.aborted) {
        this.finishReject()
        return this.runPromise
      }
      this.onDeletionAbort = () => this.finishReject()
      this.deletionSignal.addEventListener('abort', this.onDeletionAbort, { once: true })
    }

    if (this.cardSignal) {
      this.onCardAbort = () => this.checkCardCancellation()
      this.cardSignal.addEventListener('abort', this.onCardAbort, { once: true })
    }

    for (let index = 0; index < this.files.length; index += 1) {
      void this.startUpload(index)
    }
    if (this.files.length === 0) this.checkSettlement()
    else if (this.cardSignal?.aborted) this.checkCardCancellation()

    return this.runPromise
  }

  /** Retries one failed file. Only acts on an 'error' state, so repeated clicks start one transfer. */
  async retry(index: number): Promise<void> {
    if (this.finished) return
    if (this.states[index]?.status !== 'error') return
    await this.startUpload(index)
  }

  /** Skips one failed file after best-effort cleanup of its uploaded S3 object. */
  async skip(index: number): Promise<void> {
    if (this.finished) return
    const target = this.states[index]
    if (!target || target.status !== 'error') return

    if (target.s3Key) {
      try {
        await apiService.deletePresignedKey(target.s3Key)
      } catch {
        // Best-effort cleanup: skipping continues even if deletion fails.
      }
    }

    if (this.finished) return
    if (this.states[index]?.status !== 'error') return
    this.update(index, { status: 'skipped', errorMessage: undefined, s3Key: undefined })
  }

  /** Skips every file currently in 'error' state. */
  async skipFailed(): Promise<void> {
    const failedIndexes: number[] = []
    this.states.forEach((state, index) => {
      if (state.status === 'error') failedIndexes.push(index)
    })
    await Promise.all(failedIndexes.map((index) => this.skip(index)))
  }

  private async startUpload(index: number): Promise<void> {
    this.update(index, { status: 'uploading', progress: 0, errorMessage: undefined })
    try {
      const result = await uploadFilePresigned(
        this.files[index],
        this.taskFolder,
        (progress) => this.update(index, { progress: progress.percent }),
        this.deletionSignal,
        (s3Key) => this.update(index, { s3Key }),
      )
      this.update(index, {
        status: 'completed',
        progress: 100,
        s3Key: result.s3Key,
        errorMessage: undefined,
      })
    } catch (err) {
      this.update(index, {
        status: 'error',
        errorMessage: err instanceof Error ? err.message : 'Upload failed',
      })
    }
  }

  /** The single path for state changes: rebuild from the latest states, notify, then check settlement. */
  private update(index: number, patch: Partial<FileUploadState>): void {
    if (this.finished) return
    this.states = this.states.map((state, i) => (i === index ? { ...state, ...patch } : state))
    this.onChange(this.states)
    this.checkSettlement()
  }

  private checkSettlement(): void {
    if (this.finished) return
    const allSettled = this.states.every(
      (state) => state.status === 'completed' || state.status === 'skipped',
    )
    if (allSettled) {
      this.finishResolve()
      return
    }
    this.checkCardCancellation()
  }

  private checkCardCancellation(): void {
    if (this.finished || !this.cardSignal?.aborted) return
    const uploading = this.states.some((state) => state.status === 'uploading')
    const hasError = this.states.some((state) => state.status === 'error')
    if (!uploading && hasError) this.finishReject()
  }

  private finishResolve(): void {
    if (this.finished) return
    this.finished = true
    this.cleanupSignals()
    const resolve = this.resolveRun
    this.resolveRun = undefined
    this.rejectRun = undefined
    resolve?.(this.states)
  }

  private finishReject(): void {
    if (this.finished) return
    this.finished = true
    this.cleanupSignals()
    const reject = this.rejectRun
    this.resolveRun = undefined
    this.rejectRun = undefined
    reject?.(new Error('cancelled'))
  }

  private cleanupSignals(): void {
    if (this.deletionSignal && this.onDeletionAbort) {
      this.deletionSignal.removeEventListener('abort', this.onDeletionAbort)
      this.onDeletionAbort = undefined
    }
    if (this.cardSignal && this.onCardAbort) {
      this.cardSignal.removeEventListener('abort', this.onCardAbort)
      this.onCardAbort = undefined
    }
  }
}

const uploadBatches = new Map<string, UploadBatch>()

function uploadBatchKey(generatingId: string, stage: UploadStage): string {
  return `${generatingId}:${stage}`
}

/** Starts a batch and registers it so the retry button can find it. */
export function startUploadBatch(
  generatingId: string,
  stage: UploadStage,
  options: UploadBatchOptions,
): Promise<FileUploadState[]> {
  const batch = new UploadBatch(options)
  const key = uploadBatchKey(generatingId, stage)
  uploadBatches.set(key, batch)
  const promise = batch.run()
  const remove = () => {
    if (uploadBatches.get(key) === batch) uploadBatches.delete(key)
  }
  void promise.then(remove, remove)
  return promise
}

/** Each card has one batch per parse stage, so the retry button attaches to its own state. */
export function findUploadBatch(generatingId: string, stage: UploadStage): UploadBatch | undefined {
  return uploadBatches.get(uploadBatchKey(generatingId, stage))
}

/** Build a MultiFileUploadResult from settled states. */
export function buildMultiUploadResult(states: FileUploadState[]): MultiFileUploadResult {
  const successKeys: string[] = []
  const successFilenames: string[] = []

  for (const state of states) {
    if (state.status === 'completed' && state.s3Key) {
      successKeys.push(state.s3Key)
      successFilenames.push(state.fileName)
    }
  }

  return { successKeys, successFilenames }
}
