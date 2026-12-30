import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiService } from '../../services/api'
import type { NoteCreationOptions } from '../../types'
import { handleCreateNoteFlow, type CreationFlowDeps } from './noteCreationFlows'
import { GenerationRegistry } from './generationRegistry'
import { watchTaskWithStage } from './noteGenerationTaskPoller'

vi.mock('../../services/api', () => ({
  apiService: {
    parseRecordingPresigned: vi.fn(),
    parseSlidesPresigned: vi.fn(),
  },
}))
vi.mock('./noteGenerationTaskPoller', () => ({ watchTaskWithStage: vi.fn() }))
vi.mock('./noteGenerationStreaming', () => ({ runNoteStreamingForGeneratingNote: vi.fn() }))
vi.mock('../../lib/analytics', () => ({ trackNoteCreationStarted: vi.fn() }))

const deps: CreationFlowDeps = {
  generatingNotes: [],
  setGeneratingNotes: vi.fn(),
  setSelectedGeneratingNoteId: vi.fn(),
  clearRetrySelection: vi.fn(),
  generationTasks: new GenerationRegistry(),
  streamingAccumulatorsRef: { current: new Map() },
  flushStreamingContent: vi.fn(),
  provider: 'apiproxy',
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  t: (key) => key,
  refreshBalance: vi.fn().mockResolvedValue(undefined),
}

function file(name: string, type: string): File {
  return new File(['x'], name, { type })
}

async function createNote(files: NoteCreationOptions['files']) {
  await handleCreateNoteFlow(
    { files, language: 'en', recordingProvider: 'owned', slidesProvider: 'slides', slidesModel: 'parse-model', recordingModel: 'parse-model', noteModel: 'note-model' },
    'chat-model',
    'default-model',
    vi.fn(),
    vi.fn(),
    vi.fn().mockResolvedValue(undefined),
    deps,
  )
}

function recordingFormFields(): Record<string, string> {
  return vi.mocked(apiService.parseRecordingPresigned).mock.calls[0][1]
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(apiService.parseRecordingPresigned).mockResolvedValue({ task_id: 'recording-task', status: 'pending' })
  vi.mocked(apiService.parseSlidesPresigned).mockResolvedValue({ task_id: 'slides-task', status: 'pending' })
  vi.mocked(watchTaskWithStage).mockResolvedValue({ success: false })
})

describe('recording form fields', () => {
  it('sends selected_sources and no screenshot tuning fields for a recording-only note', async () => {
    await createNote([
      { type: 'recording', file: file('lecture.mp4', 'video/mp4'), name: 'lecture.mp4', selectedSources: ['transcript', 'screenshot'] },
    ])

    const fields = recordingFormFields()
    expect(fields.provider).toBe('owned')
    expect(fields.selected_sources).toBe('transcript,screenshot')
    for (const field of ['video_grid_enabled', 'frame_interval', 'grid_cols', 'grid_rows']) {
      expect(fields).not.toHaveProperty(field)
    }
  })

  it('sends the same fields for the recording of a slides + recording note', async () => {
    await createNote([
      { type: 'recording', file: file('lecture.mp4', 'video/mp4'), name: 'lecture.mp4', selectedSources: ['screenshot'] },
      { type: 'slides', file: file('slides.pdf', 'application/pdf'), name: 'slides.pdf', selectedSources: ['screenshot'] },
    ])

    const fields = recordingFormFields()
    expect(fields.provider).toBe('owned')
    expect(fields.selected_sources).toBe('screenshot')
    for (const field of ['video_grid_enabled', 'frame_interval', 'grid_cols', 'grid_rows']) {
      expect(fields).not.toHaveProperty(field)
    }
    expect(vi.mocked(apiService.parseSlidesPresigned).mock.calls[0][1].provider).toBe('slides')
    expect(vi.mocked(apiService.parseSlidesPresigned).mock.calls[0][1]).not.toHaveProperty('enable_grid')
  })

  it('sends only the transcript source when screenshots are deselected', async () => {
    await createNote([
      { type: 'recording', file: file('lecture.mp3', 'audio/mpeg'), name: 'lecture.mp3', selectedSources: ['transcript'] },
    ])

    expect(recordingFormFields().selected_sources).toBe('transcript')
  })
})

it.each([['owned', 'owned'], [undefined, 'apiproxy']])(
  'keeps provider %s or the active provider when a recording model contains a slash',
  async (recordingProvider, expected) => {
    await handleCreateNoteFlow(
      {
        files: [{ type: 'recording', file: file('lecture.mp3', 'audio/mpeg'), name: 'lecture.mp3', selectedSources: ['transcript'] }],
        language: 'en',
        recordingProvider,
        recordingModel: 'org/model',
        noteModel: 'note-model',
      },
      'chat-model',
      'default-model',
      vi.fn(),
      vi.fn(),
      vi.fn().mockResolvedValue(undefined),
      deps,
    )
    expect(recordingFormFields().provider).toBe(expected)
  },
)
