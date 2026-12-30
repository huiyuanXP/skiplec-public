import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '@/services/api/client'
import { MergeDialog } from './MergeDialog'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

const api = vi.hoisted(() => ({
  listKnowledgePoints: vi.fn(),
  mergeKnowledgePoints: vi.fn(),
}))

vi.mock('../../services/api', async (original) => ({
  ...(await original<typeof import('../../services/api')>()),
  apiService: api,
}))

const paging = {
  id: 'p2',
  term: 'Paging',
  kind: 'concept' as const,
  definition_excerpt: '',
  mastery: 0,
  mastery_source: 'computed' as const,
  needs_attention: false,
  review_step: 0,
  next_review_at: null,
  last_answered_at: null,
  updated_at: '',
  course_id: null,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const onMerged = vi.fn()
const onClose = vi.fn()

function openDialog() {
  render(<MergeDialog source={{ id: 'p1', term: 'TLB' }} onClose={onClose} onMerged={onMerged} />)
}

async function choosePaging() {
  fireEvent.click(await screen.findByLabelText('Paging'))
}

beforeEach(() => {
  vi.resetAllMocks()
  api.listKnowledgePoints.mockResolvedValue({ items: [paging], total: 1 })
})

it('explains the move and reports the merge target and change id', async () => {
  api.mergeKnowledgePoints.mockResolvedValue({ ...paging, change_id: 'c1' })
  openDialog()
  expect(
    screen.getByText(
      'Answers, relations and review progress of "TLB" move to the point you choose. You can undo this for 7 days.',
    ),
  ).toBeVisible()
  await choosePaging()
  fireEvent.click(screen.getByRole('button', { name: 'Merge' }))
  await waitFor(() => expect(onMerged).toHaveBeenCalledWith('p2', { term: 'Paging', change_id: 'c1' }))
  expect(api.mergeKnowledgePoints).toHaveBeenCalledWith('p2', 'p1')
})

it('sends one request while a merge is in flight even when Merge is clicked twice', async () => {
  const pending = deferred<typeof paging & { change_id: string | null }>()
  api.mergeKnowledgePoints.mockReturnValue(pending.promise)
  openDialog()
  await choosePaging()
  const merge = screen.getByRole('button', { name: 'Merge' })
  fireEvent.click(merge)
  fireEvent.click(merge)
  expect(api.mergeKnowledgePoints).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('button', { name: 'Merging...' })).toBeDisabled()
  pending.resolve({ ...paging, change_id: 'c1' })
  await waitFor(() => expect(onMerged).toHaveBeenCalledTimes(1))
})

it('reports a refused merge and lets the user try again', async () => {
  api.mergeKnowledgePoints
    .mockRejectedValueOnce(new ApiError('The merge would close a cycle of relations', 409, 'Conflict'))
    .mockResolvedValue({ ...paging, change_id: 'c1' })
  openDialog()
  await choosePaging()
  fireEvent.click(screen.getByRole('button', { name: 'Merge' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('The merge would close a cycle of relations')
  const retry = screen.getByRole('button', { name: 'Merge' })
  expect(retry).toBeEnabled()
  fireEvent.click(retry)
  await waitFor(() => expect(onMerged).toHaveBeenCalledWith('p2', { term: 'Paging', change_id: 'c1' }))
  expect(api.mergeKnowledgePoints).toHaveBeenCalledTimes(2)
})
