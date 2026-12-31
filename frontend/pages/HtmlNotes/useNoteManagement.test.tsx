import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { subscribeNotesDeleted } from '../../lib/noteDeletions'
import { apiService } from '../../services/api'
import { ApiError } from '../../services/api/client'
import type { GeneratingNote } from '../../types'
import { GenerationRegistry } from './generationRegistry'
import { useNoteManagement } from './useNoteManagement'

const cacheState = vi.hoisted(() => ({
  fetchNotesList: vi.fn().mockResolvedValue([]),
  removeNoteFromCache: vi.fn(),
  updateNoteInCache: vi.fn(),
  fetchAllPagesJson: vi.fn().mockResolvedValue(null),
}))
const notificationState = vi.hoisted(() => ({ notifySuccess: vi.fn(), notifyError: vi.fn() }))
const modelDefaultsState = vi.hoisted(() => ({
  current: null as {
    defaults: Record<
      string,
      { endpoint_id: string; model: string; source: string; thinking?: string; invalidated: null }
    >
    saveDefault: ReturnType<typeof vi.fn>
  } | null,
}))


vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('../../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => modelDefaultsState.current,
  useModelDefaults: () => modelDefaultsState.current,
}))

vi.mock('../../contexts/CacheContext', () => ({
  useCache: () => cacheState,
}))

vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => notificationState,
}))

vi.mock('../../services/api', () => ({
  apiService: { renameNote: vi.fn(), deleteHtmlNote: vi.fn(), cancelTask: vi.fn(), restoreTrashItem: vi.fn() },
}))

describe('useNoteManagement model synchronization', () => {
  beforeEach(() => {
    modelDefaultsState.current = null
  })

  it('follows a newly saved Chat purpose default', async () => {
    modelDefaultsState.current = {
      defaults: {
        chat: { endpoint_id: 'studio', model: 'beta-model', source: 'saved', thinking: 'high', invalidated: null },
      },
      saveDefault: vi.fn(),
    }
    const { result, rerender } = renderHook(() => useNoteManagement())

    await waitFor(() => expect(result.current.chatSelection.model).toBe('beta-model'))
    expect(result.current.chatSelection.provider).toBe('studio')
    expect(result.current.chatSelection.thinking).toBe('high')

    modelDefaultsState.current = {
      ...modelDefaultsState.current,
      defaults: {
        chat: { endpoint_id: 'openai', model: 'alpha-model', source: 'saved', thinking: '', invalidated: null },
      },
    }
    rerender()

    await waitFor(() => expect(result.current.chatSelection.model).toBe('alpha-model'))
    expect(result.current.chatSelection.provider).toBe('openai')
    expect(result.current.chatSelection.thinking).toBe('')
  })

  it('starts Chat with its saved purpose default and keeps a temporary switch local', async () => {
    const saveDefault = vi.fn()
    modelDefaultsState.current = {
      defaults: {
        chat: { endpoint_id: 'studio', model: 'beta-model', source: 'saved', thinking: '', invalidated: null },
      },
      saveDefault,
    }
    const { result } = renderHook(() => useNoteManagement())

    await waitFor(() => expect(result.current.chatSelection.model).toBe('beta-model'))

    act(() => result.current.chatSelection.select('alpha-model', 'openai', 'low'))

    expect(result.current.chatSelection.model).toBe('alpha-model')
    expect(result.current.chatSelection.provider).toBe('openai')
    expect(result.current.chatSelection.thinking).toBe('low')
    expect(saveDefault).not.toHaveBeenCalled()
  })

  it('returns to the default Chat model when a note switch starts a new conversation', async () => {
    modelDefaultsState.current = {
      defaults: {
        chat: { endpoint_id: 'studio', model: 'beta-model', source: 'saved', thinking: '', invalidated: null },
      },
      saveDefault: vi.fn(),
    }
    const { result } = renderHook(() => useNoteManagement())

    await waitFor(() => expect(result.current.chatSelection.model).toBe('beta-model'))
    act(() => result.current.chatSelection.select('alpha-model', 'openai'))
    expect(result.current.chatSelection.model).toBe('alpha-model')

    act(() => result.current.setSelectedNoteId('first-note'))
    expect(result.current.chatSelection.model).toBe('alpha-model')

    cacheState.fetchNotesList.mockResolvedValueOnce([{ task_id: 'first-note', file_name: 'note.html', mtime: 1 }])
    await act(() => result.current.fetchNotes())
    expect(result.current.selectedNote?.taskId).toBe('first-note')
    expect(result.current.chatSelection.model).toBe('beta-model')
  })

  it('restores the default Chat model when the selection is cleared', async () => {
    modelDefaultsState.current = {
      defaults: {
        chat: { endpoint_id: 'studio', model: 'beta-model', source: 'saved', thinking: 'high', invalidated: null },
      },
      saveDefault: vi.fn(),
    }
    const { result } = renderHook(() => useNoteManagement())

    await waitFor(() => expect(result.current.chatSelection.model).toBe('beta-model'))
    act(() => result.current.chatSelection.select('alpha-model', 'openai', 'low'))
    expect(result.current.chatSelection.model).toBe('alpha-model')

    act(() => result.current.chatSelection.select('', ''))

    expect(result.current.chatSelection.model).toBe('beta-model')
    expect(result.current.chatSelection.provider).toBe('studio')
    expect(result.current.chatSelection.thinking).toBe('high')
  })

  it('starts empty when no Chat purpose default is saved', async () => {
    const { result } = renderHook(() => useNoteManagement())

    expect(result.current.chatSelection.model).toBe('')
    expect(result.current.chatSelection.provider).toBe('')
    await waitFor(() => expect(cacheState.fetchNotesList).toHaveBeenCalled())
    await waitFor(() => expect(result.current.loadingNotes).toBe(false))
  })
})

describe('unfinished folder deletion', () => {
  it('retains the task and reports an error when folder deletion fails', async () => {
    vi.mocked(apiService.deleteHtmlNote).mockRejectedValue(new Error('Storage unavailable'))
    notificationState.notifySuccess.mockClear()
    notificationState.notifyError.mockClear()
    const { result } = renderHook(() => useNoteManagement())
    const note: GeneratingNote = {
      id: 'recovered-folder',
      taskId: '',
      taskFolder: 'folder',
      title: 'Folder',
      content: '',
      status: 'pending',
      createdAt: new Date(),
      stages: [],
    }
    const setNotes = vi.fn()
    const generationTasks = new GenerationRegistry()
    const signal = generationTasks.signalFor(note.id)
    await act(async () => {
      await result.current.handleDeleteGeneratingNote(note.id, note.title)
    })
    await act(async () => {
      await result.current.handleDeleteGeneratingNoteConfirm([note], note.id, setNotes, vi.fn(), generationTasks, null)
    })
    expect(apiService.deleteHtmlNote).toHaveBeenCalledWith('folder')
    expect(setNotes).not.toHaveBeenCalled()
    expect(notificationState.notifySuccess).not.toHaveBeenCalled()
    expect(notificationState.notifyError).toHaveBeenCalled()
    expect(generationTasks.signalFor(note.id)).toBe(signal)
    expect(signal.aborted).toBe(false)
    expect(generationTasks.isDeleted(note.id)).toBe(false)
    expect(generationTasks.isStopped(note.id)).toBe(false)
  })
})

describe('unfinished folder deletion', () => {
  it('treats a missing server folder as deleted and removes the card without an error', async () => {
    vi.mocked(apiService.deleteHtmlNote).mockRejectedValue(new ApiError('Not found', 404, 'Not Found'))
    notificationState.notifySuccess.mockClear()
    notificationState.notifyError.mockClear()
    const { result } = renderHook(() => useNoteManagement())
    const note: GeneratingNote = {
      id: 'missing-folder',
      taskId: '',
      taskFolder: 'folder',
      title: 'Folder',
      content: '',
      status: 'generating',
      createdAt: new Date(),
      stages: [],
    }
    let current = [note]
    const setGeneratingNotes = vi.fn((update: React.SetStateAction<GeneratingNote[]>) => {
      current = typeof update === 'function' ? update(current) : update
    })
    const generationTasks = new GenerationRegistry()
    await act(async () => {
      await result.current.handleDeleteGeneratingNote(note.id, note.title)
    })
    await act(async () => {
      await result.current.handleDeleteGeneratingNoteConfirm(
        [note],
        note.id,
        setGeneratingNotes,
        vi.fn(),
        generationTasks,
        null,
      )
    })
    expect(current).toEqual([])
    expect(notificationState.notifySuccess.mock.calls).toEqual([['Success', 'Note deleted successfully']])
    expect(notificationState.notifyError).not.toHaveBeenCalled()
    expect(generationTasks.isDeleted(note.id)).toBe(true)
  })
})

describe('useNoteManagement note list requests', () => {
  const item = (taskId: string) => ({
    task_id: taskId,
    file_name: `${taskId}.md`,
    display_name: taskId,
    mtime: 1700000000,
    size: 1,
  })

  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }

  beforeEach(() => {
    cacheState.fetchNotesList.mockReset()
    cacheState.fetchNotesList.mockResolvedValue([])
  })

  it('selecting notes does not refetch the note list', async () => {
    cacheState.fetchNotesList.mockResolvedValue([item('a'), item('b')])
    const { result } = renderHook(() => useNoteManagement({ initialTaskId: 'a' }))
    await waitFor(() => expect(result.current.selectedNoteId).toBe('a'))
    expect(cacheState.fetchNotesList).toHaveBeenCalledTimes(1)

    act(() => result.current.handleSelectNote('b'))
    act(() => result.current.handleSelectNote('a'))
    await act(async () => {
      await Promise.resolve()
    })

    expect(cacheState.fetchNotesList).toHaveBeenCalledTimes(1)
    expect(result.current.selectedNoteId).toBe('a')
  })

  it('keeps the selected note and available descriptions when one all_pages.json request fails', async () => {
    const frames = { frame_001: { brief_summary: 'Frame' } }
    cacheState.fetchNotesList.mockResolvedValue([item('a')])
    cacheState.fetchAllPagesJson.mockClear()
      .mockRejectedValueOnce(new ApiError('Document storage is temporarily unavailable', 503, 'Service Unavailable'))
      .mockResolvedValueOnce(frames)
    const { result } = renderHook(() => useNoteManagement({ initialTaskId: 'a' }))
    await waitFor(() => expect(result.current.imageDescriptions).toEqual({ slides: null, frames }))
    expect(result.current.selectedNoteId).toBe('a')
    const slides = { slide_001: { brief_summary: 'Slide' } }
    cacheState.fetchAllPagesJson.mockResolvedValueOnce(slides)
    act(() => result.current.imageDescriptionFailure?.retry())
    await waitFor(() => expect(result.current.imageDescriptions).toEqual({ slides, frames }))
    expect(cacheState.fetchAllPagesJson).toHaveBeenCalledTimes(3)
    expect(cacheState.fetchAllPagesJson).toHaveBeenLastCalledWith('a', 'slides_img')
    expect(result.current.imageDescriptionFailure).toBeUndefined()
  })

  it('discards a late description retry after switching notes', async () => {
    const late = deferred<unknown>()
    cacheState.fetchNotesList.mockResolvedValue([item('a'), item('b')])
    cacheState.fetchAllPagesJson
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(null)
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce({ slide: 'b' })
      .mockResolvedValueOnce(null)
    const { result } = renderHook(() => useNoteManagement({ initialTaskId: 'a' }))
    await waitFor(() => expect(result.current.imageDescriptionFailure).toBeDefined())
    act(() => result.current.imageDescriptionFailure?.retry())
    act(() => result.current.handleSelectNote('b'))
    await waitFor(() => expect(result.current.imageDescriptions.slides).toEqual({ slide: 'b' }))
    await act(async () => late.resolve({ slide: 'a' }))
    expect(result.current.imageDescriptions.slides).toEqual({ slide: 'b' })
    expect(result.current.imageDescriptionFailure).toBeUndefined()
  })

  it('keeps a selection made while the first list request is in flight', async () => {
    const first = deferred<ReturnType<typeof item>[]>()
    cacheState.fetchNotesList.mockReturnValue(first.promise)
    const { result } = renderHook(() => useNoteManagement())

    act(() => result.current.setSelectedNoteId('b'))
    await act(async () => {
      first.resolve([item('a'), item('b')])
      await first.promise
    })

    expect(result.current.selectedNoteId).toBe('b')
  })

  it('ignores a list response that arrives after a newer request', async () => {
    const stale = deferred<ReturnType<typeof item>[]>()
    const fresh = deferred<ReturnType<typeof item>[]>()
    cacheState.fetchNotesList.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise)
    const { result } = renderHook(() => useNoteManagement())

    act(() => {
      void result.current.fetchNotes()
    })
    await act(async () => {
      fresh.resolve([item('new')])
      await fresh.promise
    })
    await act(async () => {
      stale.resolve([item('old')])
      await stale.promise
    })

    expect(result.current.notes.map((note) => note.taskId)).toEqual(['new'])
    expect(result.current.loadingNotes).toBe(false)
  })

  it('returns the refreshed notes and null when the list cannot be refreshed', async () => {
    cacheState.fetchNotesList.mockResolvedValue([item('a')])
    const { result } = renderHook(() => useNoteManagement())
    await waitFor(() => expect(result.current.notes).toHaveLength(1))

    cacheState.fetchNotesList.mockResolvedValue([item('chat')])
    let refreshed: Awaited<ReturnType<typeof result.current.refreshNotes>> = null
    await act(async () => {
      refreshed = await result.current.refreshNotes()
    })
    expect(refreshed?.map((note) => note.taskId)).toEqual(['chat'])

    const failure = new Error('offline')
    cacheState.fetchNotesList.mockRejectedValueOnce(failure)
    await act(async () => {
      refreshed = await result.current.refreshNotes()
    })
    expect(refreshed).toBeNull()
    expect(result.current.notesError).toBe(failure)
    expect(result.current.notes.map((note) => note.taskId)).toEqual(['chat'])
  })

  it('reports the note list as loaded after the first success and keeps it through failures', async () => {
    cacheState.fetchNotesList.mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => useNoteManagement())
    await waitFor(() => expect(result.current.loadingNotes).toBe(false))
    expect(result.current.notesLoaded).toBe(false)

    cacheState.fetchNotesList.mockResolvedValueOnce([item('a')])
    await act(() => result.current.fetchNotes())
    expect(result.current.notesLoaded).toBe(true)

    cacheState.fetchNotesList.mockRejectedValueOnce(new Error('offline'))
    await act(() => result.current.fetchNotes())
    expect(result.current.notesLoaded).toBe(true)
  })

  it('selects the note the URL names instead of the first one', async () => {
    cacheState.fetchNotesList.mockResolvedValue([item('a'), item('b'), item('c')])
    const { result } = renderHook(() => useNoteManagement({ initialTaskId: 'b' }))
    await waitFor(() => expect(result.current.selectedNoteId).toBe('b'))
  })

  it('keeps URL, selection and rename on separate tasks with an identical long legacy key', async () => {
    const file = '长标题笔记'.repeat(11) + '.md'
    const neighbor = { ...item('week'), file_name: 'one-' + file }
    const target = { ...item('week-one'), file_name: file }
    cacheState.fetchNotesList.mockResolvedValue([neighbor, target])
    const { result } = renderHook(() => useNoteManagement({ initialTaskId: 'week-one' }))
    await waitFor(() => expect(result.current.selectedNote?.taskId).toBe('week-one'))

    act(() => result.current.handleSelectNote(result.current.notes[0].id))
    expect(result.current.selectedNote?.taskId).toBe('week')
    act(() => result.current.handleSelectNote(result.current.notes[1].id))
    await act(() => result.current.fetchNotes())
    expect(result.current.selectedNote?.taskId).toBe('week-one')

    vi.mocked(apiService.renameNote).mockResolvedValueOnce({ success: true, new_title: '新标题', new_file_name: '新标题.md' })
    await act(() => result.current.handleRenameNote('week-one', '新标题'))
    expect(result.current.selectedNote).toMatchObject({ id: 'week-one', fileName: '新标题.md' })
    expect(result.current.notes[0].fileName).toBe(neighbor.file_name)

    const savedTitle = result.current.notes[1].title
    vi.mocked(apiService.renameNote).mockRejectedValueOnce(new Error('server error'))
    await act(() => expect(result.current.handleRenameNote('week-one', '再改')).rejects.toThrow('server error'))
    expect(result.current.notes[1].title).toBe(savedTitle)
  })

  it('keeps a valid selection and clears a selection missing from a refreshed list', async () => {
    cacheState.fetchNotesList.mockResolvedValue([item('a'), item('b')])
    const { result } = renderHook(() => useNoteManagement({ initialTaskId: 'a' }))
    await waitFor(() => expect(result.current.selectedNoteId).toBe('a'))

    act(() => result.current.handleSelectNote('b'))
    await act(async () => {
      await result.current.fetchNotes()
    })
    expect(result.current.selectedNoteId).toBe('b')

    cacheState.fetchNotesList.mockResolvedValueOnce([item('a')])
    await act(async () => {
      await result.current.fetchNotes()
    })
    expect(result.current.selectedNoteId).toBeNull()
  })

  it('recovers the list and the URL selection when retry succeeds', async () => {
    const failure = new ApiError('Document storage is temporarily unavailable', 503, 'Service Unavailable')
    cacheState.fetchNotesList.mockRejectedValueOnce(failure)
    cacheState.fetchNotesList.mockResolvedValue([item('a'), item('b')])
    const { result } = renderHook(() => useNoteManagement({ initialTaskId: 'b' }))
    await waitFor(() => expect(result.current.loadingNotes).toBe(false))
    expect(result.current.notesError).toBe(failure)
    expect(result.current.selectedNoteId).toBeNull()

    await act(() => result.current.fetchNotes())
    expect(result.current.notesError).toBeNull()
    expect(result.current.notes.map((note) => note.taskId)).toEqual(['a', 'b'])
    expect(result.current.selectedNoteId).toBe('b')
  })

  it('ignores a late failure after a newer list succeeds', async () => {
    const stale = deferred<void>()
    cacheState.fetchNotesList.mockImplementationOnce(async () => {
      await stale.promise
      throw new Error('offline')
    })
    cacheState.fetchNotesList.mockResolvedValueOnce([item('new')])
    const { result } = renderHook(() => useNoteManagement())
    await act(() => result.current.fetchNotes())
    await act(async () => stale.resolve())
    expect(result.current.notesError).toBeNull()
    expect(result.current.notes[0].taskId).toBe('new')
  })

  it('stops selecting the initial task after an explicit selection, including none', async () => {
    let answer!: (list: ReturnType<typeof item>[]) => void
    cacheState.fetchNotesList.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { result } = renderHook(() => useNoteManagement({ initialTaskId: 'b' }))
    act(() => result.current.setSelectedNoteId(null))
    await act(async () => answer([item('a'), item('b')]))
    expect(result.current.notes).toHaveLength(2)
    expect(result.current.selectedNoteId).toBeNull()

    cacheState.fetchNotesList.mockResolvedValue([item('a'), item('b')])
    await act(() => result.current.fetchNotes())
    expect(result.current.selectedNoteId).toBeNull()
  })

  it('keeps an explicit "no selection" through later list refreshes', async () => {
    cacheState.fetchNotesList.mockResolvedValue([item('a'), item('b')])
    const { result } = renderHook(() => useNoteManagement({ initialTaskId: 'b' }))
    await waitFor(() => expect(result.current.selectedNoteId).toBe('b'))

    act(() => result.current.setSelectedNoteId(null))
    await act(async () => {
      await result.current.fetchNotes()
      await result.current.refreshNotes()
    })
    expect(result.current.selectedNoteId).toBeNull()
  })
})

describe('deleting the card that replaced the open note', () => {
  const item = (taskId: string, courseId: string | null = null) => ({
    task_id: taskId,
    file_name: `${taskId}.md`,
    display_name: taskId,
    mtime: 1700000000,
    size: 1,
    course_id: courseId,
  })
  const card: GeneratingNote = {
    id: 'generating-1',
    taskId: '',
    taskFolder: 'new-folder',
    title: 'New',
    content: '',
    status: 'error',
    createdAt: new Date(),
    stages: [],
  }

  beforeEach(() => {
    cacheState.fetchNotesList.mockReset()
    cacheState.fetchNotesList.mockResolvedValue([item('vectors'), item('other')])
    notificationState.notifySuccess.mockClear()
    notificationState.notifyError.mockClear()
    vi.mocked(apiService.deleteHtmlNote).mockReset()
    vi.mocked(apiService.deleteHtmlNote).mockResolvedValue({
      success: true,
      message: 'moved to trash',
      task_id: 'new-folder',
      restorable: true,
    })
  })

  /** Open "vectors", then clear the selection the way every flow that shows a new card does. */
  async function replaceOpenNoteWithCard() {
    const hook = renderHook(() => useNoteManagement({ initialTaskId: 'vectors' }))
    await waitFor(() => expect(hook.result.current.selectedNoteId).toBe('vectors'))
    act(() => hook.result.current.setSelectedNoteId(null))
    return hook
  }

  async function deleteCard(
    result: { current: ReturnType<typeof useNoteManagement> },
    {
      deleted = card,
      onScreen = card.id,
      courseId = null as string | null,
      whileDeleting = async () => {},
    } = {},
  ) {
    const setSelectedGeneratingNoteId = vi.fn()
    await act(() => result.current.handleDeleteGeneratingNote(deleted.id, deleted.title))
    let done!: Promise<void>
    act(() => {
      done = result.current.handleDeleteGeneratingNoteConfirm(
        [deleted],
        onScreen,
        vi.fn(),
        setSelectedGeneratingNoteId,
        new GenerationRegistry(),
        courseId,
      )
    })
    await act(whileDeleting)
    await act(() => done)
    return setSelectedGeneratingNoteId
  }

  function holdDeletion() {
    let release!: () => void
    vi.mocked(apiService.deleteHtmlNote).mockReturnValue(
      new Promise((resolve) => {
        release = () => resolve({ success: true, message: '', task_id: 'new-folder', restorable: true })
      }),
    )
    return () => release()
  }

  it('opens the note that was on screen again', async () => {
    const { result } = await replaceOpenNoteWithCard()
    await deleteCard(result)
    expect(result.current.selectedNoteId).toBe('vectors')
  })

  it.each([
    { name: 'the sidebar moved to another course', noteCourse: 'math', sidebar: 'bio', expected: null },
    { name: 'the note moved to another course', noteCourse: 'bio', sidebar: null, expected: null },
    { name: 'the sidebar still shows its course', noteCourse: 'math', sidebar: 'math', expected: 'vectors' },
  ])('follows the course of the sidebar: $name', async ({ noteCourse, sidebar, expected }) => {
    cacheState.fetchNotesList.mockResolvedValue([item('vectors', noteCourse), item('other', 'bio')])
    const { result } = await replaceOpenNoteWithCard()
    await deleteCard(result, { courseId: sidebar })
    expect(result.current.selectedNoteId).toBe(expected)
  })

  it('selects nothing when that note has left the list during the deletion', async () => {
    const release = holdDeletion()
    const { result } = await replaceOpenNoteWithCard()
    await deleteCard(result, {
      whileDeleting: async () => {
        cacheState.fetchNotesList.mockResolvedValue([item('other')])
        await result.current.fetchNotes()
        release()
      },
    })
    expect(result.current.selectedNoteId).toBeNull()
  })

  it('keeps a note the reader opened during the deletion', async () => {
    const release = holdDeletion()
    const { result } = await replaceOpenNoteWithCard()
    await deleteCard(result, {
      whileDeleting: async () => {
        result.current.handleSelectNote('other')
        release()
      },
    })
    expect(result.current.selectedNoteId).toBe('other')
  })

  it('leaves the selection alone when another card is on screen', async () => {
    const { result } = await replaceOpenNoteWithCard()
    await deleteCard(result, { onScreen: 'generating-2' })
    expect(result.current.selectedNoteId).toBeNull()
  })

  function enrichmentCards(noteStatus: 'error' | 'processing' = 'error') {
    onTestFinished(() =>
      window.localStorage.removeItem('skiplec.enrichment.dismissed:note-enrich-1'),
    )
    const enrichmentCard: GeneratingNote = {
      ...card,
      taskFolder: 'vectors',
      enrichment: true,
      stages: [
        { name: 'recording', label: 'Recording', status: 'completed', progress: 100, taskId: 'recording-1' },
        { name: 'note', label: 'Enrich note', status: noteStatus, progress: 0, taskId: 'note-enrich-1' },
      ],
    }
    const remaining: GeneratingNote = { ...card, id: 'generating-2', taskFolder: 'other' }
    let current = [enrichmentCard, remaining]
    const setGeneratingNotes = vi.fn((update: React.SetStateAction<GeneratingNote[]>) => {
      current = typeof update === 'function' ? update(current) : update
    })
    return { enrichmentCard, remaining, current: () => current, setGeneratingNotes }
  }

  it('removes an enrichment card and keeps its note', async () => {
    vi.mocked(apiService.cancelTask).mockClear()
    vi.mocked(apiService.deleteHtmlNote).mockClear()
    notificationState.notifySuccess.mockClear()
    notificationState.notifyError.mockClear()
    const setup = enrichmentCards()
    const setSelectedGeneratingNoteId = vi.fn()
    const { result } = await replaceOpenNoteWithCard()
    await act(() => result.current.handleDeleteGeneratingNote(setup.enrichmentCard.id, setup.enrichmentCard.title))
    await act(async () => {
      await result.current.handleDeleteGeneratingNoteConfirm(
        setup.current(),
        setup.enrichmentCard.id,
        setup.setGeneratingNotes,
        setSelectedGeneratingNoteId,
        new GenerationRegistry(),
        null,
      )
    })
    expect(apiService.deleteHtmlNote).not.toHaveBeenCalled()
    expect(apiService.cancelTask).toHaveBeenCalledTimes(1)
    expect(apiService.cancelTask).toHaveBeenCalledWith('note-enrich-1')
    expect(setup.current()).toEqual([setup.remaining])
    expect(window.localStorage.getItem('skiplec.enrichment.dismissed:note-enrich-1')).toBe('1')
    expect(result.current.selectedNoteId).toBe('vectors')
    expect(setSelectedGeneratingNoteId).toHaveBeenCalledWith(null)
    expect(notificationState.notifySuccess.mock.calls).toEqual([
      ['Success', 'The card was removed and the note is kept.'],
    ])
    expect(notificationState.notifyError).not.toHaveBeenCalled()
  })

  it('remembers a dismissed pending enrichment card by its recording task', async () => {
    onTestFinished(() =>
      window.localStorage.removeItem('skiplec.enrichment.dismissed:recording-1'),
    )
    const pendingEnrichment: GeneratingNote = {
      ...card,
      taskFolder: 'vectors',
      status: 'pending',
      canGenerateNote: false,
      enrichment: true,
      stages: [
        { name: 'recording', label: 'Recording', status: 'completed', progress: 100, taskId: 'recording-1' },
        { name: 'note', label: 'Enrich note', status: 'pending', progress: 0 },
      ],
    }
    let current = [pendingEnrichment]
    const setGeneratingNotes = vi.fn((update: React.SetStateAction<GeneratingNote[]>) => {
      current = typeof update === 'function' ? update(current) : update
    })
    const setSelectedGeneratingNoteId = vi.fn()
    const { result } = await replaceOpenNoteWithCard()
    await act(() => result.current.handleDeleteGeneratingNote(pendingEnrichment.id, pendingEnrichment.title))
    await act(async () => {
      await result.current.handleDeleteGeneratingNoteConfirm(
        current,
        pendingEnrichment.id,
        setGeneratingNotes,
        setSelectedGeneratingNoteId,
        new GenerationRegistry(),
        null,
      )
    })
    expect(window.localStorage.getItem('skiplec.enrichment.dismissed:recording-1')).toBe('1')
    expect(window.localStorage.getItem('skiplec.enrichment.dismissed:note-enrich-1')).toBeNull()
    expect(current).toEqual([])
  })

  it('keeps the enrichment card and its note when the cancel request fails', async () => {
    notificationState.notifySuccess.mockClear()
    notificationState.notifyError.mockClear()
    vi.mocked(apiService.cancelTask).mockRejectedValueOnce(new Error('offline'))
    const setup = enrichmentCards('processing')
    const setSelectedGeneratingNoteId = vi.fn()
    const { result } = await replaceOpenNoteWithCard()
    await act(() => result.current.handleDeleteGeneratingNote(setup.enrichmentCard.id, setup.enrichmentCard.title))
    await act(async () => {
      await result.current.handleDeleteGeneratingNoteConfirm(
        setup.current(),
        setup.enrichmentCard.id,
        setup.setGeneratingNotes,
        setSelectedGeneratingNoteId,
        new GenerationRegistry(),
        null,
      )
    })
    expect(setup.current()).toEqual([setup.enrichmentCard, setup.remaining])
    expect(window.localStorage.getItem('skiplec.enrichment.dismissed:note-enrich-1')).toBeNull()
    expect(setSelectedGeneratingNoteId).not.toHaveBeenCalled()
    expect(notificationState.notifySuccess).not.toHaveBeenCalled()
    expect(notificationState.notifyError.mock.calls).toEqual([
      ['Task failed', 'The enrichment was not removed. Check your connection and try again.'],
    ])
  })

  it('reports permanent deletion without Undo when the server cannot restore the folder', async () => {
    vi.mocked(apiService.deleteHtmlNote).mockResolvedValue({
      success: true,
      message: 'deleted',
      task_id: card.taskFolder,
      restorable: false,
    })
    const { result } = await replaceOpenNoteWithCard()
    await deleteCard(result)
    expect(notificationState.notifySuccess.mock.calls).toEqual([['Success', 'Note deleted successfully']])
    expect(notificationState.notifyError).not.toHaveBeenCalled()
  })

  it('announces the deleted folder of the card, also when the cache fails afterwards', async () => {
    const deleted = vi.fn()
    onTestFinished(subscribeNotesDeleted(deleted))
    cacheState.removeNoteFromCache.mockImplementationOnce(() => {
      throw new Error('cache unavailable')
    })
    const { result } = await replaceOpenNoteWithCard()
    await deleteCard(result)
    expect(deleted.mock.calls).toEqual([[['new-folder']]])
  })

  it('keeps the card on screen when the deletion request fails', async () => {
    const deleted = vi.fn()
    onTestFinished(subscribeNotesDeleted(deleted))
    vi.mocked(apiService.deleteHtmlNote).mockRejectedValue(new Error('Storage unavailable'))
    const { result } = await replaceOpenNoteWithCard()
    const setSelectedGeneratingNoteId = await deleteCard(result)
    expect(deleted).not.toHaveBeenCalled()
    expect(setSelectedGeneratingNoteId).not.toHaveBeenCalled()
    expect(result.current.selectedNoteId).toBeNull()
  })
})

describe('note deletion and undo', () => {
  const listed = {
    task_id: 'lecture',
    file_name: 'lecture.md',
    display_name: 'Lecture',
    mtime: 1700000000,
    size: 1,
  }

  async function deleteLecture() {
    cacheState.fetchNotesList.mockReset()
    cacheState.fetchNotesList.mockResolvedValue([listed])
    notificationState.notifySuccess.mockClear()
    notificationState.notifyError.mockClear()
    const hook = renderHook(() => useNoteManagement())
    await waitFor(() => expect(hook.result.current.notes).toHaveLength(1))
    act(() => hook.result.current.handleDeleteNoteRequest('lecture', 'Lecture'))
    await act(async () => {
      await hook.result.current.handleDeleteNoteConfirm()
    })
    return hook
  }

  it('offers Undo after a note moved to the trash and restores it through the trash API', async () => {
    vi.mocked(apiService.deleteHtmlNote).mockResolvedValue({
      success: true,
      message: 'moved to trash',
      task_id: 'lecture',
      restorable: true,
    })
    vi.mocked(apiService.restoreTrashItem).mockResolvedValue({ success: true })
    const { result } = await deleteLecture()
    expect(result.current.notes).toHaveLength(0)

    const [, , , action] = notificationState.notifySuccess.mock.calls[0]
    expect(action.label).toBe('Undo')
    cacheState.fetchNotesList.mockClear()
    await act(async () => {
      await action.onClick()
    })

    expect(apiService.restoreTrashItem).toHaveBeenCalledWith('note', 'lecture')
    expect(cacheState.fetchNotesList).toHaveBeenCalledTimes(1)
  })

  it('announces the deleted note, also when the cache fails afterwards', async () => {
    const deleted = vi.fn()
    onTestFinished(subscribeNotesDeleted(deleted))
    vi.mocked(apiService.deleteHtmlNote).mockResolvedValue({
      success: true,
      message: 'moved to trash',
      task_id: 'lecture',
      restorable: true,
    })
    cacheState.removeNoteFromCache.mockImplementationOnce(() => {
      throw new Error('cache unavailable')
    })
    await deleteLecture()

    expect(deleted.mock.calls).toEqual([[['lecture']]])
  })

  it('announces nothing when the server rejects the deletion', async () => {
    const deleted = vi.fn()
    onTestFinished(subscribeNotesDeleted(deleted))
    vi.mocked(apiService.deleteHtmlNote).mockRejectedValue(new Error('Storage unavailable'))
    const { result } = await deleteLecture()

    expect(deleted).not.toHaveBeenCalled()
    expect(result.current.notes).toHaveLength(1)
  })

  it('reports a definite failed Undo and keeps the list unchanged', async () => {
    vi.mocked(apiService.deleteHtmlNote).mockResolvedValue({
      success: true,
      message: 'moved to trash',
      task_id: 'lecture',
      restorable: true,
    })
    vi.mocked(apiService.restoreTrashItem).mockRejectedValue(
      Object.assign(new Error('expired'), { statusCode: 404 }),
    )
    await deleteLecture()

    const [, , , action] = notificationState.notifySuccess.mock.calls[0]
    cacheState.fetchNotesList.mockClear()
    await act(async () => {
      await action.onClick()
    })

    expect(notificationState.notifyError).toHaveBeenCalled()
    expect(cacheState.fetchNotesList).not.toHaveBeenCalled()
  })

  it('shows a plain confirmation without Undo when the note was removed for good', async () => {
    vi.mocked(apiService.deleteHtmlNote).mockResolvedValue({
      success: true,
      message: 'deletion initiated',
      task_id: 'lecture',
      restorable: false,
    })
    await deleteLecture()

    expect(notificationState.notifySuccess).toHaveBeenCalledTimes(1)
    expect(notificationState.notifySuccess.mock.calls[0]).toHaveLength(2)
  })
})

describe('quoted context', () => {
  const context = { html: '<p>chosen text</p>', text: 'chosen text' }

  it('attaches a selection to Chat at once and counts each attachment', () => {
    const { result } = renderHook(() => useNoteManagement())
    expect(result.current.quotedContextVersion).toBe(0)
    expect(result.current.autoConfirmQuotedContext).toBe(false)

    act(() => result.current.handleAttachQuotedContext(context))
    expect(result.current.quotedContext).toEqual(context)
    expect(result.current.autoConfirmQuotedContext).toBe(true)
    expect(result.current.quotedContextVersion).toBe(1)

    act(() => result.current.handleAttachQuotedContext(context))
    expect(result.current.quotedContextVersion).toBe(2)
  })

  it('clears the note selection once Chat takes the context', () => {
    const { result } = renderHook(() => useNoteManagement())
    act(() => result.current.handleAttachQuotedContext(context))
    act(() => result.current.handleConfirmQuotedContext())
    expect(result.current.quotedContext).toBeNull()
    expect(result.current.autoConfirmQuotedContext).toBe(false)
  })

  it('asks for confirmation on a plain text selection', () => {
    const { result } = renderHook(() => useNoteManagement())
    act(() => result.current.handleAttachQuotedContext(context))
    act(() => result.current.handleEditorTextSelect(context))
    expect(result.current.quotedContext).toEqual(context)
    expect(result.current.autoConfirmQuotedContext).toBe(false)
  })
})
