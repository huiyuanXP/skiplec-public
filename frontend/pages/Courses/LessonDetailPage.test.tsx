import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChapterProgress, NoteProgress, PointProgress, ProgressSummary } from '../../services/api'
import { CURRENT_COURSE_STORAGE_KEY } from './currentCourse'
import { LessonDetailPage } from './LessonDetailPage'
import { testChineseErrors } from '@/test/localeI18n'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

const { api } = vi.hoisted(() => ({
  api: { getNoteProgress: vi.fn(), resetReading: vi.fn(), setChapterCompletion: vi.fn() },
}))

vi.mock('../../services/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/api')>()
  return { ...original, apiService: api }
})
vi.mock('../../lib/errors', () => ({
  captureError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

import { ApiError } from '../../services/api'

const summary = (overrides: Partial<ProgressSummary> = {}): ProgressSummary => ({
  completion: 0,
  status: 'unread',
  to_verify: false,
  total: 0,
  done: 0,
  started: 0,
  to_verify_count: 0,
  ...overrides,
})

const point = (overrides: Partial<PointProgress> = {}): PointProgress => ({
  id: 'p1',
  term: 'Page table',
  kind: 'concept',
  mastery: 80,
  effective_mastery: 80,
  verified: true,
  mastery_source: 'computed',
  review: 'on_track',
  next_review_at: null,
  ...overrides,
})

const chapter = (overrides: Partial<ChapterProgress> = {}): ChapterProgress => ({
  index: 0,
  title: 'Paging',
  read_fraction: 1,
  read_status: 'done',
  completion: 0.85,
  status: 'done',
  to_verify: false,
  mastery_score: 0.8,
  quiz_score: null,
  due_count: 0,
  at_risk_count: 0,
  manual_complete: false,
  points: [point()],
  ...overrides,
})

const note = (overrides: Partial<NoteProgress> = {}): NoteProgress => ({
  task_id: 't1',
  title: 'Virtual memory',
  note_digest: 'digest-1',
  opened: true,
  furthest_fraction: 0.7,
  summary: summary({ completion: 0.6, status: 'in_progress', total: 2, done: 1, started: 2 }),
  chapters: [chapter()],
  due_count: 0,
  at_risk_count: 0,
  review_queue: [],
  ...overrides,
})

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/courses/c1/lessons/t1']}>
      <Routes>
        <Route path="/courses/:courseId/lessons/:taskId" element={<LessonDetailPage />} />
        <Route path="/courses/:courseId" element={<div>lesson list</div>} />
        <Route path="/html-notes" element={<div>notes workbench</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('LessonDetailPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
  })

  it('shows chapters with their read state and completion', async () => {
    api.getNoteProgress.mockResolvedValue(
      note({
        chapters: [
          chapter(),
          chapter({ index: 1, title: 'TLB', read_fraction: 0.4, read_status: 'in_progress', completion: 0.2, status: 'in_progress', points: [] }),
        ],
      }),
    )
    renderPage()

    expect(await screen.findByRole('heading', { name: 'Virtual memory' })).toBeInTheDocument()
    expect(api.getNoteProgress).toHaveBeenCalledWith('t1')
    expect(screen.getByRole('progressbar', { name: 'Lesson progress: Virtual memory' })).toHaveAttribute('aria-valuenow', '60')
    expect(screen.getByText('1 of 2 chapters done')).toBeInTheDocument()
    const paging = screen.getByRole('region', { name: 'Paging' })
    expect(within(paging).getByRole('progressbar', { name: 'Chapter progress: Paging' })).toHaveAttribute('aria-valuenow', '85')
    expect(within(paging).getByText('Read 100%')).toHaveAttribute('data-read-status', 'done')
    const tlb = screen.getByRole('region', { name: 'TLB' })
    expect(within(tlb).getByText('Read 40%')).toHaveAttribute('data-read-status', 'in_progress')
    expect(within(tlb).getByText('No knowledge points in this chapter yet.')).toBeInTheDocument()
  })

  it('shows the mastery of each knowledge point and what backs it', async () => {
    api.getNoteProgress.mockResolvedValue(
      note({
        chapters: [
          chapter({
            points: [
              point(),
              point({ id: 'p2', term: 'TLB miss', mastery: 60, effective_mastery: 60, mastery_source: 'manual', verified: false }),
              point({ id: 'p3', term: 'Huge pages', mastery: 0, effective_mastery: 0, verified: false, review: 'none' }),
            ],
          }),
        ],
      }),
    )
    renderPage()

    const list = within(await screen.findByRole('list', { name: 'Knowledge points: Paging' }))
    expect(list.getByRole('progressbar', { name: 'Mastery: Page table' })).toHaveAttribute('aria-valuenow', '80')
    expect(list.getByText(/Verified by answers/)).toBeInTheDocument()
    expect(list.getByText(/Self-marked/)).toBeInTheDocument()
    expect(list.getByText(/Not answered yet: to verify/)).toBeInTheDocument()
  })

  it('marks points that are due or fading and shows their forgetting-adjusted mastery', async () => {
    api.getNoteProgress.mockResolvedValue(
      note({
        due_count: 1,
        at_risk_count: 1,
        chapters: [
          chapter({
            due_count: 1,
            at_risk_count: 1,
            points: [
              point({ id: 'p1', term: 'Page table', mastery: 80, effective_mastery: 55, review: 'due' }),
              point({ id: 'p2', term: 'TLB miss', review: 'at_risk' }),
              point({ id: 'p3', term: 'Huge pages', review: 'on_track' }),
            ],
          }),
        ],
      }),
    )
    renderPage()

    const due = (await screen.findByText('Page table')).closest('li') as HTMLElement
    expect(within(due).getByText('Due for review')).toHaveAttribute('data-review', 'due')
    expect(within(due).getByText('55%')).toBeInTheDocument()
    const fading = screen.getByText('TLB miss').closest('li') as HTMLElement
    expect(within(fading).getByText('At risk of fading')).toBeInTheDocument()
    const fine = screen.getByText('Huge pages').closest('li') as HTMLElement
    expect(within(fine).queryByText(/Due for review|At risk of fading/)).not.toBeInTheDocument()
    // The lesson header and the chapter each carry the count.
    expect(screen.getAllByText('1 due for review')).toHaveLength(2)
  })

  it('marks a chapter that rests on reading alone as to verify', async () => {
    api.getNoteProgress.mockResolvedValue(
      note({ chapters: [chapter({ to_verify: true, completion: 0.4, status: 'in_progress', points: [] })] }),
    )
    renderPage()

    const section = await screen.findByRole('region', { name: 'Paging' })
    expect(within(section).getByText('To verify')).toBeInTheDocument()
    expect(within(section).getByRole('progressbar', { name: 'Chapter progress: Paging' })).toHaveAttribute(
      'data-to-verify',
      'true',
    )
  })

  it('invites the learner to open a note it has never seen', async () => {
    api.getNoteProgress.mockResolvedValue(
      note({ opened: false, chapters: [], summary: summary(), furthest_fraction: 0 }),
    )
    renderPage()

    expect(await screen.findByRole('heading', { name: 'Not opened yet' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reset reading progress' })).not.toBeInTheDocument()
    expect(screen.getByText('Open this note once and its chapters and knowledge points appear here.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Open note' }))
    expect(await screen.findByText('notes workbench')).toBeInTheDocument()
    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBe('c1')
  })

  it('prompts for content when an opened note has no chapters', async () => {
    api.getNoteProgress.mockResolvedValue(note({ chapters: [], summary: summary() }))
    renderPage()

    expect(await screen.findByRole('heading', { name: 'No chapters yet' })).toBeInTheDocument()
    expect(screen.getByText(/Add text to the note/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open note' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reset reading progress' })).toBeInTheDocument()
  })

  it('opens the note in the workbench scoped to the course', async () => {
    api.getNoteProgress.mockResolvedValue(note())
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: 'Open note' }))

    expect(await screen.findByText('notes workbench')).toBeInTheDocument()
    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBe('c1')
  })

  it('links back to the lesson list of the course', async () => {
    api.getNoteProgress.mockResolvedValue(note())
    renderPage()

    expect(await screen.findByRole('link', { name: 'Back to lessons' })).toHaveAttribute('href', '/courses/c1')
  })

  it('asks for confirmation before resetting the note reading progress', async () => {
    api.getNoteProgress.mockResolvedValue(note())
    const reset = note({
      furthest_fraction: 0,
      summary: summary({ completion: 0, status: 'unread', total: 2, done: 0, started: 0 }),
      chapters: [chapter({ read_fraction: 0, read_status: 'unread', completion: 0, status: 'unread', manual_complete: false })],
    })
    let resolveReset: (value: NoteProgress) => void = () => undefined
    api.resetReading.mockReturnValue(new Promise((resolve) => (resolveReset = resolve)))
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: 'Reset reading progress' }))
    const dialog = screen.getByRole('dialog', { name: 'Reset reading progress?' })
    expect(dialog).toHaveTextContent('Reading progress and manual chapter marks')
    expect(api.resetReading).not.toHaveBeenCalled()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Reset reading progress' }))
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reset progress' }))
    expect(api.resetReading).toHaveBeenCalledWith('t1')
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Resetting...' })).toBeDisabled()

    resolveReset(reset)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const section = screen.getByRole('region', { name: 'Paging' })
    expect(within(section).getByText('Read 0%')).toHaveAttribute('data-read-status', 'unread')
  })

  testChineseErrors('loading lesson progress', async (message, expected) => {
    api.getNoteProgress.mockRejectedValueOnce(new Error(message))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  testChineseErrors('resetting lesson progress', async (message, expected) => {
    api.getNoteProgress.mockResolvedValue(note())
    api.resetReading.mockRejectedValueOnce(new Error(message))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: '重置阅读进度' }))
    const dialog = within(screen.getByRole('dialog'))
    await userEvent.click(dialog.getByRole('button', { name: '重置进度' }))
    expect(await dialog.findByRole('alert')).toHaveTextContent(expected)
  })

  it('keeps the reset dialog open with the error when reset fails', async () => {
    api.getNoteProgress.mockResolvedValue(note())
    api.resetReading.mockRejectedValue(new Error('Backend unreachable'))
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: 'Reset reading progress' }))
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reset progress' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Backend unreachable')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('marks a chapter complete and back again from the chapter section', async () => {
    api.getNoteProgress.mockResolvedValue(note())
    const marked = note({ chapters: [chapter({ manual_complete: true, completion: 1, status: 'done' })] })
    const unmarked = note({ chapters: [chapter({ manual_complete: false })] })
    api.setChapterCompletion.mockResolvedValueOnce(marked).mockResolvedValueOnce(unmarked)
    renderPage()

    const section = await screen.findByRole('region', { name: 'Paging' })
    const mark = within(section).getByRole('button', { name: 'Mark chapter complete: Paging' })
    expect(mark).toHaveAttribute('aria-pressed', 'false')
    await userEvent.click(mark)

    expect(api.setChapterCompletion).toHaveBeenCalledWith('t1', 0, true, 'digest-1', 1)
    await waitFor(() => expect(section).toHaveAttribute('data-manual-complete', 'true'))
    expect(within(section).getByText('Completed manually')).toBeInTheDocument()
    expect(within(section).getByRole('progressbar', { name: 'Chapter progress: Paging' })).toHaveAttribute('aria-valuenow', '100')
    const unmark = within(section).getByRole('button', { name: 'Unmark chapter complete: Paging' })
    expect(unmark).toHaveAttribute('aria-pressed', 'true')

    await userEvent.click(unmark)
    expect(api.setChapterCompletion).toHaveBeenLastCalledWith('t1', 0, false, 'digest-1', 1)
    await waitFor(() => expect(section).toHaveAttribute('data-manual-complete', 'false'))
    expect(within(section).getByRole('button', { name: 'Mark chapter complete: Paging' })).toBeInTheDocument()
  })

  it('sends the displayed chapter count and reloads once on a count conflict with the same digest', async () => {
    const listed = note({ chapters: [chapter(), chapter({ index: 1, title: 'TLB' })] })
    api.getNoteProgress.mockResolvedValueOnce(listed).mockResolvedValueOnce(note())
    api.setChapterCompletion.mockRejectedValueOnce(new ApiError('Chapter count changed', 409, 'Conflict'))
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: 'Mark chapter complete: TLB' }))

    expect(await screen.findByRole('alert')).toHaveTextContent("The note's chapters changed")
    expect(api.setChapterCompletion).toHaveBeenCalledWith('t1', 1, true, 'digest-1', 2)
    expect(api.setChapterCompletion).toHaveBeenCalledTimes(1)
    expect(api.getNoteProgress).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('region', { name: 'TLB' })).not.toBeInTheDocument()
  })

  it('keeps the chapter state and reports the failure when the completion request fails', async () => {
    api.getNoteProgress.mockResolvedValue(note())
    api.setChapterCompletion.mockRejectedValue(new Error('Backend unreachable'))
    renderPage()

    const section = await screen.findByRole('region', { name: 'Paging' })
    await userEvent.click(within(section).getByRole('button', { name: 'Mark chapter complete: Paging' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Backend unreachable')
    expect(section).toHaveAttribute('data-manual-complete', 'false')
  })

  it('reloads the chapters and explains when the note changed while marking', async () => {
    const updated = note({
      note_digest: 'digest-2',
      chapters: [chapter({ title: 'Paging updated', manual_complete: false }), chapter({ index: 1, title: 'TLB' })],
    })
    api.getNoteProgress.mockResolvedValueOnce(note()).mockResolvedValueOnce(updated)
    api.setChapterCompletion.mockRejectedValue(new ApiError('The note changed', 409, 'Conflict'))
    renderPage()

    const section = await screen.findByRole('region', { name: 'Paging' })
    await userEvent.click(within(section).getByRole('button', { name: 'Mark chapter complete: Paging' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "The note's chapters changed; check the updated list and mark the chapter again.",
    )
    expect(api.getNoteProgress).toHaveBeenCalledTimes(2)
    expect(await screen.findByRole('region', { name: 'Paging updated' })).toBeInTheDocument()
  })

  it('answers a missing or foreign note with a not-found line', async () => {
    api.getNoteProgress.mockRejectedValue(new ApiError('Note not found', 404, 'Not Found'))
    renderPage()

    expect(await screen.findByText('This lesson was not found.')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows a load failure with a retry', async () => {
    api.getNoteProgress.mockRejectedValueOnce(new Error('Backend unreachable')).mockResolvedValue(note())
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('Backend unreachable')

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('heading', { name: 'Virtual memory' })).toBeInTheDocument()
  })
})
