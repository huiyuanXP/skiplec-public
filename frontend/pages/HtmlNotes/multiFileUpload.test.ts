import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  UploadBatch,
  buildMultiUploadResult,
  findUploadBatch,
  startUploadBatch,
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

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

interface UploadCall {
  file: File
  onUploaded?: (s3Key: string) => void
}

const uploadsByFile = new Map<string, Deferred<{ s3Key: string }>[]>()
const uploadCalls: UploadCall[] = []

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function installUploadMock(): void {
  mockUploadFilePresigned.mockImplementation((file, _taskFolder, _onProgress, _signal, onUploaded) => {
    const pending = deferred<{ s3Key: string }>()
    const list = uploadsByFile.get(file.name) ?? []
    list.push(pending)
    uploadsByFile.set(file.name, list)
    uploadCalls.push({ file, onUploaded })
    return pending.promise as never
  })
}

function attemptsFor(name: string): Deferred<{ s3Key: string }>[] {
  return uploadsByFile.get(name) ?? []
}

function makeFile(name: string): File {
  return new File(['content'], name, { type: 'application/pdf' })
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  vi.clearAllMocks()
  uploadsByFile.clear()
  uploadCalls.length = 0
  mockUploadFilePresigned.mockReset()
  mockDeletePresignedKey.mockReset()
  mockDeletePresignedKey.mockResolvedValue(undefined as never)
})

// ---------------------------------------------------------------------------
// buildMultiUploadResult
// ---------------------------------------------------------------------------

describe('buildMultiUploadResult', () => {
  it('collects success keys and filenames for completed files', () => {
    const states: FileUploadState[] = [
      { fileName: 'a.pdf', status: 'completed', progress: 100, s3Key: 'key1' },
      { fileName: 'b.pdf', status: 'completed', progress: 100, s3Key: 'key2' },
      { fileName: 'c.pdf', status: 'skipped', progress: 0 },
    ]
    const result = buildMultiUploadResult(states)
    expect(result).toEqual({
      successKeys: ['key1', 'key2'],
      successFilenames: ['a.pdf', 'b.pdf'],
    })
  })

  it('excludes completed files without s3Key and skipped files', () => {
    const states: FileUploadState[] = [
      { fileName: 'no-key.pdf', status: 'completed', progress: 100 },
      { fileName: 'skipped.pdf', status: 'skipped', progress: 0 },
    ]
    const result = buildMultiUploadResult(states)
    expect(result).toEqual({ successKeys: [], successFilenames: [] })
  })
})

// ---------------------------------------------------------------------------
// UploadBatch retries
// ---------------------------------------------------------------------------

describe('UploadBatch retries', () => {
  async function expectRetryCompletionOrder(firstCompleted: 'a' | 'b'): Promise<void> {
    installUploadMock()
    const files = [makeFile('a.pdf'), makeFile('b.pdf')]
    const batch = new UploadBatch({ files, taskFolder: 'task-1', onChange: vi.fn() })
    const resolved = vi.fn()
    const runPromise = batch.run()
    void runPromise.then(resolved)

    attemptsFor('a.pdf')[0].reject(new Error('A failed'))
    attemptsFor('b.pdf')[0].reject(new Error('B failed'))
    await flush()

    const retryA = batch.retry(0)
    const retryB = batch.retry(1)
    const first = firstCompleted === 'a' ? 'a.pdf' : 'b.pdf'
    const second = firstCompleted === 'a' ? 'b.pdf' : 'a.pdf'

    attemptsFor(first)[1].resolve({ s3Key: `key-${first[0]}` })
    await flush()
    expect(resolved).not.toHaveBeenCalled()

    attemptsFor(second)[1].resolve({ s3Key: `key-${second[0]}` })
    await Promise.all([retryA, retryB])
    const states = await runPromise
    await flush()

    expect(resolved).toHaveBeenCalledTimes(1)
    expect(states.map((s) => s.status)).toEqual(['completed', 'completed'])
    expect(states.map((s) => s.s3Key)).toEqual(['key-a', 'key-b'])
  }

  it('keeps both files completed when retry B finishes before retry A', async () => {
    await expectRetryCompletionOrder('b')
  })

  it('keeps both files completed when retry A finishes before retry B', async () => {
    await expectRetryCompletionOrder('a')
  })

  it('resolves when a retried failure finishes while the first round still uploads', async () => {
    installUploadMock()
    const files = [makeFile('a.pdf'), makeFile('b.pdf')]
    const batch = new UploadBatch({ files, taskFolder: 'task-1', onChange: vi.fn() })
    let settled = false
    const runPromise = batch.run()
    void runPromise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )

    attemptsFor('a.pdf')[0].reject(new Error('A failed'))
    await flush()

    const retryA = batch.retry(0)
    attemptsFor('a.pdf')[1].resolve({ s3Key: 'key-a' })
    await retryA
    await flush()
    expect(settled).toBe(false)

    attemptsFor('b.pdf')[0].resolve({ s3Key: 'key-b' })
    const states = await runPromise
    expect(states.map((s) => s.status)).toEqual(['completed', 'completed'])
    expect(states.map((s) => s.s3Key)).toEqual(['key-a', 'key-b'])
  })

  it('starts one upload when retry is called twice on the same failed file', async () => {
    installUploadMock()
    const files = [makeFile('a.pdf')]
    const batch = new UploadBatch({ files, taskFolder: 'task-1', onChange: vi.fn() })
    const runPromise = batch.run()

    attemptsFor('a.pdf')[0].reject(new Error('A failed'))
    await flush()
    expect(mockUploadFilePresigned).toHaveBeenCalledTimes(1)

    const retryOne = batch.retry(0)
    const retryTwo = batch.retry(0)
    await flush()
    expect(mockUploadFilePresigned).toHaveBeenCalledTimes(2)

    attemptsFor('a.pdf')[1].resolve({ s3Key: 'key-a' })
    await Promise.all([retryOne, retryTwo])
    const states = await runPromise
    expect(states[0].status).toBe('completed')
    expect(states[0].s3Key).toBe('key-a')
  })

  it('uses the fallback error message for non-Error failures', async () => {
    installUploadMock()
    const emitted: FileUploadState[][] = []
    const batch = new UploadBatch({
      files: [makeFile('a.pdf')],
      taskFolder: 'task-1',
      onChange: (states) => emitted.push(states),
    })
    const runPromise = batch.run()

    attemptsFor('a.pdf')[0].reject('plain failure')
    await flush()
    expect(emitted[emitted.length - 1][0].status).toBe('error')
    expect(emitted[emitted.length - 1][0].errorMessage).toBe('Upload failed')

    await batch.skip(0)
    await runPromise
  })
})

// ---------------------------------------------------------------------------
// UploadBatch skip
// ---------------------------------------------------------------------------

describe('UploadBatch skip', () => {
  it('deletes the uploaded object when skipping a failed file', async () => {
    installUploadMock()
    const files = [makeFile('a.pdf')]
    const batch = new UploadBatch({ files, taskFolder: 'task-1', onChange: vi.fn() })
    const runPromise = batch.run()

    uploadCalls[0].onUploaded?.('partial-key')
    attemptsFor('a.pdf')[0].reject(new Error('confirm failed'))
    await flush()

    await batch.skip(0)
    const states = await runPromise
    expect(mockDeletePresignedKey).toHaveBeenCalledWith('partial-key')
    expect(states[0].status).toBe('skipped')
    expect(states[0].s3Key).toBeUndefined()
    expect(states[0].errorMessage).toBeUndefined()
  })

  it('continues skipping when deleting the uploaded object fails', async () => {
    installUploadMock()
    mockDeletePresignedKey.mockRejectedValueOnce(new Error('S3 down'))
    const batch = new UploadBatch({
      files: [makeFile('a.pdf')],
      taskFolder: 'task-1',
      onChange: vi.fn(),
    })
    const runPromise = batch.run()

    uploadCalls[0].onUploaded?.('partial-key')
    attemptsFor('a.pdf')[0].reject(new Error('confirm failed'))
    await flush()

    await batch.skip(0)
    const states = await runPromise
    expect(states[0].status).toBe('skipped')
  })

  it('skipFailed waits for a still-uploading file to finish before resolving', async () => {
    installUploadMock()
    const emitted: FileUploadState[][] = []
    const batch = new UploadBatch({
      files: [makeFile('a.pdf'), makeFile('b.pdf')],
      taskFolder: 'task-1',
      onChange: (states) => emitted.push(states),
    })
    let settled = false
    const runPromise = batch.run()
    void runPromise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )

    attemptsFor('a.pdf')[0].reject(new Error('A failed'))
    await flush()

    await batch.skipFailed()
    expect(emitted[emitted.length - 1].map((s) => s.status)).toEqual(['skipped', 'uploading'])
    await flush()
    expect(settled).toBe(false)

    attemptsFor('b.pdf')[0].resolve({ s3Key: 'key-b' })
    const states = await runPromise
    expect(states.map((s) => s.status)).toEqual(['skipped', 'completed'])
    expect(states[1].s3Key).toBe('key-b')
  })
})

// ---------------------------------------------------------------------------
// UploadBatch cancellation
// ---------------------------------------------------------------------------

describe('UploadBatch cancellation', () => {
  it('rejects with cancelled when deletionSignal aborts and stops calling onChange', async () => {
    installUploadMock()
    const deletion = new AbortController()
    const emitted: FileUploadState[][] = []
    const batch = new UploadBatch({
      files: [makeFile('a.pdf')],
      taskFolder: 'task-1',
      onChange: (states) => emitted.push(states),
      deletionSignal: deletion.signal,
    })
    const runPromise = batch.run()
    const emitCount = emitted.length

    deletion.abort()
    const error = await runPromise.catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('cancelled')

    uploadCalls[0].onUploaded?.('late-key')
    attemptsFor('a.pdf')[0].reject(new Error('Upload cancelled'))
    await flush()
    expect(emitted).toHaveLength(emitCount)
  })

  it('rejects with cancelled when cardSignal aborts while failed files remain', async () => {
    installUploadMock()
    const card = new AbortController()
    const emitted: FileUploadState[][] = []
    const batch = new UploadBatch({
      files: [makeFile('a.pdf')],
      taskFolder: 'task-1',
      onChange: (states) => emitted.push(states),
      cardSignal: card.signal,
    })
    const runPromise = batch.run()

    attemptsFor('a.pdf')[0].reject(new Error('A failed'))
    await flush()
    const emitCount = emitted.length

    card.abort()
    const error = await runPromise.catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('cancelled')
    expect(emitted).toHaveLength(emitCount)
  })

  it('waits for an in-flight transfer before rejecting on cardSignal abort', async () => {
    installUploadMock()
    const card = new AbortController()
    const batch = new UploadBatch({
      files: [makeFile('a.pdf')],
      taskFolder: 'task-1',
      onChange: vi.fn(),
      cardSignal: card.signal,
    })
    let settled = false
    const runPromise = batch.run()
    void runPromise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )

    card.abort()
    await flush()
    expect(settled).toBe(false)

    attemptsFor('a.pdf')[0].reject(new Error('A failed'))
    const error = await runPromise.catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('cancelled')
  })

  it('resolves normally when cardSignal aborts while every file succeeds', async () => {
    installUploadMock()
    const card = new AbortController()
    const batch = new UploadBatch({
      files: [makeFile('a.pdf'), makeFile('b.pdf')],
      taskFolder: 'task-1',
      onChange: vi.fn(),
      cardSignal: card.signal,
    })
    const runPromise = batch.run()

    card.abort()
    attemptsFor('a.pdf')[0].resolve({ s3Key: 'key-a' })
    attemptsFor('b.pdf')[0].resolve({ s3Key: 'key-b' })
    const states = await runPromise
    expect(states.map((s) => s.status)).toEqual(['completed', 'completed'])
  })
})

// ---------------------------------------------------------------------------
// startUploadBatch / findUploadBatch
// ---------------------------------------------------------------------------

describe('startUploadBatch / findUploadBatch', () => {
  it('registers a batch per stage and removes it after run resolves', async () => {
    installUploadMock()
    const promise = startUploadBatch('gen-register-1', 'slides', {
      files: [makeFile('a.pdf')],
      taskFolder: 'task-1',
      onChange: vi.fn(),
    })
    expect(findUploadBatch('gen-register-1', 'slides')).toBeInstanceOf(UploadBatch)
    expect(findUploadBatch('gen-register-1', 'recording')).toBeUndefined()

    attemptsFor('a.pdf')[0].resolve({ s3Key: 'key-a' })
    await promise
    await flush()
    expect(findUploadBatch('gen-register-1', 'slides')).toBeUndefined()
  })

  it('removes the batch after run rejects', async () => {
    installUploadMock()
    const deletion = new AbortController()
    const promise = startUploadBatch('gen-register-2', 'recording', {
      files: [makeFile('a.pdf')],
      taskFolder: 'task-1',
      onChange: vi.fn(),
      deletionSignal: deletion.signal,
    })
    expect(findUploadBatch('gen-register-2', 'recording')).toBeInstanceOf(UploadBatch)

    deletion.abort()
    await promise.catch(() => undefined)
    await flush()
    expect(findUploadBatch('gen-register-2', 'recording')).toBeUndefined()
  })
})
