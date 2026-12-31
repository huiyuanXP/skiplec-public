import { createLocaleI18n } from '@/test/localeI18n'
import { GenerationRegistry } from './generationRegistry'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../services/api/client'
import { apiService } from '../../services/api'
import type { TaskStatus } from '../../services/api/types'
import { handleRetryStageFlow, type CreationFlowDeps } from './noteCreationFlows'
import { watchTaskWithStage } from './noteGenerationTaskPoller'
import { runNoteStreamingForGeneratingNote } from './noteGenerationStreaming'
import type { GeneratingNote } from '../../types'

vi.mock('../../services/api', () => ({ apiService: { retryTask: vi.fn(), getTaskStatus: vi.fn() } }))
vi.mock('./noteGenerationTaskPoller', () => ({ watchTaskWithStage: vi.fn() }))
vi.mock('./noteGenerationStreaming', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./noteGenerationStreaming')>()),
  runNoteStreamingForGeneratingNote: vi.fn(),
}))
vi.mock('../../lib/analytics', () => ({ trackNoteCreationStarted: vi.fn() }))

function setup(withRecording = false) {
  let notes: GeneratingNote[] = [
    {
      id: 'generation',
      taskId: 'slides-task',
      taskFolder: 'folder',
      title: 'Lecture',
      content: '',
      createdAt: new Date(),
      status: 'error',
      stages: [
        { name: 'slides', label: 'Slides', taskId: 'slides-task', status: 'error', progress: 0 },
        ...(withRecording
          ? [
              {
                name: 'recording' as const,
                label: 'Recording',
                taskId: 'recording-task',
                status: 'error' as const,
                progress: 0,
              },
            ]
          : []),
        { name: 'note', label: 'Note', status: 'pending', progress: 0 },
      ],
      retryParams: { files: [], language: 'en', model: 'parse-model', noteModel: 'note-model', provider: 'apiproxy' },
    },
  ]
  const updates: React.SetStateAction<GeneratingNote[]>[] = []
  const deps: CreationFlowDeps = {
    generatingNotes: notes,
    setGeneratingNotes: (update) => {
      updates.push(update)
    },
    setSelectedGeneratingNoteId: vi.fn(),
    clearRetrySelection: vi.fn(),
    generationTasks: new GenerationRegistry(),
    streamingAccumulatorsRef: { current: new Map() },
    flushStreamingContent: vi.fn(),
    notifySuccess: vi.fn(),
    notifyError: vi.fn(),
    t: (key) => key,
    refreshBalance: vi.fn().mockResolvedValue(undefined),
  }
  return {
    deps,
    flush: () => {
      for (const update of updates.splice(0)) notes = typeof update === 'function' ? update(notes) : update
      return notes
    },
  }
}

const flushTasks = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function taskStatus(status: string): TaskStatus {
  return {
    task_id: 'recording-task',
    status,
    progress: status === 'completed' ? 100 : 0,
    type: 'recording',
    created_at: '',
    updated_at: '',
    model: 'parse-model',
    original_filename: 'recording.mp3',
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(apiService.retryTask).mockImplementation(async (id) => ({ task_id: id, status: 'pending' }))
  vi.mocked(watchTaskWithStage).mockResolvedValue({ success: true, shortId: 'folder' })
  vi.mocked(apiService.getTaskStatus).mockResolvedValue(taskStatus('completed'))
})

describe('stage retry handoff', () => {
  it('passes the raw retry failure to the notification and the stage', async () => {
    const { deps, flush } = setup()
    deps.t = createLocaleI18n('zh').t
    const message = 'Not authenticated'
    vi.mocked(apiService.retryTask).mockRejectedValueOnce(new ApiError(message, 400, 'Bad Request'))
    await handleRetryStageFlow('generation', 'slides', deps)
    expect(deps.notifyError).toHaveBeenCalledOnce()
    expect(deps.notifyError).toHaveBeenCalledWith('重试失败', message)
    expect(flush()[0].stages?.[0].errorMessage).toBe(message)
  })

  it('translates the entire missing task ID message including the colon', async () => {
    const { deps } = setup()
    deps.t = createLocaleI18n('zh').t
    await handleRetryStageFlow('generation', 'recording', deps)
    expect(deps.notifyError).toHaveBeenCalledOnce()
    expect(deps.notifyError).toHaveBeenCalledWith('重试失败', '无法重试：未找到任务 ID')
  })

  it('retries parsing with the chosen provider and keeps the original provider for the note', async () => {
    const { deps } = setup()
    await handleRetryStageFlow('generation', 'slides', deps, { model: 'org/model', provider: 'mine' })
    expect(apiService.retryTask).toHaveBeenCalledWith('slides-task', 'org/model', 'mine')
    expect(vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0][6].provider).toBe('apiproxy')
  })

  it('starts the saved note model even when React defers every state updater', async () => {
    const { deps, flush } = setup()
    await handleRetryStageFlow('generation', 'slides', deps)
    expect(runNoteStreamingForGeneratingNote).toHaveBeenCalledTimes(1)
    expect(vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0].slice(0, 4)).toEqual([
      'generation',
      'folder',
      'note-model',
      'en',
    ])
    flush()
    expect(runNoteStreamingForGeneratingNote).toHaveBeenCalledTimes(1)
    expect(apiService.retryTask).toHaveBeenCalledWith('slides-task', 'parse-model', 'apiproxy')
  })

  it('does not generate notes while another parsing stage remains failed', async () => {
    const { deps } = setup(true)
    vi.mocked(apiService.getTaskStatus).mockResolvedValue(taskStatus('failed'))
    await handleRetryStageFlow('generation', 'slides', deps)
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
  })

  it('starts once when concurrent sibling retries complete against deferred React state', async () => {
    const { deps } = setup(true)
    await Promise.all([
      handleRetryStageFlow('generation', 'slides', deps),
      handleRetryStageFlow('generation', 'recording', deps),
    ])
    expect(runNoteStreamingForGeneratingNote).toHaveBeenCalledTimes(1)
  })

  it('retries note generation with its saved model by default', async () => {
    const { deps } = setup()
    await handleRetryStageFlow('generation', 'note', deps)
    expect(vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0][2]).toBe('note-model')
  })

  it('retries the parsing stage through its own model and provider, then generates with the note provider', async () => {
    const { deps } = setup()
    const note = deps.generatingNotes[0]
    note.retryParams = {
      files: [],
      language: 'en',
      model: 'parse-model',
      noteModel: 'note-model',
      provider: 'note-endpoint',
    }
    const slideStage = note.stages?.find((stage) => stage.name === 'slides')
    if (!slideStage) throw new Error('Missing slides stage')
    slideStage.selection = { model: 'parse-model', provider: 'parse-endpoint' }
    await handleRetryStageFlow('generation', 'slides', deps)
    expect(apiService.retryTask).toHaveBeenCalledWith('slides-task', 'parse-model', 'parse-endpoint')
    const call = vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0]
    expect(call[2]).toBe('note-model')
    expect(call[6].provider).toBe('note-endpoint')
  })

  it('does not restart generation after the folder was cancelled during retry', async () => {
    const { deps } = setup()
    vi.mocked(watchTaskWithStage).mockImplementation(async () => {
      deps.generationTasks.cancel('generation')
      return { success: true, shortId: 'folder' }
    })
    await handleRetryStageFlow('generation', 'slides', deps)
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
  })

  it('keeps partial parsing failures for user review instead of starting notes', async () => {
    const { deps, flush } = setup()
    vi.mocked(watchTaskWithStage).mockResolvedValue({
      success: true,
      shortId: 'folder',
      taskId: 'slides-task',
      failedImages: [{ filename: 'slide.png', page_key: '1', error: 'Parse failed' }],
    })
    await handleRetryStageFlow('generation', 'slides', deps)
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
    expect(flush()[0].status).toBe('partial_failure')
  })

  it('honors an explicit model and source override for a note retry', async () => {
    const { deps } = setup()
    await handleRetryStageFlow('generation', 'note', deps, { model: 'replacement-model', provider: 'other' })
    const call = vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0]
    expect(call[2]).toBe('replacement-model')
    expect(call[6].provider).toBe('other')
    expect(call[8]).toMatchObject({ model: 'replacement-model', provider: 'other' })
  })

  it('generates a refreshed note with its saved note model and note provider', async () => {
    const { deps } = setup()
    deps.generatingNotes[0].retryParams = {
      files: [],
      language: 'en',
      model: 'parse-model',
      noteModel: 'note-model',
      provider: 'note-endpoint',
    }
    await handleRetryStageFlow('generation', 'note', deps)
    const call = vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0]
    expect(call.slice(0, 4)).toEqual(['generation', 'folder', 'note-model', 'en'])
    expect(call[6].provider).toBe('note-endpoint')
  })

  it('uses the user reselected provider after changing the note model', async () => {
    const { deps } = setup()
    await handleRetryStageFlow(
      'generation',
      'note',
      deps,
      { model: 'replacement-model', provider: 'new-endpoint' },
    )
    const call = vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0]
    expect(call[2]).toBe('replacement-model')
    expect(call[6].provider).toBe('new-endpoint')
  })

  it.each(['note', 'slides'] as const)(
    'preserves the saved provider when retrying %s after settings change',
    async (stage) => {
      const { deps } = setup()
      await handleRetryStageFlow('generation', stage, deps)
      expect(vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0][6].provider).toBe('apiproxy')
    },
  )

  it('keeps single mode and the Agent source when retrying an Agent note', async () => {
    const { deps } = setup()
    deps.generatingNotes[0].retryParams = {
      files: [],
      language: 'en',
      model: 'gpt-5-codex',
      provider: 'agent:codex',
      noteModel: 'gpt-5-codex',
      mode: 'single',
    }
    await handleRetryStageFlow('generation', 'note', deps)
    const call = vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0]
    expect(call.slice(0, 4)).toEqual(['generation', 'folder', 'gpt-5-codex', 'en'])
    expect(call[6].provider).toBe('agent:codex')
    expect(call[8]).toEqual({ model: 'gpt-5-codex', provider: 'agent:codex', mode: 'single' })
  })

  it('keeps chaptered mode and chapter source when retrying an Agent outline note', async () => {
    const { deps } = setup()
    deps.generatingNotes[0].retryParams = {
      files: [],
      language: 'en',
      model: 'gpt-5-codex',
      provider: 'agent:codex',
      noteModel: 'gpt-5-codex',
      mode: 'chaptered',
      chapterModel: 'gpt-4',
      chapterProvider: 'studio',
    }
    await handleRetryStageFlow('generation', 'note', deps)
    const call = vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0]
    expect(call[8]).toEqual({
      model: 'gpt-5-codex',
      provider: 'agent:codex',
      mode: 'chaptered',
      chapterModel: 'gpt-4',
      chapterProvider: 'studio',
    })
  })

  it('keeps the Agent mode when changing to another Agent model on retry', async () => {
    const { deps } = setup()
    deps.generatingNotes[0].retryParams = {
      files: [],
      language: 'en',
      model: 'gpt-5-codex',
      provider: 'agent:codex',
      noteModel: 'gpt-5-codex',
      mode: 'chaptered',
      chapterModel: 'gpt-4',
      chapterProvider: 'studio',
    }
    await handleRetryStageFlow(
      'generation',
      'note',
      deps,
      { model: 'claude-sonnet', provider: 'agent:claude' },
    )
    const call = vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0]
    expect(call[8]).toEqual({
      model: 'claude-sonnet',
      provider: 'agent:claude',
      mode: 'chaptered',
      chapterModel: 'gpt-4',
      chapterProvider: 'studio',
    })
  })

  it('drops chapter mode and the chapter source when changing to an Endpoint on retry', async () => {
    const { deps } = setup()
    deps.generatingNotes[0].retryParams = {
      files: [],
      language: 'en',
      model: 'gpt-5-codex',
      provider: 'agent:codex',
      noteModel: 'gpt-5-codex',
      mode: 'chaptered',
      chapterModel: 'gpt-4',
      chapterProvider: 'studio',
    }
    await handleRetryStageFlow(
      'generation',
      'note',
      deps,
      { model: 'gpt-4', provider: 'backup' },
    )
    const call = vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0]
    expect(call[8]).toEqual({ model: 'gpt-4', provider: 'backup' })
  })

  it('drops mode when an external Agent single-mode note moves to an Endpoint on retry', async () => {
    const { deps } = setup()
    deps.generatingNotes[0].retryParams = {
      files: [],
      language: 'en',
      model: 'gpt-5-codex',
      provider: 'agent:codex',
      noteModel: 'gpt-5-codex',
      mode: 'single',
    }
    await handleRetryStageFlow(
      'generation',
      'note',
      deps,
      { model: 'gpt-4', provider: 'backup' },
    )
    const call = vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0]
    expect(call[8]).toEqual({ model: 'gpt-4', provider: 'backup' })
    expect(call[8]).not.toHaveProperty('mode')
  })

  it('stops a retried stage when a deletion in flight succeeds after retryTask returns', async () => {
    const { deps } = setup()
    let resolveRetry!: (response: { task_id: string; status: string }) => void
    vi.mocked(apiService.retryTask).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRetry = resolve
      }),
    )
    let resolveDeletion!: () => void
    const deletionResponse = new Promise<void>((resolve) => {
      resolveDeletion = resolve
    })
    const retry = handleRetryStageFlow('generation', 'slides', deps)
    const deletion = deps.generationTasks.runDeletion('generation', () => deletionResponse)

    resolveRetry({ task_id: 'slides-task', status: 'pending' })
    await flushTasks()
    expect(watchTaskWithStage).not.toHaveBeenCalled()

    resolveDeletion()
    await deletion
    await retry

    expect(watchTaskWithStage).not.toHaveBeenCalled()
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
    expect(deps.notifyError).not.toHaveBeenCalled()
  })

  it('continues a retried stage when the deletion in flight fails after retryTask returns', async () => {
    const { deps } = setup()
    let resolveRetry!: (response: { task_id: string; status: string }) => void
    vi.mocked(apiService.retryTask).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRetry = resolve
      }),
    )
    let rejectDeletion!: (error: Error) => void
    const deletionResponse = new Promise<void>((_resolve, reject) => {
      rejectDeletion = reject
    })
    const retry = handleRetryStageFlow('generation', 'slides', deps)
    const deletion = deps.generationTasks.runDeletion('generation', () => deletionResponse)

    resolveRetry({ task_id: 'slides-task', status: 'pending' })
    await flushTasks()
    expect(watchTaskWithStage).not.toHaveBeenCalled()

    rejectDeletion(new Error('Storage unavailable'))
    await expect(deletion).rejects.toThrow('Storage unavailable')
    await retry

    expect(watchTaskWithStage).toHaveBeenCalledWith('slides-task', 'slides', 'generation', expect.anything())
    expect(runNoteStreamingForGeneratingNote).toHaveBeenCalledTimes(1)
    expect(deps.notifyError).not.toHaveBeenCalled()
  })

  it('waits for the deletion in flight before starting the note after reading sibling results', async () => {
    const { deps } = setup(true)
    let resolveStatus!: (status: TaskStatus) => void
    vi.mocked(apiService.getTaskStatus).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStatus = resolve
      }),
    )
    let rejectDeletion!: (error: Error) => void
    const deletionResponse = new Promise<void>((_resolve, reject) => {
      rejectDeletion = reject
    })
    const retry = handleRetryStageFlow('generation', 'slides', deps)
    await vi.waitFor(() => expect(apiService.getTaskStatus).toHaveBeenCalled())

    const deletion = deps.generationTasks.runDeletion('generation', () => deletionResponse)
    resolveStatus(taskStatus('completed'))
    await flushTasks()
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()

    rejectDeletion(new Error('Storage unavailable'))
    await expect(deletion).rejects.toThrow('Storage unavailable')
    await retry

    expect(runNoteStreamingForGeneratingNote).toHaveBeenCalledTimes(1)
  })

  it('does not report a retry failure when a deletion in flight succeeds', async () => {
    const { deps } = setup()
    let rejectRetry!: (error: Error) => void
    vi.mocked(apiService.retryTask).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectRetry = reject
      }),
    )
    let resolveDeletion!: () => void
    const deletionResponse = new Promise<void>((resolve) => {
      resolveDeletion = resolve
    })
    const retry = handleRetryStageFlow('generation', 'slides', deps)
    const deletion = deps.generationTasks.runDeletion('generation', () => deletionResponse)

    rejectRetry(new ApiError('Bad request', 400, 'Bad Request'))
    await flushTasks()
    expect(deps.notifyError).not.toHaveBeenCalled()

    resolveDeletion()
    await deletion
    await retry

    expect(deps.notifyError).not.toHaveBeenCalled()
  })

  it('ignores duplicate manual clicks while streaming and permits retry after it settles', async () => {
    const { deps } = setup()
    let finish: (() => void) | undefined
    vi.mocked(runNoteStreamingForGeneratingNote).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    const first = handleRetryStageFlow('generation', 'note', deps)
    await handleRetryStageFlow('generation', 'note', deps)
    await vi.waitFor(() => expect(runNoteStreamingForGeneratingNote).toHaveBeenCalledTimes(1))
    finish?.()
    await first
    await handleRetryStageFlow('generation', 'note', deps)
    expect(runNoteStreamingForGeneratingNote).toHaveBeenCalledTimes(2)
  })
})

it.each(['slides', 'recording'] as const)('uses the original %s provider when retrying without a new choice', async (name) => {
  const { deps } = setup(true)
  const note = deps.generatingNotes[0]
  note.retryParams = { files: [], language: 'en', model: 'shared', provider: 'lab' }
  const stage = note.stages?.find((item) => item.name === name)
  if (!stage) throw new Error('Missing stage')
  stage.selection = { model: 'shared', provider: 'mine' }
  await handleRetryStageFlow(note.id, name, deps)
  expect(apiService.retryTask).toHaveBeenCalledWith(name + '-task', 'shared', 'mine')
  expect(vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0][6].provider).toBe('lab')
})

it('retries a transcript-only recording stage with the saved note model and provider', async () => {
  const { deps, flush } = setup(true)
  const note = deps.generatingNotes[0]
  note.retryParams = {
    files: [],
    language: 'en',
    model: '',
    noteModel: 'note-model',
    provider: 'note-provider',
  }

  await handleRetryStageFlow('generation', 'recording', deps)

  expect(apiService.retryTask).toHaveBeenCalledWith('recording-task', 'note-model', 'note-provider')
  expect(flush()[0].stages?.find((stage) => stage.name === 'recording')?.selection).toBeUndefined()
  const call = vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0]
  expect(call.slice(0, 4)).toEqual(['generation', 'folder', 'note-model', 'en'])
  expect(call[6].provider).toBe('note-provider')
})

it('uses the retried stage selection and endpoint when another stage model was reselected', async () => {
  const { deps } = setup(true)
  const note = deps.generatingNotes[0]
  note.retryParams = { files: [], language: 'en', model: 'shared', noteModel: 'note-model', provider: 'lab' }
  const slides = note.stages?.find((item) => item.name === 'slides')
  const recording = note.stages?.find((item) => item.name === 'recording')
  if (!slides || !recording) throw new Error('Missing stages')
  slides.selection = { model: 'slides-model', provider: 'slides-api' }
  recording.selection = { model: 'recording-model', provider: 'recording-api' }

  await handleRetryStageFlow('generation', 'recording', deps)

  expect(apiService.retryTask).toHaveBeenCalledWith('recording-task', 'recording-model', 'recording-api')
  const call = vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0]
  expect(call[2]).toBe('note-model')
  expect(call[6].provider).toBe('lab')
})
