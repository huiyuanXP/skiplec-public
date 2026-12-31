import { createLocaleI18n } from '@/test/localeI18n'
import { GenerationRegistry } from './generationRegistry'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiService, type OutlineDoc, type StreamingNoteMessage } from '../../services/api'
import { ApiError } from '../../services/api/client'
import type { GeneratingNote } from '../../types'
import {
  retryOutlineReviewForGeneratingNote,
  runNoteStreamingForGeneratingNote,
  type StreamingDeps,
} from './noteGenerationStreaming'
import { setReviewOutlinePreference } from './outlineReviewPreference'
import {
  loadOutlineReviewDraft,
  saveOutlineReviewDraft,
} from './outlineReviewDraft'
import { STREAMING_FLUSH_INTERVAL, type StreamingAccumulator } from './types'

vi.mock('../../services/api', () => ({
  apiService: {
    generateNoteStream: vi.fn(),
    submitOutlineReview: vi.fn(),
    retryOutlineReview: vi.fn(),
    getTaskStatus: vi.fn(),
    getOutlineReview: vi.fn(),
    getMarkdownContent: vi.fn(),
    renameNote: vi.fn(),
  },
}))
vi.mock('../../services/cacheService', () => ({ clearCacheByPattern: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../lib/analytics', () => ({ trackNoteGenerationCompleted: vi.fn(), trackNoteGenerationFailed: vi.fn() }))
vi.mock('../../lib/errors', () => ({ captureError: vi.fn((e: Error) => e.message) }))

function setup() {
  let notes: GeneratingNote[] = [
    {
      id: 'gen',
      taskId: '',
      taskFolder: 'folder',
      title: 'Lecture',
      content: '',
      status: 'generating',
      createdAt: new Date(),
      stages: [{ name: 'note', label: 'Note', status: 'pending', progress: 0 }],
    },
  ]
  const accumulators = new Map<string, StreamingAccumulator>()
  const setGeneratingNotes: StreamingDeps['setGeneratingNotes'] = (update) => {
    notes = typeof update === 'function' ? update(notes) : update
  }
  const deps: StreamingDeps = {
    setGeneratingNotes,
    setSelectedGeneratingNoteId: vi.fn(),
    generationTasks: new GenerationRegistry(),
    streamingAccumulatorsRef: { current: accumulators },
    flushStreamingContent: (id) => {
      const acc = accumulators.get(id)
      if (!acc) return
      setGeneratingNotes((prev) => prev.map((n) => (n.id === id ? { ...n, content: acc.content } : n)))
      acc.lastFlush = Date.now()
    },
    notifySuccess: vi.fn(),
    notifyError: vi.fn(),
    t: (key) => key,
    provider: 'apiproxy',
    refreshBalance: vi.fn().mockResolvedValue(undefined),
  }
  // The reader is on this card unless a test moves them away.
  deps.generationTasks.watch('gen')
  return { deps, note: () => notes[0] }
}

let emit: (msg: StreamingNoteMessage) => void
let finishStream: () => void

beforeEach(() => {
  vi.useFakeTimers()
  vi.mocked(apiService.generateNoteStream).mockImplementation(
    (_folder, _model, _lang, _provider, onChunk) =>
      new Promise((resolve) => {
        emit = onChunk
        finishStream = () => resolve({ taskId: 't', taskFolder: 'folder' })
      }),
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function start(deps: StreamingDeps, autoRename = false) {
  const fetchNotes = vi.fn().mockResolvedValue(undefined)
  const setSelectedNoteId = vi.fn()
  const run = runNoteStreamingForGeneratingNote(
    'gen', 'folder', 'model', 'zh', fetchNotes, setSelectedNoteId, deps, autoRename,
  )
  return { run, fetchNotes, setSelectedNoteId }
}

const outline: StreamingNoteMessage = {
  type: 'outline',
  lecture_title: 'Linear Algebra',
  chapters: [
    { id: 1, title: 'Vectors', summary: 'basics', max_chars: 3000 },
    { id: 2, title: 'Matrices', summary: 'ops', max_chars: 2000 },
  ],
}

describe('runNoteStreamingForGeneratingNote chaptered mode', () => {
  it('passes the raw stream failure to the notification and the stage', async () => {
    const { deps, note } = setup()
    deps.t = createLocaleI18n('zh').t
    const { run } = start(deps)
    const message = "Agent Provider 'codex' rejected its local login: not logged in"
    emit({ type: 'error', message })
    finishStream()
    await run
    expect(deps.notifyError).toHaveBeenCalledOnce()
    expect(deps.notifyError).toHaveBeenCalledWith('任务失败', message)
    expect(note().stages?.[0].errorMessage).toBe(message)
  })

  it('shows the outline immediately with every chapter generating and empty', () => {
    const { deps, note } = setup()
    start(deps)
    emit({ type: 'start', task_id: 'task-1' })
    emit(outline)

    expect(note().chapterStream).toEqual({
      lectureTitle: 'Linear Algebra',
      stage: null,
      chapters: [
        {
          id: 1,
          title: 'Vectors',
          summary: 'basics',
          maxChars: 3000,
          text: '',
          chars: 0,
          status: 'generating',
          rewriteRounds: 0,
        },
        {
          id: 2,
          title: 'Matrices',
          summary: 'ops',
          maxChars: 2000,
          text: '',
          chars: 0,
          status: 'generating',
          rewriteRounds: 0,
        },
      ],
    })
  })

  it('replaces each chapter with its latest snapshot, including shrinking rewrites, on the flush throttle', () => {
    const { deps, note } = setup()
    start(deps)
    emit(outline)
    vi.advanceTimersByTime(STREAMING_FLUSH_INTERVAL)

    emit({ type: 'chapter_text', chapter_id: 1, text: 'Vec', chars: 3 })
    emit({ type: 'chapter_text', chapter_id: 2, text: 'Mat', chars: 3 })
    emit({ type: 'chapter_text', chapter_id: 1, text: 'Vectors are long', chars: 16 })
    vi.advanceTimersByTime(STREAMING_FLUSH_INTERVAL)

    const initial = note().chapterStream!.chapters
    let c1 = initial[0]
    const c2 = initial[1]
    expect([c1.text, c1.chars, c2.text, c2.chars]).toEqual(['Vectors are long', 16, 'Mat', 3])
    expect(note().stages![0].charCount).toBe(19)

    emit({ type: 'chapter_text', chapter_id: 1, text: 'Vectors', chars: 7 })
    vi.advanceTimersByTime(STREAMING_FLUSH_INTERVAL)
    ;[c1] = note().chapterStream!.chapters
    expect([c1.text, c1.chars]).toEqual(['Vectors', 7])
  })

  it('marks chapter completion and fallback, records the post-chapter stage, then saves the final note', async () => {
    const { deps, note } = setup()
    const { run, fetchNotes, setSelectedNoteId } = start(deps)
    emit(outline)
    emit({ type: 'chapter_text', chapter_id: 1, text: 'Vectors', chars: 7 })
    emit({ type: 'chapter_done', chapter_id: 1, status: 'done', chars: 7, rewrite_rounds: 1 })
    emit({ type: 'chapter_done', chapter_id: 2, status: 'fallback', chars: 0, rewrite_rounds: 2 })

    const [c1, c2] = note().chapterStream!.chapters
    expect([c1.status, c1.chars, c1.rewriteRounds]).toEqual(['done', 7, 1])
    expect([c2.status, c2.rewriteRounds]).toEqual(['fallback', 2])

    emit({ type: 'stage', stage: 'merge' })
    expect(note().chapterStream!.stage).toBe('merge')

    emit({ type: 'done', task_id: 'task-1', note_path: 'note.md', final_content: '# Linear Algebra\n\n## Vectors' })
    expect(note().status).toBe('completed')
    expect(note().content).toBe('# Linear Algebra\n\n## Vectors')
    finishStream()
    await run
    await vi.runAllTimersAsync()
    expect(fetchNotes).toHaveBeenCalledWith()
    expect(setSelectedNoteId).toHaveBeenCalledWith('folder')
  })

  it('leaves the selection to a reader who moved to another note before it finished', async () => {
    const { deps } = setup()
    const { run, fetchNotes, setSelectedNoteId } = start(deps)
    deps.generationTasks.watch(null)
    emit({ type: 'done', task_id: 'task-1', note_path: 'note.md', final_content: '# Linear Algebra' })
    finishStream()
    await run
    await vi.runAllTimersAsync()
    expect(fetchNotes).toHaveBeenCalledWith()
    expect(setSelectedNoteId).not.toHaveBeenCalled()
    expect(deps.setSelectedGeneratingNoteId).not.toHaveBeenCalled()
  })

  it('says the edits were kept instead of reporting success when the server kept the current note', async () => {
    const { deps, note } = setup()
    const { run } = start(deps)
    emit({ type: 'done', task_id: 'task-1', note_path: 'note.md', final_content: '# Edited', kept_current: true })
    expect(note().content).toBe('# Edited')
    finishStream()
    await run
    await vi.runAllTimersAsync()

    expect(deps.notifySuccess).toHaveBeenCalledOnce()
    expect(deps.notifySuccess).toHaveBeenCalledWith(
      'Your edits were kept',
      'You edited this note while it was being generated, so your text stays. Open version history to view or use the generated version.',
    )
  })

  it('reports success when the generated note became the current text', async () => {
    const { deps } = setup()
    const { run } = start(deps)
    emit({ type: 'done', task_id: 'task-1', note_path: 'note.md', final_content: '# Linear Algebra' })
    finishStream()
    await run
    await vi.runAllTimersAsync()

    expect(deps.notifySuccess).toHaveBeenCalledOnce()
    expect(deps.notifySuccess).toHaveBeenCalledWith('Success', 'Note generated successfully')
  })

  it('keeps single-mode content streaming without chapter state', () => {
    const { deps, note } = setup()
    start(deps)
    emit({ type: 'content', content: 'Hello ' })
    emit({ type: 'content', content: 'world' })
    vi.advanceTimersByTime(STREAMING_FLUSH_INTERVAL)

    expect(note().content).toBe('Hello world')
    expect(note().stages![0].charCount).toBe(11)
    expect(note().chapterStream).toBeUndefined()
  })
})

describe('runNoteStreamingForGeneratingNote stream interruption', () => {
  function interruptible() {
    let emitChunk: (msg: StreamingNoteMessage) => void = () => undefined
    let dropStream = () => undefined
    vi.mocked(apiService.generateNoteStream).mockImplementation(
      (_folder, _model, _lang, _provider, onChunk, onError) =>
        new Promise((_resolve, reject) => {
          emitChunk = onChunk
          if (onError) {
            dropStream = () => {
              const error = new TypeError('Failed to fetch')
              onError(error)
              reject(error)
            }
          }
        }),
    )
    return {
      emit: (msg: StreamingNoteMessage) => emitChunk(msg),
      drop: () => dropStream(),
    }
  }

  it('polls the task without a second stream or an error when the network drops after start', async () => {
    const { deps, note } = setup()
    const stream = interruptible()
    const { run, fetchNotes, setSelectedNoteId } = start(deps)
    stream.emit({ type: 'start', task_id: 'task-1' })
    stream.emit(outline)
    stream.emit({ type: 'chapter_text', chapter_id: 1, text: 'Vectors', chars: 7 })
    vi.advanceTimersByTime(STREAMING_FLUSH_INTERVAL)
    expect(note().chapterStream).toBeDefined()

    vi.mocked(apiService.getTaskStatus)
      .mockResolvedValueOnce({
        task_id: 'task-1', status: 'processing', progress: 45, current_step: 'chapters', result: null,
      } as never)
      .mockResolvedValueOnce({
        task_id: 'task-1', status: 'completed', progress: 100, short_id: 'folder', result: null,
      } as never)

    stream.drop()
    await vi.advanceTimersByTimeAsync(100)

    expect(deps.streamingAccumulatorsRef.current.has('gen')).toBe(false)
    expect(note().chapterStream).toBeDefined()
    expect(note().status).toBe('generating')
    expect(deps.notifyError).not.toHaveBeenCalled()
    expect(apiService.generateNoteStream).toHaveBeenCalledTimes(1)
    expect(apiService.getTaskStatus).toHaveBeenCalledWith('task-1', expect.any(AbortSignal))

    await vi.advanceTimersByTimeAsync(11000)
    await run

    expect(fetchNotes).toHaveBeenCalledWith()
    expect(setSelectedNoteId).toHaveBeenCalledWith('folder')
    expect(deps.notifyError).not.toHaveBeenCalled()
    expect(apiService.generateNoteStream).toHaveBeenCalledTimes(1)
  })

  it.each([
    'Failed to fetch',
    'NetworkError when attempting to fetch resource.',
    'Load failed',
  ])('keeps following the task through a 60s outage after the stream drops (%s)', async (message) => {
    const { deps, note } = setup()
    const stream = interruptible()
    const snapshots: Array<{ status: string; stageStatus?: string }> = []
    const applyUpdate = deps.setGeneratingNotes
    deps.setGeneratingNotes = (update) => {
      applyUpdate(update)
      const current = note()
      snapshots.push({
        status: current?.status ?? 'removed',
        stageStatus: current?.stages?.[0]?.status,
      })
    }
    const { run, fetchNotes, setSelectedNoteId } = start(deps)
    let recovered = false
    vi.mocked(apiService.getTaskStatus).mockImplementation(async () => {
      if (!recovered) throw new TypeError(message)
      return {
        task_id: 'task-1', status: 'completed', progress: 100, short_id: 'folder', result: null,
      } as never
    })

    stream.emit({ type: 'start', task_id: 'task-1' })
    stream.drop()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(deps.notifyError).not.toHaveBeenCalled()
    expect(snapshots.map((snapshot) => snapshot.status)).not.toContain('error')
    expect(snapshots.map((snapshot) => snapshot.stageStatus)).not.toContain('error')
    expect(note().status).toBe('generating')
    expect(note().stages?.[0]).toMatchObject({ status: 'processing', currentStep: 'reconnecting' })
    expect(apiService.generateNoteStream).toHaveBeenCalledTimes(1)

    recovered = true
    await vi.advanceTimersByTimeAsync(11_000)
    await run

    expect(snapshots.some((snapshot) => snapshot.stageStatus === 'completed')).toBe(true)
    expect(fetchNotes).toHaveBeenCalledWith()
    expect(setSelectedNoteId).toHaveBeenCalledWith('folder')
    expect(deps.notifyError).not.toHaveBeenCalled()
    expect(apiService.generateNoteStream).toHaveBeenCalledTimes(1)
    expect(vi.mocked(apiService.getTaskStatus).mock.calls.length).toBeGreaterThan(4)
  })

  it('says the edits were kept when the followed task finished with kept_current', async () => {
    const { deps } = setup()
    const stream = interruptible()
    const { run, fetchNotes, setSelectedNoteId } = start(deps)
    stream.emit({ type: 'start', task_id: 'task-1' })
    vi.mocked(apiService.getTaskStatus).mockResolvedValue({
      task_id: 'task-1', status: 'completed', progress: 100, short_id: 'folder', result: { kept_current: true },
    } as never)

    stream.drop()
    await vi.advanceTimersByTimeAsync(100)
    await run

    expect(fetchNotes).toHaveBeenCalledWith()
    expect(setSelectedNoteId).toHaveBeenCalledWith('folder')
    expect(deps.notifySuccess).toHaveBeenCalledOnce()
    expect(deps.notifySuccess).toHaveBeenCalledWith(
      'Your edits were kept',
      'You edited this note while it was being generated, so your text stays. Open version history to view or use the generated version.',
    )
    expect(deps.notifyError).not.toHaveBeenCalled()
  })

  it('polls the task when the stream closes without a terminal message', async () => {
    const { deps } = setup()
    const { run, fetchNotes, setSelectedNoteId } = start(deps, true)
    vi.mocked(apiService.getMarkdownContent).mockResolvedValue('# Linear Algebra\n\n## Vectors')
    vi.mocked(apiService.getTaskStatus).mockResolvedValueOnce({
      task_id: 'task-1', status: 'completed', progress: 100, short_id: 'folder', result: null,
    } as never)
    emit({ type: 'start', task_id: 'task-1' })
    finishStream()
    await run

    expect(apiService.getTaskStatus).toHaveBeenCalledWith('task-1', expect.any(AbortSignal))
    expect(apiService.getMarkdownContent).toHaveBeenCalledWith('folder', 'note.md')
    expect(apiService.renameNote).toHaveBeenCalledWith('folder', 'Linear Algebra')
    expect(fetchNotes).toHaveBeenCalledWith()
    expect(setSelectedNoteId).toHaveBeenCalledWith('folder')
    expect(deps.notifyError).not.toHaveBeenCalled()
  })

  it('keeps a server error message as a failure after start', async () => {
    const { deps, note } = setup()
    const { run } = start(deps)
    emit({ type: 'start', task_id: 'task-1' })
    emit({ type: 'error', message: 'Chapter failed' })
    finishStream()
    await run

    expect(note().status).toBe('error')
    expect(note().stages?.[0]).toMatchObject({ status: 'error', errorMessage: 'Chapter failed' })
    expect(deps.notifyError).toHaveBeenCalledWith('Task failed', 'Chapter failed')
    expect(apiService.getTaskStatus).not.toHaveBeenCalled()
    expect(apiService.generateNoteStream).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['an HTTP error', new ApiError('Insufficient balance', 402, 'Payment Required'), 'Insufficient balance'],
    ['a network drop', new TypeError('Failed to fetch'), 'Failed to fetch'],
  ])('keeps the existing failure for %s before start', async (_label, error, message) => {
    const { deps, note } = setup()
    vi.mocked(apiService.generateNoteStream).mockRejectedValueOnce(error)
    await start(deps).run

    expect(note().status).toBe('error')
    expect(note().errorMessage).toBe(message)
    expect(apiService.getTaskStatus).not.toHaveBeenCalled()
  })

  it('stops polling when the card is deleted during the follow-up', async () => {
    const { deps, note } = setup()
    const stream = interruptible()
    const { run } = start(deps)
    vi.mocked(apiService.getTaskStatus).mockResolvedValue({
      task_id: 'task-1', status: 'processing', progress: 45, result: null,
    } as never)
    stream.emit({ type: 'start', task_id: 'task-1' })
    stream.drop()
    await vi.advanceTimersByTimeAsync(100)
    expect(apiService.getTaskStatus).toHaveBeenCalledTimes(1)

    deps.generationTasks.cancel('gen')
    await run
    await vi.advanceTimersByTimeAsync(60000)

    expect(apiService.getTaskStatus).toHaveBeenCalledTimes(1)
    expect(note().status).not.toBe('error')
    expect(deps.notifyError).not.toHaveBeenCalled()
  })
})

describe('runNoteStreamingForGeneratingNote deletion in flight', () => {
  it('drops chunks and errors received during a successful deletion', async () => {
    const { deps, note } = setup()
    const deletion = deferred<void>()
    const running = deps.generationTasks.runDeletion('gen', () => deletion.promise)
    const { run } = start(deps)

    emit({ type: 'content', content: 'Hello' })
    emit({ type: 'error', message: 'Task was cancelled' })
    await vi.advanceTimersByTimeAsync(0)
    expect(note().content).toBe('')
    expect(note().status).toBe('generating')
    expect(note().stages?.[0]).toMatchObject({ status: 'processing' })

    deletion.resolve()
    await running
    finishStream()
    await run

    expect(note().content).toBe('')
    expect(note().status).toBe('generating')
    expect(note().stages?.[0]).toMatchObject({ status: 'processing' })
    expect(deps.notifyError).not.toHaveBeenCalled()
  })

  it('applies chunks and errors received during a failed deletion in order', async () => {
    const { deps, note } = setup()
    const deletion = deferred<void>()
    deps.generationTasks.runDeletion('gen', () => deletion.promise).catch(() => undefined)
    const { run } = start(deps)

    emit({ type: 'content', content: 'Hello' })
    emit({ type: 'error', message: 'Chapter failed' })
    await vi.advanceTimersByTimeAsync(0)
    expect(note().content).toBe('')
    expect(note().status).toBe('generating')
    expect(deps.notifyError).not.toHaveBeenCalled()

    deletion.reject(new Error('delete failed'))
    await vi.advanceTimersByTimeAsync(0)
    expect(note().content).toBe('Hello')
    expect(note().status).toBe('error')
    expect(note().stages?.[0]).toMatchObject({ status: 'error', errorMessage: 'Chapter failed' })
    expect(deps.notifyError).toHaveBeenCalledOnce()
    expect(deps.notifyError).toHaveBeenCalledWith('Task failed', 'Chapter failed')

    finishStream()
    await run
  })

  it('completes once with no follow-up poll when done arrived during a failed deletion', async () => {
    const { deps, note } = setup()
    const deletion = deferred<void>()
    deps.generationTasks.runDeletion('gen', () => deletion.promise).catch(() => undefined)
    const { run, fetchNotes, setSelectedNoteId } = start(deps)

    emit({ type: 'start', task_id: 'task-1' })
    emit({ type: 'done', task_id: 'task-1', note_path: 'note.md', final_content: '# Linear Algebra' })
    finishStream()
    await vi.advanceTimersByTimeAsync(0)
    expect(note().status).toBe('generating')
    expect(fetchNotes).not.toHaveBeenCalled()

    deletion.reject(new Error('delete failed'))
    await run
    await vi.advanceTimersByTimeAsync(0)

    expect(note().status).toBe('completed')
    expect(fetchNotes).toHaveBeenCalledOnce()
    expect(setSelectedNoteId).toHaveBeenCalledWith('folder')
    expect(deps.notifySuccess).toHaveBeenCalledOnce()
    expect(apiService.getTaskStatus).not.toHaveBeenCalled()
    await vi.runAllTimersAsync()
  })

  it.each([true, false])(
    'judges a rejected stream by the deletion outcome (deletion succeeds: %s)',
    async (deletionSucceeds) => {
      const { deps, note } = setup()
      const deletion = deferred<void>()
      deps.generationTasks.runDeletion('gen', () => deletion.promise).catch(() => undefined)
      vi.mocked(apiService.generateNoteStream).mockImplementationOnce((_f, _m, _l, _p, _onChunk, onError) => {
        const error = new TypeError('Failed to fetch')
        onError?.(error)
        return Promise.reject(error)
      })
      const { run } = start(deps)
      await vi.advanceTimersByTimeAsync(0)
      expect(note().status).toBe('generating')

      if (deletionSucceeds) deletion.resolve()
      else deletion.reject(new Error('delete failed'))
      await run

      if (deletionSucceeds) {
        expect(note().status).toBe('generating')
        expect(note().errorMessage).toBeUndefined()
        expect(deps.notifyError).not.toHaveBeenCalled()
      } else {
        expect(note().status).toBe('error')
        expect(note().errorMessage).toBe('Failed to fetch')
      }
    },
  )
})

const reviewDoc: OutlineDoc = {
  lecture_title: 'Linear Algebra',
  summary: '',
  glossary: [],
  chapters: [
    {
      id: 1,
      title: 'Vectors',
      summary: 'basics',
      slide_keys: ['a_001'],
      context_keys: [],
      time_range: null,
      max_chars: 3000,
      refers_to: [],
    },
  ],
  skipped_keys: [],
}

describe('runNoteStreamingForGeneratingNote outline review', () => {
  afterEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  it('asks the server to pause after the outline unless the user chose to generate directly', () => {
    const { deps } = setup()
    start(deps)
    expect(vi.mocked(apiService.generateNoteStream).mock.calls[0][6]).toEqual({ reviewOutline: true })

    setReviewOutlinePreference(false)
    start(deps)
    expect(vi.mocked(apiService.generateNoteStream).mock.calls[1][6]).toEqual({ reviewOutline: false })
  })

  it('waits for the user when the stream ends with the outline to review', async () => {
    const { deps, note } = setup()
    const { run, fetchNotes } = start(deps)
    emit({ type: 'start', task_id: 'task-1' })
    emit(outline)
    emit({
      type: 'outline_review',
      task_id: 'task-1',
      outline: reviewDoc,
      fallback: { reason: 'invalid_reply', split_by: 'pages' },
    })
    finishStream()
    await run

    expect(note().status).toBe('awaiting_review')
    expect(note().outlineReview).toEqual({
      taskId: 'task-1',
      outline: reviewDoc,
      fallback: { reason: 'invalid_reply', split_by: 'pages' },
    })
    expect(note().chapterStream).toBeUndefined()
    expect(deps.streamingAccumulatorsRef.current.has('gen')).toBe(false)
    expect(fetchNotes).not.toHaveBeenCalled()
  })

  it('resumes through the reviewed outline and then completes like a normal stream', async () => {
    const { deps, note } = setup()
    const edited = { ...reviewDoc, lecture_title: 'Edited' }
    let emitResume: (msg: StreamingNoteMessage) => void = () => undefined
    let finishResume: () => void = () => undefined
    vi.mocked(apiService.submitOutlineReview).mockImplementation(
      (_folder, _task, _outline, onChunk) =>
        new Promise((resolve) => {
          emitResume = onChunk
          finishResume = () => resolve({ taskId: 'task-1', taskFolder: 'folder' })
        }),
    )
    const fetchNotes = vi.fn().mockResolvedValue(undefined)
    const run = runNoteStreamingForGeneratingNote('gen', 'folder', 'model', 'zh', fetchNotes, vi.fn(), deps, true, {
      taskId: 'task-1',
      outline: edited,
    })

    expect(apiService.generateNoteStream).not.toHaveBeenCalled()
    expect(apiService.submitOutlineReview).toHaveBeenCalledWith(
      'folder',
      'task-1',
      edited,
      expect.any(Function),
      expect.any(Function),
      undefined,
    )
    expect(note().status).toBe('generating')
    expect(note().outlineReview).toBeUndefined()

    emitResume({ type: 'start', task_id: 'task-1' })
    emitResume({ ...outline, lecture_title: 'Edited' })
    expect(note().chapterStream?.lectureTitle).toBe('Edited')
    emitResume({ type: 'done', task_id: 'task-1', note_path: 'note.md', final_content: '# Edited' })
    expect(note().status).toBe('completed')
    finishResume()
    await run
    await vi.runAllTimersAsync()
    expect(fetchNotes).toHaveBeenCalled()
  })

  it('returns to the review with the server message when the outline is rejected', async () => {
    const { deps, note } = setup()
    vi.mocked(apiService.submitOutlineReview).mockImplementation(async (_f, _t, _o, _c, onError) => {
      const error = new ApiError('Chapter 1 needs a title', 422, 'Unprocessable')
      onError?.(error)
      throw error
    })

    await runNoteStreamingForGeneratingNote('gen', 'folder', 'model', 'zh', vi.fn(), vi.fn(), deps, true, {
      taskId: 'task-1',
      outline: reviewDoc,
      fallback: { reason: 'no_usable_chapters', split_by: 'pages' },
      revision: 2,
    })

    expect(note().status).toBe('awaiting_review')
    expect(note().outlineReview).toEqual({
      taskId: 'task-1',
      outline: reviewDoc,
      fallback: { reason: 'no_usable_chapters', split_by: 'pages' },
      revision: 2,
      error: 'Chapter 1 needs a title',
    })
  })

  it.each([
    [402, 'Insufficient balance'],
    [409, 'This note generation is not waiting for outline review'],
    [503, 'Failed to save the reviewed outline. Please try again.'],
  ])('returns to the review with edits when submission fails with %i', async (statusCode, message) => {
    const { deps, note } = setup()
    const edited = { ...reviewDoc, lecture_title: 'My edits' }
    vi.mocked(apiService.submitOutlineReview).mockImplementation(async (_f, _t, _o, _c, onError) => {
      const error = new ApiError(message, statusCode, 'Request failed')
      onError?.(error)
      throw error
    })

    await runNoteStreamingForGeneratingNote('gen', 'folder', 'model', 'zh', vi.fn(), vi.fn(), deps, true, {
      taskId: 'task-1',
      outline: edited,
      originalOutline: reviewDoc,
      draft: edited,
      fallback: { reason: 'no_usable_chapters', split_by: 'pages' },
      revision: 2,
    })

    expect(note().status).toBe('awaiting_review')
    expect(note().outlineReview).toEqual({
      taskId: 'task-1',
      outline: reviewDoc,
      draft: edited,
      fallback: { reason: 'no_usable_chapters', split_by: 'pages' },
      revision: 2,
      error: message,
    })
  })

  it('returns to the review with edits when the submit request loses the network', async () => {
    const { deps, note } = setup()
    const edited = { ...reviewDoc, lecture_title: 'My edits' }
    vi.mocked(apiService.submitOutlineReview).mockRejectedValue(new TypeError('Failed to fetch'))

    await runNoteStreamingForGeneratingNote('gen', 'folder', 'model', 'zh', vi.fn(), vi.fn(), deps, true, {
      taskId: 'task-1',
      outline: edited,
      originalOutline: reviewDoc,
      draft: edited,
    })

    expect(note().status).toBe('awaiting_review')
    expect(note().outlineReview).toMatchObject({
      taskId: 'task-1',
      outline: reviewDoc,
      draft: edited,
      error: 'Failed to fetch',
    })
  })

  it('clears the stored draft once the submit stream starts', async () => {
    const { deps } = setup()
    const edited = { ...reviewDoc, lecture_title: 'My edits' }
    saveOutlineReviewDraft('task-1', reviewDoc, edited)
    let emitResume: (msg: StreamingNoteMessage) => void = () => undefined
    let finishResume: () => void = () => undefined
    vi.mocked(apiService.submitOutlineReview).mockImplementation(
      (_folder, _task, _outline, onChunk) =>
        new Promise((resolve) => {
          emitResume = onChunk
          finishResume = () => resolve({ taskId: 'task-1', taskFolder: 'folder' })
        }),
    )
    const run = runNoteStreamingForGeneratingNote('gen', 'folder', 'model', 'zh', vi.fn(), vi.fn(), deps, true, {
      taskId: 'task-1',
      outline: edited,
      originalOutline: reviewDoc,
      draft: edited,
    })
    emitResume({ type: 'start', task_id: 'task-1' })
    expect(loadOutlineReviewDraft('task-1', reviewDoc)).toBeUndefined()
    emitResume({ type: 'done', task_id: 'task-1', note_path: 'note.md', final_content: '# Edited' })
    finishResume()
    await run
    await vi.runAllTimersAsync()
  })
})

it('keeps the selected provider for a namespaced regeneration model', async () => {
  const { deps } = setup()
  const run = runNoteStreamingForGeneratingNote('gen', 'folder', 'org/model', '', vi.fn(), vi.fn(), deps, true)
  expect(vi.mocked(apiService.generateNoteStream).mock.calls[0][3]).toBe('apiproxy')
  finishStream()
  await run
})
it('sends the explicit selection source and single mode and stores them for retries', async () => {
  const { deps, note } = setup()
  deps.setGeneratingNotes((prev) =>
    prev.map((n) => ({
      ...n,
      retryParams: { files: [], language: 'zh', model: 'old', provider: 'old', noteModel: 'old' },
    })),
  )
  const run = runNoteStreamingForGeneratingNote(
    'gen', 'folder', 'old', 'zh', vi.fn(), vi.fn(), deps, true,
    { model: 'gpt-5-codex', provider: 'agent:codex', mode: 'single' },
  )
  const call = vi.mocked(apiService.generateNoteStream).mock.calls[0]
  expect(call[1]).toBe('gpt-5-codex')
  expect(call[3]).toBe('agent:codex')
  expect(call[6]).toEqual({ reviewOutline: true, mode: 'single' })
  expect(note().retryParams).toMatchObject({
    model: 'gpt-5-codex',
    provider: 'agent:codex',
    noteModel: 'gpt-5-codex',
    mode: 'single',
  })
  expect(note().retryParams?.chapterModel).toBeUndefined()
  expect(note().retryParams?.chapterProvider).toBeUndefined()
  finishStream()
  await run
})

it('sends the Agent outline and API chapter writer source with chaptered mode', async () => {
  const { deps, note } = setup()
  deps.setGeneratingNotes((prev) =>
    prev.map((n) => ({
      ...n,
      retryParams: { files: [], language: 'zh', model: 'old', provider: 'old' },
    })),
  )
  const run = runNoteStreamingForGeneratingNote(
    'gen', 'folder', 'old', 'zh', vi.fn(), vi.fn(), deps, true,
    {
      model: 'gpt-5-codex',
      provider: 'agent:codex',
      mode: 'chaptered',
      chapterModel: 'gpt-4',
      chapterProvider: 'studio',
    },
  )
  const call = vi.mocked(apiService.generateNoteStream).mock.calls[0]
  expect(call[1]).toBe('gpt-5-codex')
  expect(call[3]).toBe('agent:codex')
  expect(call[6]).toEqual({
    reviewOutline: true,
    mode: 'chaptered',
    chapterModel: 'gpt-4',
    chapterProvider: 'studio',
  })
  expect(note().retryParams).toMatchObject({
    model: 'gpt-5-codex',
    provider: 'agent:codex',
    noteModel: 'gpt-5-codex',
    mode: 'chaptered',
    chapterModel: 'gpt-4',
    chapterProvider: 'studio',
  })
  finishStream()
  await run
})

it('clears the Agent mode and chapter source from retry parameters when a new stream uses an Endpoint', async () => {
  const { deps, note } = setup()
  deps.setGeneratingNotes((prev) =>
    prev.map((n) => ({
      ...n,
      retryParams: {
        files: [],
        language: 'zh',
        model: 'gpt-5-codex',
        provider: 'agent:codex',
        noteModel: 'gpt-5-codex',
        mode: 'chaptered',
        chapterModel: 'gpt-4',
        chapterProvider: 'studio',
      },
    })),
  )
  const run = runNoteStreamingForGeneratingNote(
    'gen', 'folder', 'gpt-4', 'zh', vi.fn(), vi.fn(), deps, true,
    { model: 'gpt-4', provider: 'studio' },
  )
  expect(note().retryParams).toMatchObject({ model: 'gpt-4', provider: 'studio', noteModel: 'gpt-4' })
  expect(note().retryParams).not.toHaveProperty('mode')
  expect(note().retryParams).not.toHaveProperty('chapterModel')
  expect(note().retryParams).not.toHaveProperty('chapterProvider')
  finishStream()
  await run
})

it('changes only the chapter writer when a model is chosen while reviewing an Agent outline', async () => {
  const { deps, note } = setup()
  deps.setGeneratingNotes((prev) =>
    prev.map((n) => ({
      ...n,
      retryParams: {
        files: [],
        language: 'zh',
        model: 'gpt-5-codex',
        provider: 'agent:codex',
        noteModel: 'gpt-5-codex',
        mode: 'chaptered',
        chapterModel: 'gpt-4',
        chapterProvider: 'studio',
      },
    })),
  )
  vi.mocked(apiService.submitOutlineReview).mockResolvedValue({ taskId: 'task-1', taskFolder: 'folder' })

  await runNoteStreamingForGeneratingNote('gen', 'folder', 'gpt-5-codex', 'zh', vi.fn(), vi.fn(), deps, true, {
    taskId: 'task-1',
    outline: reviewDoc,
    selection: { model: 'qwen', provider: 'backup' },
  })

  expect(note().retryParams).toMatchObject({
    model: 'gpt-5-codex',
    provider: 'agent:codex',
    noteModel: 'gpt-5-codex',
    mode: 'chaptered',
    chapterModel: 'qwen',
    chapterProvider: 'backup',
  })
  expect(apiService.submitOutlineReview).toHaveBeenCalledWith(
    'folder',
    'task-1',
    reviewDoc,
    expect.any(Function),
    expect.any(Function),
    { model: 'qwen', provider: 'backup' },
  )
})


describe('retryOutlineReviewForGeneratingNote', () => {
  afterEach(() => sessionStorage.clear())
  const fallback = { reason: 'invalid_reply' as const, split_by: 'pages' as const }

  function setupReview(noteFallback: typeof fallback | null = fallback) {
    const { deps, note } = setup()
    deps.setGeneratingNotes((prev) =>
      prev.map((n) => ({
        ...n,
        status: 'awaiting_review',
        outlineReview: { taskId: 'task-1', outline: reviewDoc, fallback: noteFallback, revision: 0 },
      })),
    )
    return { deps, note }
  }

  function controlledRetry() {
    let emitChunk: (msg: StreamingNoteMessage) => void = () => undefined
    let onError: ((error: Error) => void) | undefined
    let settle: { resolve: () => void; reject: (error: Error) => void } = {
      resolve: () => undefined,
      reject: () => undefined,
    }
    vi.mocked(apiService.retryOutlineReview).mockImplementation((_folder, _task, onChunk, fail) => {
      emitChunk = onChunk
      onError = fail
      return new Promise((resolve, reject) => {
        settle = { resolve: () => resolve({ taskId: 'task-1', taskFolder: 'folder' }), reject }
      })
    })
    return {
      send: (msg: StreamingNoteMessage) => emitChunk(msg),
      fail: (error: Error) => onError?.(error),
      resolve: () => settle.resolve(),
      reject: (error: Error) => settle.reject(error),
    }
  }

  it('replaces the outline, clears the fallback and bumps the revision on success', async () => {
    const { deps, note } = setupReview()
    const stream = controlledRetry()
    const run = retryOutlineReviewForGeneratingNote('gen', 'folder', 'task-1', deps)

    expect(apiService.retryOutlineReview).toHaveBeenCalledWith(
      'folder',
      'task-1',
      expect.any(Function),
      expect.any(Function),
      undefined,
    )
    expect(note().outlineReview).toMatchObject({ retrying: true, retryError: undefined, retryErrorCode: undefined })

    const fresh = { ...reviewDoc, lecture_title: 'Fresh outline' }
    stream.send({ type: 'outline_review', task_id: 'task-1', outline: fresh, fallback: null })
    stream.resolve()
    await run

    expect(note().status).toBe('awaiting_review')
    expect(note().outlineReview).toMatchObject({
      taskId: 'task-1',
      outline: fresh,
      fallback: null,
      revision: 1,
      retrying: false,
    })
    expect(note().outlineReview?.retryError).toBeUndefined()
  })

  it('keeps the outline and edits when the model falls back again', async () => {
    const { deps, note } = setupReview()
    const stream = controlledRetry()
    const run = retryOutlineReviewForGeneratingNote('gen', 'folder', 'task-1', deps)

    stream.send({
      type: 'error',
      message: 'The model still could not produce a usable outline; the current outline is kept.',
      code: 'outline_fallback',
    })
    stream.resolve()
    await run

    expect(note().status).toBe('awaiting_review')
    expect(note().outlineReview).toMatchObject({
      outline: reviewDoc,
      fallback,
      revision: 0,
      retrying: false,
      retryErrorCode: 'outline_fallback',
    })
    expect(note().outlineReview?.retryError).toBe(
      'The model still could not produce a usable outline; the current outline is kept.',
    )
  })

  it('formats a provider configuration failure and keeps the outline', async () => {
    const { deps, note } = setupReview()
    const stream = controlledRetry()
    const run = retryOutlineReviewForGeneratingNote('gen', 'folder', 'task-1', deps)

    stream.send({
      type: 'error',
      message:
        'Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.',
    })
    stream.resolve()
    await run

    expect(note().outlineReview).toMatchObject({
      outline: reviewDoc,
      fallback,
      revision: 0,
      retrying: false,
      retryError:
        'Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.',
    })
  })

  it('treats a stream that ends without an outline as a failure and keeps the outline', async () => {
    const { deps, note } = setupReview()
    const stream = controlledRetry()
    const run = retryOutlineReviewForGeneratingNote('gen', 'folder', 'task-1', deps)
    stream.resolve()
    await run

    expect(note().outlineReview).toMatchObject({
      outline: reviewDoc,
      fallback,
      revision: 0,
      retrying: false,
      retryError: 'The model did not return an outline.',
    })
  })

  it('keeps the outline when the request itself rejects', async () => {
    const { deps, note } = setupReview()
    const stream = controlledRetry()
    const run = retryOutlineReviewForGeneratingNote('gen', 'folder', 'task-1', deps)
    stream.reject(new Error('network down'))
    await run

    expect(note().outlineReview).toMatchObject({
      outline: reviewDoc,
      fallback,
      revision: 0,
      retrying: false,
      retryError: 'network down',
    })
  })

  it('clears stored edits after a successful model retry', async () => {
    const { deps, note } = setupReview()
    const edited = { ...reviewDoc, lecture_title: 'My edits' }
    saveOutlineReviewDraft('task-1', reviewDoc, edited)
    deps.setGeneratingNotes((prev) =>
      prev.map((n) => (n.outlineReview ? { ...n, outlineReview: { ...n.outlineReview, draft: edited } } : n)),
    )
    const stream = controlledRetry()
    const run = retryOutlineReviewForGeneratingNote('gen', 'folder', 'task-1', deps)
    stream.send({ type: 'outline_review', task_id: 'task-1', outline: reviewDoc, fallback: null })
    stream.resolve()
    await run

    expect(note().outlineReview?.draft).toBeUndefined()
    expect(loadOutlineReviewDraft('task-1', reviewDoc)).toBeUndefined()
  })

  it('keeps raw known failures for rendering and clears the draft when the task closed', async () => {
    const { deps, note } = setupReview()
    const edited = { ...reviewDoc, lecture_title: 'My edits' }
    saveOutlineReviewDraft('task-1', reviewDoc, edited)
    const stream = controlledRetry()
    const run = retryOutlineReviewForGeneratingNote('gen', 'folder', 'task-1', deps)
    stream.send({ type: 'error', message: 'Failed to save the new outline.' })
    stream.resolve()
    await run
    expect(note().outlineReview).toMatchObject({
      retryError: 'Failed to save the new outline.',
    })
    expect(note().outlineReview?.retryErrorCode).toBeUndefined()
    expect(loadOutlineReviewDraft('task-1', reviewDoc)).toEqual(edited)

    const second = setupReview()
    saveOutlineReviewDraft('task-1', reviewDoc, edited)
    second.deps.setGeneratingNotes((prev) =>
      prev.map((n) => (n.outlineReview ? { ...n, outlineReview: { ...n.outlineReview, draft: edited } } : n)),
    )
    const closed = controlledRetry()
    const runClosed = retryOutlineReviewForGeneratingNote('gen', 'folder', 'task-1', second.deps)
    closed.reject(new ApiError('This note generation is not waiting for outline review', 409, 'Conflict'))
    await runClosed
    expect(second.note().outlineReview).toMatchObject({
      retryError: 'This note generation is not waiting for outline review',
      retryErrorCode: 'task_closed',
    })
    expect(second.note().outlineReview?.draft).toBeUndefined()
    expect(loadOutlineReviewDraft('task-1', reviewDoc)).toBeUndefined()
  })

  it('marks an SSE claim failure as closed and keeps the outline', async () => {
    const { deps, note } = setupReview()
    const stream = controlledRetry()
    const run = retryOutlineReviewForGeneratingNote('gen', 'folder', 'task-1', deps)
    stream.send({
      type: 'error',
      message: 'Task was already resumed, cancelled or deleted',
      code: 'task_closed',
    })
    stream.resolve()
    await run
    expect(note().outlineReview).toMatchObject({
      outline: reviewDoc,
      fallback,
      revision: 0,
      retryError: 'Task was already resumed, cancelled or deleted',
      retryErrorCode: 'task_closed',
    })
  })
})
