import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RelationSuggestion } from '../../services/api/knowledgeMapApi'
import { RelationSearch } from './RelationSearch'
import { setTestLanguage, unknownError } from '@/test/localeI18n'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

const { api, captureError } = vi.hoisted(() => ({
  api: {
    listRelationSuggestions: vi.fn(),
    startRelationSearch: vi.fn(),
    cancelTask: vi.fn(),
    getTaskStatus: vi.fn(),
    decideRelations: vi.fn(),
  },
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
}))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))
vi.mock('../../lib/errors', () => ({ captureError }))

import { ApiError } from '../../services/api'

function suggestion(from: string, to: string, overrides: Partial<RelationSuggestion> = {}): RelationSuggestion {
  return {
    kind: 'prerequisite',
    from: { id: from.toLowerCase(), term: from },
    to: { id: to.toLowerCase(), term: to },
    confidence: 80,
    quote: `${to} builds on ${from}.`,
    note: { task_id: 'task-1', title: 'Lecture 1' },
    blocked_reason: null,
    version: `${from}-${to}-1`,
    ...overrides,
  }
}

const VM = suggestion('Vector', 'Matrix', { confidence: 90 })
const ME = suggestion('Matrix', 'Eigenvalue', { kind: 'contains' })
const EV = suggestion('Eigenvalue', 'Vector', { blocked_reason: 'cycle', confidence: 40 })

const ref = ({ kind, from, to, version }: RelationSuggestion) => ({ kind, from_id: from.id, to_id: to.id, version })
const found = (suggestions: RelationSuggestion[] = [], running_task_id: string | null = null) => ({
  suggestions,
  running_task_id,
})
const decided = (changes: Record<string, unknown> = {}) => ({
  accepted: [],
  rejected: [],
  blocked: [],
  stale: [],
  ...changes,
})
const task = (changes: Record<string, unknown> = {}) => ({ status: 'processing', progress: 40, ...changes })
const completed = (result: Record<string, unknown>) =>
  task({ status: 'completed', progress: 100, result: { point_count: 3, suggested: 1, ...result } })

const onGraphChanged = vi.fn()
const WAITING = 'Waiting in line. The search starts when earlier tasks finish.'

function tree(id = 'task-1') {
  return (
    <MemoryRouter>
      <RelationSearch scope={{ scope_type: 'note', scope_id: id }} onGraphChanged={onGraphChanged} />
    </MemoryRouter>
  )
}

let user: ReturnType<typeof userEvent.setup>

/** Run the polling timers and the promises they settle. */
const poll = () => act(() => vi.advanceTimersByTimeAsync(2500))
const settle = () => act(() => vi.advanceTimersByTimeAsync(0))

/** The button that opens the dialog: first in the document, before the portaled dialog's own start button. */
const trigger = () => screen.getAllByRole('button', { name: /^Find relations/ })[0]
async function openDialog() {
  await settle()
  await user.click(trigger())
  await settle()
  return screen.getByRole('dialog', { name: 'Find relations' })
}
const press = async (name: string | RegExp) => {
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name }))
  await settle()
}

const SETTLED_ELSEWHERE =
  'Some suggestions were handled elsewhere or replaced by a newer search. The list is up to date.'

/** Whether every decision button of these suggestions, and "Accept all", takes a click. */
function expectDecisions(items: RelationSuggestion[], enabled: boolean) {
  const buttons = items.flatMap((item) => {
    const sentence = `${item.from.term} is a prerequisite of ${item.to.term}`
    return item.kind === 'prerequisite' ? [`Accept: ${sentence}`, `Reject: ${sentence}`] : []
  })
  for (const name of [...buttons, 'Accept all']) {
    const button = screen.getByRole('button', { name })
    if (enabled) expect(button).toBeEnabled()
    else expect(button).toBeDisabled()
  }
}

describe('RelationSearch', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    vi.resetAllMocks()
    captureError.mockImplementation((error: unknown) => (error instanceof Error ? error.message : String(error)))
    api.listRelationSuggestions.mockResolvedValue(found())
    api.startRelationSearch.mockResolvedValue({ task_id: 'job-1', status: 'pending', existing: false })
    api.decideRelations.mockResolvedValue(decided())
  })
  afterEach(() => vi.useRealTimers())

  it('shows the waiting count and calls the model only when the user starts a search', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM, ME]))
    render(tree())
    await openDialog()

    expect(trigger()).toHaveTextContent('2 suggestions to review')
    expect(screen.getByText('Vector is a prerequisite of Matrix')).toBeInTheDocument()
    expect(screen.getByText('Matrix contains Eigenvalue')).toBeInTheDocument()
    expect(screen.getByText('Matrix builds on Vector.')).toBeInTheDocument()
    expect(api.startRelationSearch).not.toHaveBeenCalled()
  })

  it('shows the queue immediately and follows the search through reading to its suggestions', async () => {
    render(tree())
    await openDialog()
    expect(screen.getByText('No suggestions are waiting for your review.')).toBeInTheDocument()
    api.getTaskStatus
      .mockResolvedValueOnce(task({ status: 'pending', progress: 0 }))
      .mockResolvedValueOnce(task({ current_step: 'reading_notes' }))
      .mockResolvedValueOnce(completed({ suggested: 1, sources_truncated: true }))

    await press('Find relations')
    expect(api.startRelationSearch).toHaveBeenCalledWith({ scope_type: 'note', scope_id: 'task-1' })
    expect(api.getTaskStatus).not.toHaveBeenCalled()
    expect(screen.getByRole('progressbar', { name: WAITING })).toHaveAttribute('aria-valuenow', '0')
    await poll()
    expect(screen.getByRole('progressbar', { name: WAITING })).toBeInTheDocument()
    await poll()
    expect(screen.getByRole('progressbar', { name: 'Reading your notes' })).toHaveAttribute('aria-valuenow', '40')

    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    await poll()

    expect(screen.getByText('The search finished.')).toBeInTheDocument()
    expect(screen.getByText('The notes are long, so only part of their text was read.')).toBeInTheDocument()
    expect(screen.getByText('Vector is a prerequisite of Matrix')).toBeInTheDocument()
  })

  it('waits for cancellation of a queued search before offering another search', async () => {
    api.getTaskStatus.mockResolvedValue(task({ status: 'cancelled' }))
    render(tree())
    await openDialog()
    await press('Find relations')
    await press('Cancel search')

    expect(api.cancelTask).toHaveBeenCalledTimes(1)
    expect(api.cancelTask).toHaveBeenCalledWith('job-1')
    expect(screen.getByRole('button', { name: 'Cancelling...' })).toBeDisabled()
    await poll()
    expect(screen.getByRole('status')).toHaveTextContent('The search was cancelled.')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await press('Search again')
    expect(api.startRelationSearch).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'Cancel search' })).toBeEnabled()
  })

  it('keeps polling after a failed cancellation and allows another attempt', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([], 'job-7'))
    api.cancelTask.mockRejectedValueOnce(new Error('Failed to fetch'))
    api.getTaskStatus.mockResolvedValue(task({ current_step: 'finding' }))
    render(tree())
    await openDialog()
    expect(screen.getByRole('progressbar', { name: 'Starting' })).toBeInTheDocument()
    await press('Cancel search')
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to fetch')
    await poll()
    expect(screen.getByRole('progressbar', { name: 'Looking for relations' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to fetch')
    await press('Cancel search')
    expect(api.cancelTask).toHaveBeenCalledTimes(2)
    expect(api.cancelTask).toHaveBeenLastCalledWith('job-7')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('localizes cancellation and drops a late refusal after switching notes', async () => {
    let fail!: (error: Error) => void
    api.cancelTask.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    const view = render(tree())
    await openDialog()
    await press('Find relations')
    setTestLanguage('zh')
    view.rerender(tree())
    expect(screen.getByRole('status')).toHaveTextContent('正在排队，前面的任务完成后开始查找。')
    await press('取消查找')
    expect(screen.getByRole('button', { name: '正在取消…' })).toBeDisabled()

    view.rerender(tree('task-2'))
    await act(async () => fail(new Error('Late cancellation failure')))
    expect(captureError).not.toHaveBeenCalled()
  })

  it('shows the result when the search finishes during cancellation', async () => {
    let fail!: (error: Error) => void
    api.cancelTask.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    api.getTaskStatus.mockResolvedValue(completed({}))
    render(tree())
    await openDialog()
    await press('Find relations')
    await press('Cancel search')
    expect(screen.getByRole('button', { name: 'Cancelling...' })).toBeDisabled()
    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    await poll()
    await act(async () => fail(new Error('Already finished')))
    expect(screen.getByText('The search finished.')).toBeInTheDocument()
    expect(screen.getByText('Vector is a prerequisite of Matrix')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each([
    new Error('Failed to fetch'),
    new ApiError('Request Timeout', 408, 'Request Timeout'),
    new ApiError('Bad Gateway', 502, 'Bad Gateway'),
    new ApiError('Gateway Timeout', 504, 'Gateway Timeout'),
  ])('follows the running search when starting it returns %s', async (error) => {
    api.startRelationSearch.mockRejectedValue(error)
    api.getTaskStatus.mockResolvedValue(task({ current_step: 'finding' }))
    render(tree())
    await openDialog()
    api.listRelationSuggestions.mockResolvedValue(found([], 'job-7'))
    await press('Find relations')
    await poll()
    expect(api.startRelationSearch).toHaveBeenCalledTimes(1)
    expect(api.getTaskStatus).toHaveBeenCalledWith('job-7', expect.anything())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('reads suggestions on a lost start response and only reloads them on Retry', async () => {
    api.startRelationSearch.mockRejectedValue(new Error('Failed to fetch'))
    render(tree())
    await openDialog()
    api.listRelationSuggestions.mockResolvedValueOnce(found([VM])).mockResolvedValue(found([ME]))
    await press('Find relations')
    expect(screen.getByText('Vector is a prerequisite of Matrix')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to fetch')
    await press('Retry')
    expect(screen.getByText('Matrix contains Eigenvalue')).toBeInTheDocument()
    expect(api.startRelationSearch).toHaveBeenCalledTimes(1)
  })

  it.each([422, 500, 503])('starts a new search on Retry after a %i refusal', async (code) => {
    api.startRelationSearch.mockRejectedValueOnce(new ApiError('Search refused', code, 'Refused'))
    render(tree())
    await openDialog()
    api.listRelationSuggestions.mockClear()
    await press('Find relations')
    expect(api.listRelationSuggestions).not.toHaveBeenCalled()
    await press('Retry')
    expect(api.startRelationSearch).toHaveBeenCalledTimes(2)
  })

  it('sends only one request for two clicks before the start response', async () => {
    let answer!: (value: unknown) => void
    api.startRelationSearch.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    render(tree())
    const dialog = await openDialog()
    const start = within(dialog).getByRole('button', { name: 'Find relations' })
    act(() => {
      start.click()
      start.click()
    })
    expect(api.startRelationSearch).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Cancel search' })).not.toBeInTheDocument()
    await act(async () => answer({ task_id: 'job-1', status: 'pending' }))
    expect(screen.getByRole('button', { name: 'Cancel search' })).toBeEnabled()
  })

  it.each([
    [{ point_count: 1, suggested: 0 }, 'A search needs at least two knowledge points in the notes.'],
    [{ point_count: 5, suggested: 0 }, 'The search found no new relations.'],
  ])('explains a finished search with nothing to review: %o', async (result, message) => {
    api.getTaskStatus.mockResolvedValue(completed(result))
    render(tree())
    await openDialog()
    await press('Find relations')
    await poll()

    expect(screen.getByText(message)).toBeInTheDocument()
  })

  it.each([
    [
      'The model call failed: Upstream request timed out',
      '模型调用失败：上游请求超时。请重试或选择其他模型。',
      'The model call failed: Upstream request timed out. Try again, or choose another model.',
    ],
    [
      'Your notes could not be read right now. Nothing was changed or charged; try again.',
      '暂时无法读取笔记。未做任何更改，也未扣费。请稍后重试。',
      'Your notes could not be read right now. Nothing was changed or charged; try again.',
    ],
    [unknownError, unknownError, unknownError],
    ['', '查找关系失败。请稍后重试。', 'The relation search failed. Try again in a moment.'],
  ])('shows a failed task in the current language without another search: %s', async (message, chinese, english) => {
    api.getTaskStatus.mockResolvedValue(task({ status: 'failed', error_message: message }))
    const view = render(tree())
    await openDialog()
    await press('Find relations')
    await poll()

    setTestLanguage('zh')
    view.rerender(tree())
    expect(screen.getByRole('alert')).toHaveTextContent(chinese)
    expect(screen.getByRole('button', { name: '重试' })).toBeEnabled()

    setTestLanguage('en')
    view.rerender(tree())
    expect(screen.getByRole('alert')).toHaveTextContent(english)
    expect(api.startRelationSearch).toHaveBeenCalledTimes(1)
  })

  it('shows why a search failed and starts another one on Retry', async () => {
    api.getTaskStatus
      .mockResolvedValueOnce(task({ status: 'failed', error_message: 'The model did not answer' }))
      .mockResolvedValueOnce(completed({ suggested: 0 }))
    render(tree())
    await openDialog()
    await press('Find relations')
    await poll()
    expect(screen.getByRole('alert')).toHaveTextContent('The model did not answer')

    await press('Retry')
    await poll()

    expect(api.startRelationSearch).toHaveBeenCalledTimes(2)
    expect(screen.getByText('The search found no new relations.')).toBeInTheDocument()
  })

  it('reattaches to the running task on Retry after the status could not be read', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([], 'job-7'))
    api.getTaskStatus.mockRejectedValue(new ApiError('Bad gateway', 502, 'Bad Gateway'))
    render(tree())
    await openDialog()
    await act(() => vi.advanceTimersByTimeAsync(12_000))
    expect(screen.getByRole('alert')).toHaveTextContent('Bad gateway')

    api.getTaskStatus.mockReset()
    api.getTaskStatus.mockResolvedValue(completed({ suggested: 0 }))
    api.listRelationSuggestions.mockResolvedValueOnce(found([], 'job-7'))
    api.listRelationSuggestions.mockResolvedValue(found())
    await press('Retry')
    await poll()

    expect(api.startRelationSearch).not.toHaveBeenCalled()
    expect(api.getTaskStatus).toHaveBeenCalledWith('job-7', expect.anything())
    expect(screen.getByText('The search found no new relations.')).toBeInTheDocument()
  })

  it('offers a top-up when the balance is used up', async () => {
    api.startRelationSearch.mockRejectedValue(new ApiError('Insufficient tokens', 402, 'Payment Required'))
    render(tree())
    await openDialog()
    await press('Find relations')

    expect(screen.getByRole('alert')).toHaveTextContent('Insufficient tokens')
    expect(screen.getByRole('link', { name: 'token_low_balance_action' })).toHaveAttribute('href', '/tokens')
  })

  it('shows the server answer for a note that is gone', async () => {
    api.listRelationSuggestions.mockRejectedValue(new ApiError('Note not found', 404, 'Not Found'))
    api.startRelationSearch.mockRejectedValue(new ApiError('Note not found', 404, 'Not Found'))
    render(tree())
    await openDialog()

    expect(screen.getByRole('alert')).toHaveTextContent('Note not found')
  })

  it('reloads the list after a network error', async () => {
    api.listRelationSuggestions.mockRejectedValueOnce(new Error('Failed to fetch'))
    api.listRelationSuggestions.mockRejectedValueOnce(new Error('Failed to fetch'))
    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    render(tree())
    await openDialog()
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to fetch')

    await press('Retry')

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Vector is a prerequisite of Matrix')).toBeInTheDocument()
  })

  it('keeps a blocked suggestion from being accepted, also by Accept all, but lets it be rejected', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM, ME, EV]))
    render(tree())
    await openDialog()
    const accept = screen.getByRole('button', { name: 'Accept: Eigenvalue is a prerequisite of Vector' })
    expect(accept).toBeDisabled()
    expect(accept).toHaveAccessibleDescription('Cannot be accepted: it would create a cycle.')
    api.decideRelations.mockResolvedValue(decided({ accepted: [ref(VM), ref(ME)] }))
    api.listRelationSuggestions.mockResolvedValue(found([EV]))

    await press('Accept all')

    expect(api.decideRelations).toHaveBeenCalledWith({ accept: [ref(VM), ref(ME)], reject: [] })
    expect(onGraphChanged).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Reject: Eigenvalue is a prerequisite of Vector' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Accept all' })).toBeDisabled()
  })

  it('reads the list again after an acceptance, so newly blocked suggestions say so', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM, ME]))
    render(tree())
    await openDialog()
    api.decideRelations.mockResolvedValue(decided({ accepted: [ref(VM)] }))
    api.listRelationSuggestions.mockResolvedValue(found([{ ...ME, blocked_reason: 'too_many_prerequisites' }]))

    await press('Accept: Vector is a prerequisite of Matrix')

    expect(screen.queryByText('Vector is a prerequisite of Matrix')).not.toBeInTheDocument()
    expect(
      screen.getByText('Cannot be accepted: this point already has the most prerequisites allowed.'),
    ).toBeInTheDocument()
  })

  it('marks a suggestion the decision refused, also when the list cannot be read again', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    render(tree())
    await openDialog()
    api.decideRelations.mockResolvedValue(decided({ blocked: [{ ...ref(VM), reason: 'cycle' }] }))
    api.listRelationSuggestions.mockRejectedValue(new Error('Failed to fetch'))

    await press('Accept: Vector is a prerequisite of Matrix')

    const accept = screen.getByRole('button', { name: 'Accept: Vector is a prerequisite of Matrix' })
    expect(accept).toBeDisabled()
    expect(accept).toHaveAccessibleDescription('Cannot be accepted: it would create a cycle.')
    expect(onGraphChanged).not.toHaveBeenCalled()
  })

  it('accepts what it can with Accept all and marks the refused ones', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM, ME]))
    render(tree())
    await openDialog()
    api.decideRelations.mockResolvedValue(
      decided({ accepted: [ref(VM)], blocked: [{ ...ref(ME), reason: 'too_many_prerequisites' }] }),
    )
    // A list that does not know about the refusal yet must not hide it.
    api.listRelationSuggestions.mockResolvedValue(found([ME]))

    await press('Accept all')

    expect(screen.queryByText('Vector is a prerequisite of Matrix')).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Accept: Matrix contains Eigenvalue' }),
    ).toHaveAccessibleDescription('Cannot be accepted: this point already has the most prerequisites allowed.')
    expect(screen.getByRole('button', { name: 'Accept all' })).toBeDisabled()
    expect(onGraphChanged).toHaveBeenCalledTimes(1)
  })

  it('leaves the map alone on a rejection', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    render(tree())
    await openDialog()
    api.decideRelations.mockResolvedValue(decided({ rejected: [ref(VM)] }))
    api.listRelationSuggestions.mockResolvedValue(found())

    await press('Reject: Vector is a prerequisite of Matrix')

    expect(api.decideRelations).toHaveBeenCalledWith({ accept: [], reject: [ref(VM)] })
    expect(onGraphChanged).not.toHaveBeenCalled()
  })

  it('says when a suggestion was settled elsewhere and reads the map again', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    render(tree())
    await openDialog()
    api.decideRelations.mockResolvedValue(decided({ stale: [ref(VM)] }))
    api.listRelationSuggestions.mockResolvedValue(found())

    await press('Accept: Vector is a prerequisite of Matrix')

    expect(screen.getByText(SETTLED_ELSEWHERE)).toBeInTheDocument()
    expect(screen.queryByText('Vector is a prerequisite of Matrix')).not.toBeInTheDocument()
    expect(onGraphChanged).toHaveBeenCalledTimes(1)
  })

  it('shows the evidence that replaced a stale suggestion and decides on that version', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    render(tree())
    await openDialog()
    const replaced = { ...VM, confidence: 10, quote: 'A Matrix stacks Vectors.', version: 'Vector-Matrix-2' }
    api.decideRelations.mockResolvedValue(decided({ stale: [ref(VM)] }))
    api.listRelationSuggestions.mockResolvedValue(found([replaced]))

    await press('Accept: Vector is a prerequisite of Matrix')
    expect(screen.getByText('A Matrix stacks Vectors.')).toBeInTheDocument()
    await press('Accept: Vector is a prerequisite of Matrix')

    expect(api.decideRelations).toHaveBeenLastCalledWith({ accept: [ref(replaced)], reject: [] })
  })

  it('calls the list up to date only once it was read again', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM, ME]))
    render(tree())
    await openDialog()
    api.decideRelations.mockResolvedValue(decided({ stale: [ref(VM)] }))
    api.listRelationSuggestions.mockRejectedValue(new Error('Failed to fetch'))

    await press('Accept: Vector is a prerequisite of Matrix')
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to fetch')
    expect(screen.queryByText(SETTLED_ELSEWHERE)).not.toBeInTheDocument()

    api.listRelationSuggestions.mockResolvedValue(found([ME]))
    await press('Retry')

    expect(screen.getByText(SETTLED_ELSEWHERE)).toBeInTheDocument()
  })

  it('keeps an outdated list readable but undecidable until it is read again', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    render(tree())
    await openDialog()
    api.getTaskStatus.mockResolvedValue(completed({ suggested: 0 }))
    api.listRelationSuggestions.mockRejectedValue(new Error('Failed to fetch'))
    await press('Find relations')
    await poll()

    expect(screen.getByRole('alert')).toHaveTextContent(
      'The list could not be updated. It may be out of date. Failed to fetch',
    )
    expect(screen.getByText('Matrix builds on Vector.')).toBeInTheDocument()
    expectDecisions([VM], false)

    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    await press('Retry')

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expectDecisions([VM], true)
  })

  it('offers no decision on the rest of the list when it cannot be read after an acceptance', async () => {
    const MV = suggestion('Matrix', 'Vector')
    api.listRelationSuggestions.mockResolvedValue(found([VM, MV]))
    render(tree())
    await openDialog()
    api.decideRelations.mockResolvedValue(decided({ accepted: [ref(VM)] }))
    api.listRelationSuggestions.mockRejectedValue(new Error('Failed to fetch'))

    await press('Accept: Vector is a prerequisite of Matrix')

    expect(screen.getByRole('alert')).toHaveTextContent('Failed to fetch')
    expectDecisions([MV], false)
  })

  it('holds decisions while the list is being read again', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    render(tree())
    await openDialog()
    api.getTaskStatus.mockResolvedValue(completed({ suggested: 1 }))
    let answer: (value: unknown) => void = () => undefined
    api.listRelationSuggestions.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await press('Find relations')
    await poll()

    expectDecisions([VM], false)

    await act(async () => answer(found([VM, ME])))
    expectDecisions([VM, ME], true)
  })

  it('shows a failed decision and keeps the suggestion', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    render(tree())
    await openDialog()
    api.decideRelations.mockRejectedValue(new Error('Failed to fetch'))

    await press('Accept: Vector is a prerequisite of Matrix')

    expect(screen.getByRole('alert')).toHaveTextContent('Failed to fetch')
    expect(screen.getByRole('button', { name: 'Accept: Vector is a prerequisite of Matrix' })).toBeEnabled()
  })

  it('re-reads the map when the answer to an acceptance is lost', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    render(tree())
    await openDialog()
    api.decideRelations.mockRejectedValue(new Error('Failed to fetch'))
    api.listRelationSuggestions.mockResolvedValue(found())

    await press('Accept: Vector is a prerequisite of Matrix')

    expect(onGraphChanged).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a lost answer', new Error('Failed to fetch')],
    ['a request timeout', new ApiError('Request Timeout', 408, 'Request Timeout')],
    ['a server error', new ApiError('Service unavailable', 503, 'Service Unavailable')],
  ])('reads the map and the list again after %s to a rejection', async (_, failure) => {
    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    render(tree())
    await openDialog()
    api.decideRelations.mockRejectedValue(failure)
    api.listRelationSuggestions.mockResolvedValue(found())

    await press('Reject: Vector is a prerequisite of Matrix')

    expect(onGraphChanged).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Vector is a prerequisite of Matrix')).not.toBeInTheDocument()
  })

  it('leaves the map alone when the server refuses a decision', async () => {
    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    render(tree())
    await openDialog()
    api.decideRelations.mockRejectedValue(new ApiError('Invalid decision', 422, 'Unprocessable Entity'))

    await press('Accept: Vector is a prerequisite of Matrix')

    expect(screen.getByRole('alert')).toHaveTextContent('Invalid decision')
    expect(onGraphChanged).not.toHaveBeenCalled()
  })

  it('ends a search whose worker was lost and offers another one', async () => {
    api.listRelationSuggestions.mockResolvedValueOnce(found([], 'job-7'))
    api.getTaskStatus.mockResolvedValue(
      task({ status: 'timed_out', error_message: 'The task stopped responding' }),
    )
    render(tree())
    await openDialog()
    await poll()

    expect(screen.getByRole('alert')).toHaveTextContent('The task stopped responding')
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()

    await press('Search again')

    expect(api.startRelationSearch).toHaveBeenCalledTimes(1)
  })

  it('sends more than 200 decisions in batches', async () => {
    const many = Array.from({ length: 201 }, (_, index) => suggestion(`A${index}`, `B${index}`))
    api.listRelationSuggestions.mockResolvedValue(found(many))
    render(tree())
    await openDialog()

    await press('Accept all')

    expect(api.decideRelations.mock.calls.map(([body]) => body.accept.length)).toEqual([200, 1])
  })

  it('keeps following the task while closed and returns focus to the button', async () => {
    api.getTaskStatus.mockResolvedValue(completed({ suggested: 1 }))
    render(tree())
    await openDialog()
    await press('Find relations')

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger()).toHaveFocus()
    api.listRelationSuggestions.mockResolvedValue(found([VM]))
    await poll()

    expect(trigger()).toHaveTextContent('1 suggestions to review')
  })

  it('keeps Tab inside the dialog', async () => {
    render(tree())
    const dialog = await openDialog()

    for (let step = 0; step < 5; step += 1) {
      await user.tab()
      expect(dialog).toContainElement(document.activeElement as HTMLElement)
    }
  })

  it('stops polling and drops late answers when the scope changes', async () => {
    let answer: (value: unknown) => void = () => undefined
    api.listRelationSuggestions.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    api.listRelationSuggestions.mockResolvedValue(found([], 'job-2'))
    api.getTaskStatus.mockResolvedValue(task())
    const view = render(tree('task-1'))
    view.rerender(tree('task-2'))
    await act(async () => answer(found([VM], 'job-1')))
    await poll()

    expect(trigger()).not.toHaveTextContent('suggestions to review')
    expect(api.getTaskStatus.mock.calls.map(([id]) => id)).toEqual(['job-2'])

    view.unmount()
    await act(() => vi.advanceTimersByTimeAsync(20_000))
    expect(api.getTaskStatus).toHaveBeenCalledTimes(1)
  })

  it('tags the Chinese paragraph in a mixed-language quote', async () => {
    const text = '请解释这个标题里的骨字。\n人体の骨格構造と関節運動について'
    api.listRelationSuggestions.mockResolvedValue(found([suggestion('Vector', 'Matrix', { quote: text })]))
    render(tree())
    await openDialog()
    const chinese = screen.getByText('请解释这个标题里的骨字。')
    const quote = chinese.closest('blockquote')
    expect(quote).toHaveAttribute('lang', 'ja')
    expect(chinese).toHaveAttribute('lang', 'zh-CN')
    expect(quote?.textContent).toBe(text)
  })
})
