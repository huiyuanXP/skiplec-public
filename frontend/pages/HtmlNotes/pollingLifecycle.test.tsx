/**
 * Polling lifecycle of generating notes at the hook boundary: leaving the page and deleting a note
 * must stop the pollers they own, whatever the poll interval.
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiService } from '../../services/api'
import { useNoteGeneration } from './useNoteGeneration'
import { useNoteManagement } from './useNoteManagement'
import { loadOutlineReviewDraft } from './outlineReviewDraft'

const stable = vi.hoisted(() => ({
  i18n: { t: (key: string) => key },
  cache: {
    fetchNotesList: vi.fn().mockResolvedValue([]),
    removeNoteFromCache: vi.fn(),
    updateNoteInCache: vi.fn(),
    fetchAllPagesJson: vi.fn().mockResolvedValue(null),
  },
  notifications: { notifySuccess: vi.fn(), notifyError: vi.fn() },
  token: { refreshBalance: vi.fn() },
  openAI: {
    endpointId: 'lab',
    config: { selectedModels: ['m'] },
    availableModels: [{ id: 'm', name: 'm' }],
  },
}))
vi.mock('react-i18next', () => ({ useTranslation: () => stable.i18n }))
vi.mock('../../contexts/CacheContext', () => ({ useCache: () => stable.cache }))
vi.mock('../../components/NotificationSystem', () => ({ useTaskNotifications: () => stable.notifications }))
vi.mock('../../contexts/EndpointConfigContext', () => ({ useEndpointConfig: () => stable.openAI }))
vi.mock('../../contexts/TokenContext', () => ({ useToken: () => stable.token }))
vi.mock('../../lib/errors', () => ({
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
}))
vi.mock('../../services/api', () => ({
  apiService: {
    getUnfinishedTaskFolders: vi.fn(),
    getActiveTasks: vi.fn(),
    getTaskStatus: vi.fn(),
    cancelTask: vi.fn(),
    deleteHtmlNote: vi.fn(),
  },
}))

const processing = {
  task_id: 'task-1',
  type: 'slides',
  status: 'processing',
  progress: 10,
  model: 'm',
  original_filename: 'lecture.pdf',
  short_id: 'folder-1',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:01:00Z',
}
const folder = {
  task_folder: 'folder-1',
  title: 'lecture.pdf',
  created_at: processing.created_at,
  tasks: [processing],
  can_generate: true,
  model: 'm',
  provider: 'lab',
  note_model: 'm',
}

describe('generating note polling lifecycle', () => {
  const fetchNotes = vi.fn().mockResolvedValue(undefined)
  const selectNote = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({ folders: [folder] } as never)
    vi.mocked(apiService.getActiveTasks).mockResolvedValue({ tasks: [processing] } as never)
    vi.mocked(apiService.getTaskStatus).mockResolvedValue({ ...processing, status: 'processing' } as never)
    vi.mocked(apiService.cancelTask).mockResolvedValue({ message: 'ok' })
    vi.mocked(apiService.deleteHtmlNote).mockResolvedValue({ success: true } as never)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function startRecoveryPolling() {
    const generation = renderHook(() => useNoteGeneration())
    await act(async () => {
      await generation.result.current.recoverActiveTasks(selectNote, fetchNotes)
    })
    expect(apiService.getTaskStatus).toHaveBeenCalledTimes(1)
    return generation
  }

  it('stops polling when the page unmounts, so returning does not leave a duplicate poller', async () => {
    const { unmount } = await startRecoveryPolling()

    unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })

    expect(apiService.getTaskStatus).toHaveBeenCalledTimes(1)
  })

  it('keeps a deleted note stopped even when the poll interval outlasts the delete cleanup', async () => {
    const generation = await startRecoveryPolling()
    // Let the backoff reach its ~10 s interval, then delete right after a poll so the poller sleeps through the cleanup delay.
    for (let polls = 2; polls <= 9; polls++) {
      while (vi.mocked(apiService.getTaskStatus).mock.calls.length < polls) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100)
        })
      }
    }
    const pollsBeforeDelete = vi.mocked(apiService.getTaskStatus).mock.calls.length
    const management = renderHook(() => useNoteManagement())
    const generatingNote = generation.result.current.generatingNotes[0]
    act(() => {
      management.result.current.handleDeleteGeneratingNote(generatingNote.id, generatingNote.title)
    })

    await act(async () => {
      await management.result.current.handleDeleteGeneratingNoteConfirm(
        generation.result.current.generatingNotes,
        null,
        generation.result.current.setGeneratingNotes,
        generation.result.current.setSelectedGeneratingNoteId,
        generation.result.current.generationTasks,
        null,
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })

    expect(apiService.getTaskStatus).toHaveBeenCalledTimes(pollsBeforeDelete)
  })

  it('keeps tracking a generating note after its deletion fails offline, then stops after a retry succeeds', async () => {
    const generation = await startRecoveryPolling()
    const management = renderHook(() => useNoteManagement())
    const generatingNote = generation.result.current.generatingNotes[0]
    const stage = () => generation.result.current.generatingNotes[0]?.stages?.find((s) => s.name === 'slides')
    const offline = new TypeError('Failed to fetch')
    vi.mocked(apiService.getTaskStatus).mockRejectedValue(offline)
    vi.mocked(apiService.deleteHtmlNote).mockRejectedValue(offline)

    const confirmDeletion = () =>
      management.result.current.handleDeleteGeneratingNoteConfirm(
        generation.result.current.generatingNotes,
        null,
        generation.result.current.setGeneratingNotes,
        generation.result.current.setSelectedGeneratingNoteId,
        generation.result.current.generationTasks,
        null,
      )

    act(() => {
      void management.result.current.handleDeleteGeneratingNote(generatingNote.id, generatingNote.title)
    })
    await act(() => confirmDeletion())

    expect(generation.result.current.generatingNotes).toHaveLength(1)
    expect(stable.notifications.notifyError).toHaveBeenCalled()

    // The next poll fails offline and shows the waiting state.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000)
    })
    expect(stage()?.currentStep).toBe('reconnecting')

    // Once the network is back the same poller reports the new progress.
    vi.mocked(apiService.getTaskStatus).mockResolvedValue({ ...processing, status: 'processing', progress: 60 } as never)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(stage()?.progress).toBe(60)
    expect(stage()?.currentStep).not.toBe('reconnecting')

    vi.mocked(apiService.deleteHtmlNote).mockResolvedValue({ success: true } as never)
    await act(() => management.result.current.handleDeleteGeneratingNote(generatingNote.id, generatingNote.title))
    await act(() => confirmDeletion())
    expect(generation.result.current.generatingNotes).toHaveLength(0)

    const pollsAfterDelete = vi.mocked(apiService.getTaskStatus).mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(apiService.getTaskStatus).toHaveBeenCalledTimes(pollsAfterDelete)
  })
})


it('stores outline review edits in sessionStorage keyed by the original outline', async () => {
  sessionStorage.clear()
  const generation = renderHook(() => useNoteGeneration())
  const outline = {
    lecture_title: 'Linear Algebra',
    summary: '',
    glossary: [],
    chapters: [],
    skipped_keys: [],
  }
  const edited = { ...outline, lecture_title: 'Edited outline' }
  act(() => {
    generation.result.current.setGeneratingNotes([
      {
        id: 'gen',
        taskId: '',
        taskFolder: 'folder',
        title: 'Lecture',
        content: '',
        status: 'awaiting_review',
        createdAt: new Date(),
        outlineReview: { taskId: 'task-1', outline, fallback: null, revision: 0 },
      },
    ])
  })
  act(() => {
    generation.result.current.handleOutlineReviewDraftChange('gen', edited)
  })

  expect(loadOutlineReviewDraft('task-1', outline)).toEqual(edited)
  expect(generation.result.current.generatingNotes[0].outlineReview?.draft).toEqual(edited)
})
