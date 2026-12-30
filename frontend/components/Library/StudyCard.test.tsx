import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setAccountSession } from '@/lib/accountSession'
import { createLocaleI18n } from '@/test/localeI18n'
import type { ChapterReadSource, ChapterProgress } from '@/lib/chapterProgress'
import type { NoteProgress, PaperProgress } from '@/services/api'
import { StudyCard } from './StudyCard'
import { loadStudyData, readStudyCache, STUDY_CARD_CACHE_MS } from './studyData'

const api = vi.hoisted(() => ({
  getNoteProgress: vi.fn(),
  getPaperProgress: vi.fn(),
}))

vi.mock('@/services/api', () => ({ apiService: api }))

const zh = createLocaleI18n('zh')

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

function chapter(
  index: number,
  title: string,
  read: number,
  quiz?: { total: number; closed: number; correct: number; stale?: boolean },
): NoteProgress['chapters'][number] {
  return {
    index,
    title,
    read_fraction: read,
    read_status: read >= 0.9 ? 'done' : read > 0 ? 'in_progress' : 'unread',
    completion: read,
    status: read >= 0.9 ? 'done' : read > 0 ? 'in_progress' : 'unread',
    to_verify: false,
    mastery_score: null,
    quiz_score: null,
    due_count: 0,
    at_risk_count: 0,
    manual_complete: false,
    quiz: quiz ? { stale: false, ...quiz } : null,
    points: [],
  }
}

function noteProgress(
  taskId: string,
  chapters: NoteProgress['chapters'],
): NoteProgress {
  return {
    task_id: taskId,
    title: 'Note',
    note_digest: 'digest',
    opened: true,
    furthest_fraction: 0,
    summary: { completion: 0, status: 'unread', to_verify: true, total: chapters.length, done: 0, started: 0, to_verify_count: 0 },
    chapters,
    due_count: 0,
    at_risk_count: 0,
    review_queue: [],
  }
}

const progressNote = noteProgress('n1', [
  chapter(0, '边界', 1, { total: 3, closed: 3, correct: 2 }),
  chapter(1, '评估', 1),
  chapter(2, '越狱与提示注入', 0.4, { total: 3, closed: 1, correct: 1 }),
  chapter(3, '量化', 0, { total: 3, closed: 3, correct: 3, stale: true }),
  chapter(4, '复盘', 0),
])

function readSource(initial: { taskId: string | null; reads: number[] }) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const source: ChapterReadSource = {
    get: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  return {
    source,
    publish(next: { taskId: string | null; reads: number[] }) {
      snapshot = next
      listeners.forEach((listener) => listener())
    },
  }
}

function renderCard(props: Parameters<typeof StudyCard>[0]) {
  return render(
    <I18nextProvider i18n={zh}>
      <StudyCard {...props} />
    </I18nextProvider>,
  )
}

beforeEach(() => {
  setAccountSession('alice')
  api.getNoteProgress.mockReset()
  api.getPaperProgress.mockReset()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  setAccountSession(null)
})

describe('StudyCard', () => {
  it('shows the title while loading, then reading and quiz rings, score and last chapter', async () => {
    const pending = deferred<NoteProgress>()
    api.getNoteProgress.mockReturnValue(pending.promise)
    renderCard({ kind: 'note', id: 'n1', title: 'LLM 防御' })

    expect(screen.getByText('LLM 防御')).toBeVisible()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(api.getNoteProgress).toHaveBeenCalledWith('n1')

    pending.resolve(progressNote)
    await waitFor(() => expect(screen.getAllByRole('progressbar')).toHaveLength(2))

    expect(screen.getByRole('progressbar', { name: '阅读进度' })).toHaveAttribute('aria-valuenow', '40')
    expect(screen.getByRole('progressbar', { name: '小测进度' })).toHaveAttribute('aria-valuenow', '20')
    expect(screen.getByText('已读 2/5 章')).toBeVisible()
    expect(screen.getByText('小测 1/5')).toBeVisible()
    expect(screen.getByText('得分 2/3')).toBeVisible()
    expect(screen.getByText('上次读到 越狱与提示注入 · 40%')).toBeVisible()
  })

  it('keeps the chapter number already in the heading', async () => {
    api.getNoteProgress.mockResolvedValue(noteProgress('n1', [
      chapter(0, '1. 背景', 1),
      chapter(1, '2. 自适应评估', 0.4),
    ]))
    renderCard({ kind: 'note', id: 'n1', title: 'LLM 防御' })

    const lastRead = await screen.findByText(/上次读到/)
    expect(lastRead).toHaveTextContent('上次读到 2. 自适应评估 · 40%')
  })

  it('refreshes a visible card when another account has the same paper id', async () => {
    api.getPaperProgress
      .mockResolvedValueOnce({ paper_id: 'p1', read_fraction: 0.88, opened: true })
      .mockResolvedValueOnce({ paper_id: 'p1', read_fraction: 0.24, opened: true })
    renderCard({ kind: 'paper', id: 'p1', title: 'Shared paper' })
    expect(await screen.findByText('读到 88%')).toBeVisible()

    act(() => setAccountSession('bob'))
    expect(screen.queryByText('读到 88%')).not.toBeInTheDocument()
    expect(readStudyCache('paper', 'p1')).toBeUndefined()
    expect(await screen.findByText('读到 24%')).toBeVisible()
  })

  it('isolates pending reads and ignores late responses after an account change', async () => {
    const earlier = deferred<PaperProgress>()
    const current = { paper_id: 'p1', read_fraction: 0.24, opened: true }
    api.getPaperProgress.mockReturnValueOnce(earlier.promise).mockResolvedValueOnce(current)
    const previous = loadStudyData('paper', 'p1')
    setAccountSession('bob')
    const next = loadStudyData('paper', 'p1')
    expect(next).not.toBe(previous)
    await next

    earlier.resolve({ paper_id: 'p1', read_fraction: 0.88, opened: true })
    await previous
    expect(readStudyCache('paper', 'p1')).toEqual(current)
    setAccountSession('alice')
    expect(readStudyCache('paper', 'p1')).toBeUndefined()
  })

  it('keeps the new pending read when the same account signs back in', async () => {
    const earlier = deferred<NoteProgress>()
    const current = deferred<NoteProgress>()
    api.getNoteProgress.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(current.promise)
    const previous = loadStudyData('note', 'n1')
    setAccountSession(null)
    setAccountSession('alice')
    const next = loadStudyData('note', 'n1')
    earlier.resolve(progressNote)
    await previous
    expect(readStudyCache('note', 'n1')).toBeUndefined()
    expect(loadStudyData('note', 'n1')).toBe(next)
    current.resolve(noteProgress('n1', []))
    await next
    expect(readStudyCache('note', 'n1')).toEqual(noteProgress('n1', []))
  })

  it('shows only the title and the error after a failed read, and retries on the next hover', async () => {
    api.getNoteProgress
      .mockRejectedValueOnce(new Error('server down'))
      .mockResolvedValueOnce(noteProgress('n1', [chapter(0, 'One', 1)]))
    const first = renderCard({ kind: 'note', id: 'n1', title: 'Alpha' })

    expect(screen.getByText('Alpha')).toBeVisible()
    await waitFor(() => expect(screen.getByText('进度读取失败')).toBeVisible())
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    first.unmount()

    renderCard({ kind: 'note', id: 'n1', title: 'Alpha' })
    expect(screen.getByText('Alpha')).toBeVisible()
    await waitFor(() => expect(screen.getByText('已读 1/1 章')).toBeVisible())
    expect(api.getNoteProgress).toHaveBeenCalledTimes(2)
  })

  it('shows empty rings and not-read-yet for a note without chapters', async () => {
    api.getNoteProgress.mockResolvedValue(noteProgress('n1', []))
    renderCard({ kind: 'note', id: 'n1', title: 'Empty note' })

    await waitFor(() => expect(screen.getAllByRole('progressbar')).toHaveLength(2))
    for (const ring of screen.getAllByRole('progressbar')) {
      expect(ring).toHaveAttribute('aria-valuenow', '0')
    }
    expect(screen.getByText('已读 0/0 章')).toBeVisible()
    expect(screen.getByText('小测 0/0')).toBeVisible()
    expect(screen.getByText('还没读过')).toBeVisible()
    expect(screen.queryByText(/得分/)).not.toBeInTheDocument()
  })

  it('shows one reading ring with read-to text for a paper', async () => {
    const paper: PaperProgress = { paper_id: 'p1', read_fraction: 0.42, opened: true }
    api.getPaperProgress.mockResolvedValue(paper)
    renderCard({ kind: 'paper', id: 'p1', title: 'A paper' })

    expect(screen.getByText('A paper')).toBeVisible()
    await waitFor(() => expect(screen.getByRole('progressbar', { name: '阅读进度' })).toHaveAttribute('aria-valuenow', '42'))
    expect(screen.getAllByRole('progressbar')).toHaveLength(1)
    expect(screen.getByText('读到 42%')).toBeVisible()
    expect(screen.queryByText(/小测/)).not.toBeInTheDocument()
    expect(screen.queryByText(/上次读到/)).not.toBeInTheDocument()
  })

  it('labels a finished paper as read and an unread paper as unread', async () => {
    api.getPaperProgress.mockResolvedValue({ paper_id: 'p1', read_fraction: 0.9, opened: true })
    const view = renderCard({ kind: 'paper', id: 'p1', title: 'Finished paper' })
    await waitFor(() => expect(screen.getByText('已读')).toBeVisible())

    view.unmount()
    api.getPaperProgress.mockResolvedValue({ paper_id: 'p2', read_fraction: 0, opened: false })
    renderCard({ kind: 'paper', id: 'p2', title: 'Fresh paper' })
    await waitFor(() => expect(screen.getByRole('progressbar', { name: '阅读进度' })).toHaveAttribute('aria-valuenow', '0'))
    expect(screen.getByText('未读')).toBeVisible()
  })

  it('shows parsing or failed paper messages without a ring or a request', async () => {
    const view = renderCard({
      kind: 'paper',
      id: 'task-p1',
      title: 'Parsing paper',
      parseStatus: 'parsing',
    })
    expect(screen.getByText('Parsing paper')).toBeVisible()
    expect(screen.getByText('正在解析，还不能读')).toBeVisible()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(api.getPaperProgress).not.toHaveBeenCalled()

    view.rerender(
      <I18nextProvider i18n={zh}>
        <StudyCard kind="paper" id="task-p1" title="Parsing paper" parseStatus="failed" />
      </I18nextProvider>,
    )
    expect(screen.getByText('解析失败，还不能读')).toBeVisible()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(api.getPaperProgress).not.toHaveBeenCalled()
  })

  it('follows the live reading progress of the open note without refetching', async () => {
    const live = readSource({ taskId: 'n1', reads: [0, 0, 0, 0, 0] })
    api.getNoteProgress.mockResolvedValue(noteProgress('n1', [
      chapter(0, '边界', 1, { total: 3, closed: 3, correct: 3 }),
      chapter(1, '评估', 0),
      chapter(2, '越狱与提示注入', 0),
      chapter(3, '量化', 0),
      chapter(4, '复盘', 0),
    ]))
    const liveNoteProgress: ChapterProgress = { taskId: 'n1', source: live.source }
    renderCard({ kind: 'note', id: 'n1', title: 'Open note', liveNoteProgress })

    await waitFor(() => expect(screen.getByText('已读 0/5 章')).toBeVisible())
    expect(screen.getByText('还没读过')).toBeVisible()
    expect(api.getNoteProgress).toHaveBeenCalledTimes(1)

    act(() => live.publish({ taskId: 'n1', reads: [1, 1, 0.4, 0, 0] }))
    expect(screen.getByText('已读 2/5 章')).toBeVisible()
    expect(screen.getByText('上次读到 越狱与提示注入 · 40%')).toBeVisible()
    expect(api.getNoteProgress).toHaveBeenCalledTimes(1)

    act(() => live.publish({ taskId: 'n1', reads: [1, 1, 1, 1, 0] }))
    expect(screen.getByText('已读 4/5 章')).toBeVisible()
    expect(screen.getByText('上次读到 量化 · 已读')).toBeVisible()
  })

  it('ignores live progress from another note and reads the open note fresh', async () => {
    const live = readSource({ taskId: 'other', reads: [1, 1, 1, 1, 1] })
    api.getNoteProgress.mockResolvedValue(noteProgress('n1', [chapter(0, 'One', 0.5)]))
    const liveNoteProgress: ChapterProgress = { taskId: 'other', source: live.source }
    const first = renderCard({ kind: 'note', id: 'n1', title: 'Alpha', liveNoteProgress })

    await waitFor(() => expect(screen.getByText('已读 0/1 章')).toBeVisible())
    expect(screen.getByText('上次读到 One · 50%')).toBeVisible()
    first.unmount()

    renderCard({ kind: 'note', id: 'n1', title: 'Alpha', liveNoteProgress: { taskId: 'n1', source: live.source } })
    await waitFor(() => expect(api.getNoteProgress).toHaveBeenCalledTimes(2))
  })

  it('drops a late answer from the previous row and rejects an answer for another id', async () => {
    const first = deferred<NoteProgress>()
    const second = deferred<NoteProgress>()
    api.getNoteProgress.mockImplementation((id: string) => (id === 'n1' ? first.promise : second.promise))
    const view = renderCard({ kind: 'note', id: 'n1', title: 'Alpha' })
    view.rerender(
      <I18nextProvider i18n={zh}>
        <StudyCard kind="note" id="n2" title="Beta" />
      </I18nextProvider>,
    )

    second.resolve(noteProgress('n2', [chapter(0, 'Beta chapter', 1)]))
    await waitFor(() => expect(screen.getByText('已读 1/1 章')).toBeVisible())

    first.resolve(noteProgress('n1', [chapter(0, 'Alpha chapter', 1), chapter(1, 'Two', 1)]))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByText('Beta')).toBeVisible()
    expect(screen.getByText('已读 1/1 章')).toBeVisible()
    expect(screen.queryByText(/Alpha chapter/)).not.toBeInTheDocument()

    view.unmount()
    api.getNoteProgress.mockResolvedValue(noteProgress('n1', [chapter(0, 'Wrong', 1)]))
    render(
      <I18nextProvider i18n={zh}>
        <StudyCard kind="note" id="n3" title="Gamma" />
      </I18nextProvider>,
    )
    await waitFor(() => expect(screen.getByText('进度读取失败')).toBeVisible())
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('invalidates a note that was open so hovering it after switching shows fresh progress', async () => {
    const live = readSource({ taskId: 'n1', reads: [1, 0] })
    api.getNoteProgress
      .mockResolvedValueOnce(noteProgress('n1', [chapter(0, 'One', 1), chapter(1, 'Two', 0)]))
      .mockResolvedValueOnce(noteProgress('n1', [chapter(0, 'One', 1), chapter(1, 'Two', 1)]))
    const liveNoteProgress: ChapterProgress = { taskId: 'n1', source: live.source }
    const first = renderCard({ kind: 'note', id: 'n1', title: 'Alpha', liveNoteProgress })
    await waitFor(() => expect(screen.getByText('已读 1/2 章')).toBeVisible())
    expect(api.getNoteProgress).toHaveBeenCalledTimes(1)
    first.unmount()

    renderCard({ kind: 'note', id: 'n1', title: 'Alpha' })
    await waitFor(() => expect(screen.getByText('已读 2/2 章')).toBeVisible())
    expect(api.getNoteProgress).toHaveBeenCalledTimes(2)
  })

  it('caches a successful answer for a short time', async () => {
    vi.useFakeTimers()
    const flush = async () => {
      await act(async () => {
        for (let turn = 0; turn < 6; turn += 1) await Promise.resolve()
      })
    }

    api.getNoteProgress.mockResolvedValue(noteProgress('n1', [chapter(0, 'One', 1)]))
    const first = renderCard({ kind: 'note', id: 'n1', title: 'Alpha' })
    await flush()
    expect(screen.getByText('已读 1/1 章')).toBeVisible()
    first.unmount()

    renderCard({ kind: 'note', id: 'n1', title: 'Alpha' })
    expect(screen.getByText('已读 1/1 章')).toBeVisible()
    expect(api.getNoteProgress).toHaveBeenCalledTimes(1)
    cleanup()

    vi.advanceTimersByTime(STUDY_CARD_CACHE_MS + 1)
    renderCard({ kind: 'note', id: 'n1', title: 'Alpha' })
    await flush()
    expect(api.getNoteProgress).toHaveBeenCalledTimes(2)
  })
})
