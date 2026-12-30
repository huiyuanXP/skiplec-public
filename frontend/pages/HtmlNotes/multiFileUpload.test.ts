import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  uploadSlidesFiles,
  retryFileUpload,
  skipFileUpload,
  skipAllFailedUploads,
  areAllFilesSettled,
  buildMultiUploadResult,
  waitForFileSettlement,
  resolveFileSettlement,
} from './multiFileUpload'
import type { FileUploadState } from '../../types'

vi.mock('../../services/api/presignedUpload', () => ({
  uploadFilePresigned: vi.fn(),
}))

vi.mock('../../services/api', () => ({
  apiService: {
    deletePresignedKey: vi.fn(),
  },
}))

import { uploadFilePresigned } from '../../services/api/presignedUpload'
import { apiService } from '../../services/api'

const mockUploadFilePresigned = vi.mocked(uploadFilePresigned)
const mockDeletePresignedKey = vi.mocked(apiService.deletePresignedKey)

function makeFile(name: string): File {
  return new File(['content'], name, { type: 'application/pdf' })
}

function makeState(overrides: Partial<FileUploadState> = {}): FileUploadState {
  return {
    fileName: 'test.pdf',
    status: 'pending',
    progress: 0,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// areAllFilesSettled
// ---------------------------------------------------------------------------

describe('areAllFilesSettled', () => {
  it('returns true when all files are completed', () => {
    const states: FileUploadState[] = [
      makeState({ status: 'completed' }),
      makeState({ status: 'completed' }),
    ]
    expect(areAllFilesSettled(states)).toBe(true)
  })

  it('returns true when all files are skipped', () => {
    const states: FileUploadState[] = [makeState({ status: 'skipped' })]
    expect(areAllFilesSettled(states)).toBe(true)
  })

  it('returns true when mix of completed and skipped', () => {
    const states: FileUploadState[] = [
      makeState({ status: 'completed' }),
      makeState({ status: 'skipped' }),
    ]
    expect(areAllFilesSettled(states)).toBe(true)
  })

  it('returns false when any file is pending', () => {
    const states: FileUploadState[] = [
      makeState({ status: 'completed' }),
      makeState({ status: 'pending' }),
    ]
    expect(areAllFilesSettled(states)).toBe(false)
  })

  it('returns false when any file is uploading', () => {
    const states: FileUploadState[] = [
      makeState({ status: 'completed' }),
      makeState({ status: 'uploading' }),
    ]
    expect(areAllFilesSettled(states)).toBe(false)
  })

  it('returns false when any file has error', () => {
    const states: FileUploadState[] = [
      makeState({ status: 'completed' }),
      makeState({ status: 'error' }),
    ]
    expect(areAllFilesSettled(states)).toBe(false)
  })

  it('returns true for empty array', () => {
    expect(areAllFilesSettled([])).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// buildMultiUploadResult
// ---------------------------------------------------------------------------

describe('buildMultiUploadResult', () => {
  it('returns success keys and filenames for completed files', () => {
    const states: FileUploadState[] = [
      makeState({ status: 'completed', s3Key: 'key1', fileName: 'a.pdf' }),
      makeState({ status: 'completed', s3Key: 'key2', fileName: 'b.pdf' }),
    ]
    const result = buildMultiUploadResult(states)
    expect(result.successKeys).toEqual(['key1', 'key2'])
    expect(result.successFilenames).toEqual(['a.pdf', 'b.pdf'])
    expect(result.skippedFiles).toEqual([])
  })

  it('returns skipped files for skipped states', () => {
    const states: FileUploadState[] = [
      makeState({ status: 'skipped', fileName: 'c.pdf' }),
    ]
    const result = buildMultiUploadResult(states)
    expect(result.successKeys).toEqual([])
    expect(result.successFilenames).toEqual([])
    expect(result.skippedFiles).toEqual(['c.pdf'])
  })

  it('excludes completed files without s3Key', () => {
    const states: FileUploadState[] = [
      makeState({ status: 'completed', s3Key: undefined, fileName: 'no-key.pdf' }),
    ]
    const result = buildMultiUploadResult(states)
    expect(result.successKeys).toEqual([])
    expect(result.successFilenames).toEqual([])
  })

  it('handles mixed completed and skipped', () => {
    const states: FileUploadState[] = [
      makeState({ status: 'completed', s3Key: 'k1', fileName: 'ok.pdf' }),
      makeState({ status: 'skipped', fileName: 'skipped.pdf' }),
    ]
    const result = buildMultiUploadResult(states)
    expect(result.successKeys).toEqual(['k1'])
    expect(result.successFilenames).toEqual(['ok.pdf'])
    expect(result.skippedFiles).toEqual(['skipped.pdf'])
  })
})

// ---------------------------------------------------------------------------
// waitForFileSettlement / resolveFileSettlement
// ---------------------------------------------------------------------------

describe('waitForFileSettlement / resolveFileSettlement', () => {
  it('resolves the promise when resolveFileSettlement is called', async () => {
    const id = 'gen-1'
    const states: FileUploadState[] = [makeState({ status: 'completed' })]

    const promise = waitForFileSettlement(id)
    resolveFileSettlement(id, states)

    const resolved = await promise
    expect(resolved).toEqual(states)
  })

  it('does not throw when resolveFileSettlement called with unknown id', () => {
    expect(() => resolveFileSettlement('nonexistent', [])).not.toThrow()
  })

  it('cleans up waiter after resolution so a second resolve does nothing', async () => {
    const id = 'gen-2'
    const states: FileUploadState[] = [makeState({ status: 'completed' })]

    const promise = waitForFileSettlement(id)
    resolveFileSettlement(id, states)
    await promise

    // A second call should be a no-op (no error)
    expect(() => resolveFileSettlement(id, [])).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// uploadSlidesFiles
// ---------------------------------------------------------------------------

describe('uploadSlidesFiles', () => {
  it('uploads all files and emits completed states', async () => {
    const files = [makeFile('a.pdf'), makeFile('b.pdf')]
    const onStateChange = vi.fn()

    mockUploadFilePresigned.mockResolvedValue({ s3Key: 'key-a' } as never)

    const states = await uploadSlidesFiles(files, 'task-1', onStateChange)

    expect(states.every((s) => s.status === 'completed')).toBe(true)
    expect(states[0].s3Key).toBe('key-a')
  })

  it('emits uploading state at start', async () => {
    const files = [makeFile('a.pdf')]
    const emitted: string[][] = []
    const onStateChange = vi.fn((s) => emitted.push(s.map((f: FileUploadState) => f.status)))

    mockUploadFilePresigned.mockResolvedValue({ s3Key: 'k' } as never)

    await uploadSlidesFiles(files, 'task-1', onStateChange)

    // First emit should be uploading
    expect(emitted[0]).toEqual(['uploading'])
    // Last emit should be completed
    expect(emitted[emitted.length - 1]).toEqual(['completed'])
  })

  it('marks individual file as error when upload fails', async () => {
    const files = [makeFile('ok.pdf'), makeFile('bad.pdf')]
    const onStateChange = vi.fn()

    mockUploadFilePresigned
      .mockResolvedValueOnce({ s3Key: 'key-ok' } as never)
      .mockRejectedValueOnce(new Error('Network error'))

    const states = await uploadSlidesFiles(files, 'task-1', onStateChange)

    expect(states[0].status).toBe('completed')
    expect(states[1].status).toBe('error')
    expect(states[1].errorMessage).toBe('Network error')
  })

  it('uses fallback error message when error is not an Error instance', async () => {
    const files = [makeFile('x.pdf')]
    const onStateChange = vi.fn()

    mockUploadFilePresigned.mockRejectedValueOnce('plain string error')

    const states = await uploadSlidesFiles(files, 'task-1', onStateChange)
    expect(states[0].errorMessage).toBe('Upload failed')
  })

  it('returns states array with correct length', async () => {
    const files = [makeFile('1.pdf'), makeFile('2.pdf'), makeFile('3.pdf')]
    const onStateChange = vi.fn()

    mockUploadFilePresigned.mockResolvedValue({ s3Key: 'k' } as never)

    const states = await uploadSlidesFiles(files, 'task-1', onStateChange)
    expect(states).toHaveLength(3)
  })
})

// ---------------------------------------------------------------------------
// retryFileUpload
// ---------------------------------------------------------------------------

describe('retryFileUpload', () => {
  it('updates state to uploading then completed on success', async () => {
    const file = makeFile('retry.pdf')
    const currentStates: FileUploadState[] = [
      makeState({ status: 'error', fileName: 'retry.pdf', errorMessage: 'Failed' }),
    ]
    const onStateChange = vi.fn()

    mockUploadFilePresigned.mockResolvedValue({ s3Key: 'key-retry' } as never)

    const updated = await retryFileUpload(file, 0, 'task-1', currentStates, onStateChange)

    expect(updated[0].status).toBe('completed')
    expect(updated[0].s3Key).toBe('key-retry')
    expect(updated[0].errorMessage).toBeUndefined()
  })

  it('marks state as error again on retry failure', async () => {
    const file = makeFile('retry.pdf')
    const currentStates: FileUploadState[] = [
      makeState({ status: 'error', fileName: 'retry.pdf', errorMessage: 'First fail' }),
    ]
    const onStateChange = vi.fn()

    mockUploadFilePresigned.mockRejectedValueOnce(new Error('Second fail'))

    const updated = await retryFileUpload(file, 0, 'task-1', currentStates, onStateChange)

    expect(updated[0].status).toBe('error')
    expect(updated[0].errorMessage).toBe('Second fail')
  })

  it('does not affect other files in the array', async () => {
    const file = makeFile('retry.pdf')
    const currentStates: FileUploadState[] = [
      makeState({ status: 'completed', fileName: 'done.pdf', s3Key: 'k1' }),
      makeState({ status: 'error', fileName: 'retry.pdf' }),
    ]
    const onStateChange = vi.fn()

    mockUploadFilePresigned.mockResolvedValue({ s3Key: 'k2' } as never)

    const updated = await retryFileUpload(file, 1, 'task-1', currentStates, onStateChange)

    expect(updated[0].status).toBe('completed')
    expect(updated[0].s3Key).toBe('k1')
    expect(updated[1].status).toBe('completed')
  })

  it('clears errorMessage when entering uploading state', async () => {
    const file = makeFile('retry.pdf')
    const currentStates: FileUploadState[] = [
      makeState({ status: 'error', errorMessage: 'old error' }),
    ]
    const emitted: FileUploadState[][] = []
    const onStateChange = vi.fn((s) => emitted.push(s))

    mockUploadFilePresigned.mockResolvedValue({ s3Key: 'k' } as never)

    await retryFileUpload(file, 0, 'task-1', currentStates, onStateChange)

    // First emission should have no errorMessage
    expect(emitted[0][0].status).toBe('uploading')
    expect(emitted[0][0].errorMessage).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// skipFileUpload
// ---------------------------------------------------------------------------

describe('skipFileUpload', () => {
  it('marks file as skipped', async () => {
    const states: FileUploadState[] = [makeState({ status: 'error', fileName: 'bad.pdf' })]
    const onStateChange = vi.fn()

    const updated = await skipFileUpload(0, states, onStateChange)

    expect(updated[0].status).toBe('skipped')
  })

  it('clears errorMessage and s3Key on skip', async () => {
    const states: FileUploadState[] = [
      makeState({ status: 'error', errorMessage: 'Failed', s3Key: 'partial-key' }),
    ]
    const onStateChange = vi.fn()

    mockDeletePresignedKey.mockResolvedValue(undefined as never)

    const updated = await skipFileUpload(0, states, onStateChange)

    expect(updated[0].errorMessage).toBeUndefined()
    expect(updated[0].s3Key).toBeUndefined()
  })

  it('calls deletePresignedKey when s3Key exists', async () => {
    const states: FileUploadState[] = [
      makeState({ status: 'error', s3Key: 'partial-key' }),
    ]
    const onStateChange = vi.fn()

    mockDeletePresignedKey.mockResolvedValue(undefined as never)

    await skipFileUpload(0, states, onStateChange)

    expect(mockDeletePresignedKey).toHaveBeenCalledWith('partial-key')
  })

  it('does not call deletePresignedKey when no s3Key', async () => {
    const states: FileUploadState[] = [makeState({ status: 'error', s3Key: undefined })]
    const onStateChange = vi.fn()

    await skipFileUpload(0, states, onStateChange)

    expect(mockDeletePresignedKey).not.toHaveBeenCalled()
  })

  it('continues skipping even if deletePresignedKey fails', async () => {
    const states: FileUploadState[] = [makeState({ status: 'error', s3Key: 'key' })]
    const onStateChange = vi.fn()

    mockDeletePresignedKey.mockRejectedValue(new Error('S3 error'))

    const updated = await skipFileUpload(0, states, onStateChange)

    expect(updated[0].status).toBe('skipped')
  })

  it('does not affect other files', async () => {
    const states: FileUploadState[] = [
      makeState({ status: 'completed', fileName: 'ok.pdf', s3Key: 'k1' }),
      makeState({ status: 'error', fileName: 'bad.pdf' }),
    ]
    const onStateChange = vi.fn()

    const updated = await skipFileUpload(1, states, onStateChange)

    expect(updated[0].status).toBe('completed')
    expect(updated[1].status).toBe('skipped')
  })
})

// ---------------------------------------------------------------------------
// skipAllFailedUploads
// ---------------------------------------------------------------------------

describe('skipAllFailedUploads', () => {
  it('skips all files in error state', async () => {
    const states: FileUploadState[] = [
      makeState({ status: 'error', fileName: 'a.pdf' }),
      makeState({ status: 'error', fileName: 'b.pdf' }),
    ]
    const onStateChange = vi.fn()

    const updated = await skipAllFailedUploads(states, onStateChange)

    expect(updated.every((s) => s.status === 'skipped')).toBe(true)
  })

  it('does not affect completed or pending files', async () => {
    const states: FileUploadState[] = [
      makeState({ status: 'completed', s3Key: 'k1' }),
      makeState({ status: 'error' }),
      makeState({ status: 'pending' }),
    ]
    const onStateChange = vi.fn()

    const updated = await skipAllFailedUploads(states, onStateChange)

    expect(updated[0].status).toBe('completed')
    expect(updated[1].status).toBe('skipped')
    expect(updated[2].status).toBe('pending')
  })

  it('calls deletePresignedKey for errored files with s3Key', async () => {
    const states: FileUploadState[] = [
      makeState({ status: 'error', s3Key: 'partial' }),
    ]
    const onStateChange = vi.fn()

    mockDeletePresignedKey.mockResolvedValue(undefined as never)

    await skipAllFailedUploads(states, onStateChange)

    expect(mockDeletePresignedKey).toHaveBeenCalledWith('partial')
  })

  it('continues even if some cleanup calls fail', async () => {
    const states: FileUploadState[] = [
      makeState({ status: 'error', s3Key: 'bad-key' }),
    ]
    const onStateChange = vi.fn()

    mockDeletePresignedKey.mockRejectedValue(new Error('S3 down'))

    const updated = await skipAllFailedUploads(states, onStateChange)

    expect(updated[0].status).toBe('skipped')
  })

  it('calls onStateChange after skipping all', async () => {
    const states: FileUploadState[] = [makeState({ status: 'error' })]
    const onStateChange = vi.fn()

    await skipAllFailedUploads(states, onStateChange)

    expect(onStateChange).toHaveBeenCalled()
  })
})
