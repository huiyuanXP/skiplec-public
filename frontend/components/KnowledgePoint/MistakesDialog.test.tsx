import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '@/services/api/client'
import type { LoggedAnswer } from '@/services/api/knowledgeApi'
import { MistakesDialog } from './MistakesDialog'

vi.mock('react-i18next', () => import('@/test/localeI18n'))

const { api } = vi.hoisted(() => ({
  api: {
    listKnowledgeAnswers: vi.fn(),
    voidKnowledgeAnswer: vi.fn(),
  },
}))

vi.mock('@/services/api', async (original) => ({
  ...(await original<typeof import('@/services/api')>()),
  apiService: api,
}))

function answer(id: string, overrides: Partial<LoggedAnswer> = {}): LoggedAnswer {
  return {
    id,
    point_id: 'p1',
    term: 'Gradient',
    question_type: 'open',
    stem: `Question ${id}`,
    expected_answer: `Expected ${id}`,
    user_answer: `Answer ${id}`,
    correct: false,
    grade: 'again',
    error_cause: 'misunderstanding',
    task_id: null,
    source_sentence: null,
    source_start: null,
    source_end: null,
    answered_at: '2026-12-01T10:00:00Z',
    voided_at: null,
    counts_toward_mastery: true,
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function renderDialog(
  props: { point?: { id: string; term: string }; onChanged?: () => void; onClose?: () => void } = {},
) {
  const onChanged = props.onChanged ?? vi.fn()
  const onClose = props.onClose ?? vi.fn()
  render(<MistakesDialog point={props.point} onChanged={onChanged} onClose={onClose} />)
  return { onChanged, onClose }
}

const date = (iso: string) => new Date(iso).toLocaleDateString('en')

beforeEach(() => {
  vi.clearAllMocks()
  api.listKnowledgeAnswers.mockResolvedValue({ items: [], total: 0 })
})

it('lists the mistakes of one point, newest first from the API, with answers, causes and dates', async () => {
  const counted = answer('a1')
  const voided = answer('a2', {
    answered_at: '2026-11-20T10:00:00Z',
    error_cause: 'structural_gap',
    voided_at: '2026-11-21T10:00:00Z',
    counts_toward_mastery: false,
  })
  api.listKnowledgeAnswers.mockResolvedValue({ items: [counted, voided], total: 2 })
  const { onChanged } = renderDialog({ point: { id: 'p1', term: '梯度 Gradient' } })

  expect(await screen.findByRole('dialog', { name: 'All mistakes: 梯度 Gradient' })).toBeVisible()
  expect(api.listKnowledgeAnswers).toHaveBeenCalledWith({ pointId: 'p1', wrongOnly: true, limit: 20, offset: 0 })

  const rows = screen.getAllByRole('listitem')
  expect(rows).toHaveLength(2)
  expect(rows[0]).toHaveTextContent('Question a1')
  expect(rows[0]).toHaveTextContent('Your answer: Answer a1')
  expect(rows[0]).toHaveTextContent('Correct answer: Expected a1')
  expect(rows[0]).toHaveTextContent('Misunderstanding')
  expect(rows[0]).toHaveTextContent(date('2026-12-01T10:00:00Z'))
  expect(rows[0]).not.toHaveClass('opacity-60')
  expect(rows[0]).not.toHaveTextContent('Not counted toward mastery')

  expect(rows[1]).toHaveTextContent('Structural gap')
  expect(rows[1]).toHaveTextContent(date('2026-11-20T10:00:00Z'))
  expect(rows[1]).toHaveClass('opacity-60')
  expect(rows[1]).toHaveTextContent('Not counted toward mastery')

  expect(within(rows[0]).getByRole('button', { name: "Doesn't count" })).toBeEnabled()
  expect(within(rows[1]).getByRole('button', { name: 'Count it again' })).toBeEnabled()
  expect(onChanged).not.toHaveBeenCalled()
})

it('lists mistakes across all points with their terms when no point is chosen', async () => {
  api.listKnowledgeAnswers.mockResolvedValue({
    items: [answer('a1', { point_id: 'p7', term: 'Entropy' })],
    total: 1,
  })
  renderDialog()

  expect(await screen.findByRole('dialog', { name: 'All mistakes' })).toBeVisible()
  expect(api.listKnowledgeAnswers).toHaveBeenCalledWith({ pointId: undefined, wrongOnly: true, limit: 20, offset: 0 })
  const row = screen.getByRole('listitem')
  expect(row).toHaveTextContent('Entropy')
  expect(row).toHaveTextContent('Question a1')
})

it('appends the next page, deduplicating rows already shown, and hides Load more at the total', async () => {
  api.listKnowledgeAnswers
    .mockResolvedValueOnce({ items: [answer('a1'), answer('a2')], total: 3 })
    .mockResolvedValueOnce({ items: [answer('a2'), answer('a3')], total: 3 })
  renderDialog({ point: { id: 'p1', term: 'Gradient' } })

  const loadMore = await screen.findByRole('button', { name: 'Load more' })
  fireEvent.click(loadMore)
  await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(3))
  expect(api.listKnowledgeAnswers).toHaveBeenLastCalledWith({ pointId: 'p1', wrongOnly: true, limit: 20, offset: 2 })
  expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
    expect.stringContaining('Question a1'),
    expect.stringContaining('Question a2'),
    expect.stringContaining('Question a3'),
  ])
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
})

it('voids a mistake in place, disables its button while running and reports the change', async () => {
  const pending = deferred<{ point: unknown; answer_id: string; voided: boolean }>()
  api.listKnowledgeAnswers.mockResolvedValue({ items: [answer('a1')], total: 1 })
  api.voidKnowledgeAnswer.mockReturnValue(pending.promise)
  const { onChanged } = renderDialog({ point: { id: 'p1', term: 'Gradient' } })

  const button = await screen.findByRole('button', { name: "Doesn't count" })
  fireEvent.click(button)
  expect(api.voidKnowledgeAnswer).toHaveBeenCalledWith('p1', 'a1', true)
  expect(button).toBeDisabled()

  await act(async () => pending.resolve({ point: {}, answer_id: 'a1', voided: true }))
  const row = screen.getByRole('listitem')
  expect(row).toHaveClass('opacity-60')
  expect(row).toHaveTextContent('Not counted toward mastery')
  expect(within(row).getByRole('button', { name: 'Count it again' })).toBeEnabled()
  expect(onChanged).toHaveBeenCalledTimes(1)
})

it('counts a voided mistake again using its own point', async () => {
  api.listKnowledgeAnswers.mockResolvedValue({
    items: [answer('a1', { point_id: 'p7', voided_at: '2026-12-02T00:00:00Z', counts_toward_mastery: false })],
    total: 1,
  })
  api.voidKnowledgeAnswer.mockResolvedValue({ point: {}, answer_id: 'a1', voided: false })
  const { onChanged } = renderDialog()

  const button = await screen.findByRole('button', { name: 'Count it again' })
  fireEvent.click(button)
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
  expect(api.voidKnowledgeAnswer).toHaveBeenCalledWith('p7', 'a1', false)
  const row = screen.getByRole('listitem')
  expect(row).not.toHaveClass('opacity-60')
  expect(row).not.toHaveTextContent('Not counted toward mastery')
  expect(within(row).getByRole('button', { name: "Doesn't count" })).toBeEnabled()
})

it('keeps the row unchanged and shows the error beside it when voiding fails', async () => {
  api.listKnowledgeAnswers.mockResolvedValue({ items: [answer('a1')], total: 1 })
  api.voidKnowledgeAnswer.mockRejectedValueOnce(new ApiError('Answer not found', 404, 'Not Found'))
  const { onChanged } = renderDialog({ point: { id: 'p1', term: 'Gradient' } })

  const button = await screen.findByRole('button', { name: "Doesn't count" })
  fireEvent.click(button)
  expect(await screen.findByRole('alert')).toHaveTextContent('Answer not found')
  const row = screen.getByRole('listitem')
  expect(row).not.toHaveClass('opacity-60')
  expect(within(row).getByRole('button', { name: "Doesn't count" })).toBeEnabled()
  expect(onChanged).not.toHaveBeenCalled()

  api.voidKnowledgeAnswer.mockRejectedValueOnce(new Error('Failed to fetch'))
  fireEvent.click(button)
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch')
  expect(onChanged).not.toHaveBeenCalled()
})

it('shows the empty state', async () => {
  renderDialog({ point: { id: 'p1', term: 'Gradient' } })
  expect(await screen.findByText('No mistakes recorded.')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
})

it('shows the loading state, then a retryable error', async () => {
  const first = deferred<{ items: LoggedAnswer[]; total: number }>()
  api.listKnowledgeAnswers.mockReturnValueOnce(first.promise).mockResolvedValueOnce({
    items: [answer('a1')],
    total: 1,
  })
  renderDialog({ point: { id: 'p1', term: 'Gradient' } })

  expect(screen.getByText('Loading...')).toBeVisible()
  await act(async () => first.reject(new Error('Failed to fetch')))
  expect(screen.getByRole('alert')).toHaveTextContent('Failed to fetch')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Question a1')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('lets a failed page load be retried', async () => {
  api.listKnowledgeAnswers
    .mockResolvedValueOnce({ items: [answer('a1')], total: 2 })
    .mockRejectedValueOnce(new Error('Failed to fetch'))
    .mockResolvedValueOnce({ items: [answer('a2')], total: 2 })
  renderDialog({ point: { id: 'p1', term: 'Gradient' } })

  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Question a2')).toBeVisible()
  expect(api.listKnowledgeAnswers).toHaveBeenLastCalledWith({ pointId: 'p1', wrongOnly: true, limit: 20, offset: 1 })
})

it('drops responses that arrive after the dialog closed', async () => {
  const pending = deferred<{ point: unknown; answer_id: string; voided: boolean }>()
  api.listKnowledgeAnswers.mockResolvedValue({ items: [answer('a1')], total: 1 })
  api.voidKnowledgeAnswer.mockReturnValue(pending.promise)
  const onChanged = vi.fn()
  function Host() {
    const [open, setOpen] = useState(true)
    return open ? (
      <MistakesDialog point={{ id: 'p1', term: 'Gradient' }} onChanged={onChanged} onClose={() => setOpen(false)} />
    ) : null
  }
  render(<Host />)

  fireEvent.click(await screen.findByRole('button', { name: "Doesn't count" }))
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => pending.resolve({ point: {}, answer_id: 'a1', voided: true }))
  expect(onChanged).not.toHaveBeenCalled()
})

it('drops a first page that arrives after the dialog closed', async () => {
  const first = deferred<{ items: LoggedAnswer[]; total: number }>()
  api.listKnowledgeAnswers.mockReturnValue(first.promise)
  function Host() {
    const [open, setOpen] = useState(true)
    return open ? (
      <MistakesDialog point={{ id: 'p1', term: 'Gradient' }} onChanged={vi.fn()} onClose={() => setOpen(false)} />
    ) : null
  }
  render(<Host />)

  expect(screen.getByText('Loading...')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  await act(async () => first.resolve({ items: [answer('a1')], total: 1 }))
  expect(screen.queryByRole('dialog')).toBeNull()
})
