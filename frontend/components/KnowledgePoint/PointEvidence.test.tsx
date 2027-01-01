import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { KnowledgeAnswer, KnowledgePointDetail, LoggedAnswer } from '@/services/api/knowledgeApi'
import { LastMistake, PointEvidence, ReviewDue } from './PointEvidence'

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

const detail: KnowledgePointDetail = {
  id: 'p1',
  term: '梯度 Gradient',
  definition: 'Rate of change',
  kind: 'concept',
  version: '1',
  mastery: 100,
  mastery_level: 'mastered',
  mastery_source: 'computed',
  needs_attention: false,
  review_step: 0,
  next_review_at: null,
  source_task_id: 'n1',
  created_at: '',
  updated_at: '',
  answers: [],
  answers_truncated: false,
  explanation: null,
  explanation_unavailable: false,
  explaining: false,
  changes: [],
}

function mistake(id: string, overrides: Partial<KnowledgeAnswer> = {}): KnowledgeAnswer {
  return {
    id,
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

function logged(answer: KnowledgeAnswer): LoggedAnswer {
  return { ...answer, point_id: detail.id, term: detail.term }
}

function openDetails() {
  fireEvent.click(screen.getByText('Mastery and mistakes'))
}

beforeEach(() => {
  vi.clearAllMocks()
  api.listKnowledgeAnswers.mockResolvedValue({ items: [], total: 0 })
  api.voidKnowledgeAnswer.mockResolvedValue({ point: {}, answer_id: 'a1', voided: false })
})

it('hides All mistakes when no mistake is recorded and the list is complete', () => {
  render(<PointEvidence detail={{ ...detail, answers: [{ ...mistake('a1'), correct: true }] }} />)
  openDetails()
  expect(screen.queryByRole('button', { name: 'All mistakes' })).toBeNull()
})

it('offers All mistakes when only voided mistakes remain and opens the dialog for the point', async () => {
  const voided = mistake('a1', { voided_at: '2026-12-02T00:00:00Z', counts_toward_mastery: false })
  api.listKnowledgeAnswers.mockResolvedValue({ items: [logged(voided)], total: 1 })
  const onChanged = vi.fn()
  render(<PointEvidence detail={{ ...detail, answers: [voided] }} onChanged={onChanged} />)
  openDetails()

  expect(screen.queryByText('Recent mistakes')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'All mistakes' }))
  expect(await screen.findByRole('dialog', { name: 'All mistakes: 梯度 Gradient' })).toBeVisible()
  expect(api.listKnowledgeAnswers).toHaveBeenCalledWith({ pointId: 'p1', wrongOnly: true, limit: 20, offset: 0 })

  const row = screen.getByRole('listitem')
  expect(within(row).getByRole('button', { name: 'Count it again' })).toBeInTheDocument()
  fireEvent.click(within(row).getByRole('button', { name: 'Count it again' }))
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
  expect(api.voidKnowledgeAnswer).toHaveBeenCalledWith('p1', 'a1', false)
  expect(within(screen.getByRole('listitem')).getByRole('button', { name: "Doesn't count" })).toBeInTheDocument()
})

it('offers All mistakes when answers are truncated even without a wrong answer in the returned list', () => {
  render(
    <PointEvidence detail={{ ...detail, answers: [{ ...mistake('a1'), correct: true }], answers_truncated: true }} />,
  )
  openDetails()
  expect(screen.getByRole('button', { name: 'All mistakes' })).toBeInTheDocument()
})

it('lists recent counted mistakes while offering every mistake below them', () => {
  const counted = mistake('a1')
  const voided = mistake('a2', { voided_at: '2026-12-02T00:00:00Z', counts_toward_mastery: false })
  render(<PointEvidence detail={{ ...detail, answers: [counted, voided] }} />)
  openDetails()

  expect(screen.getByText('Recent mistakes')).toBeVisible()
  expect(screen.getAllByText(/^Question/).map((node) => node.textContent)).toEqual(['Question a1'])
  expect(screen.getByRole('button', { name: 'All mistakes' })).toBeInTheDocument()
})

it('voids a mistake from the dialog when the host passes no onChanged', async () => {
  const counted = mistake('a1')
  api.listKnowledgeAnswers.mockResolvedValue({ items: [logged(counted)], total: 1 })
  api.voidKnowledgeAnswer.mockResolvedValue({ point: {}, answer_id: 'a1', voided: true })
  render(<PointEvidence detail={{ ...detail, answers: [counted] }} />)
  openDetails()

  fireEvent.click(screen.getByRole('button', { name: 'All mistakes' }))
  fireEvent.click(await screen.findByRole('button', { name: "Doesn't count" }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Count it again' })).toBeEnabled())
  expect(api.voidKnowledgeAnswer).toHaveBeenCalledWith('p1', 'a1', true)
  expect(screen.getByText('Not counted toward mastery')).toBeVisible()
})

it('closes the dialog and returns to the summary', async () => {
  render(<PointEvidence detail={{ ...detail, answers: [mistake('a1')] }} />)
  openDetails()

  fireEvent.click(screen.getByRole('button', { name: 'All mistakes' }))
  expect(await screen.findByRole('dialog')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('shows the last wrong answer that counts toward mastery', () => {
  const answers = [
    mistake('a1'),
    mistake('a2', { correct: true, error_cause: null }),
    mistake('a3', { counts_toward_mastery: false, voided_at: '2026-12-02T00:00:00Z' }),
    mistake('a4', { error_cause: 'application_error' }),
  ]
  render(<LastMistake detail={{ ...detail, answers }} />)
  const section = screen.getByRole('region', { name: 'Last mistake' })
  expect(section).toHaveTextContent('Question a4')
  expect(section).toHaveTextContent('Your answer: Answer a4')
  expect(section).toHaveTextContent('Correct answer: Expected a4')
  expect(within(section).getByText('Application error')).toBeVisible()
  expect(section).not.toHaveTextContent('Question a1')
})

it('renders no last mistake when no wrong answer counts toward mastery', () => {
  const answers = [
    mistake('a1', { correct: true, error_cause: null }),
    mistake('a2', { counts_toward_mastery: false, voided_at: '2026-12-02T00:00:00Z' }),
  ]
  const { container } = render(<LastMistake detail={{ ...detail, answers }} />)
  expect(container).toBeEmptyDOMElement()
})

it('offers Review now only for a mastered point whose review is due', () => {
  const onReview = vi.fn()
  const { rerender } = render(
    <ReviewDue detail={{ mastery_level: 'mastered', needs_attention: true }} onReview={onReview} />,
  )
  expect(screen.getByText('Time to review')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Review now' }))
  expect(onReview).toHaveBeenCalledTimes(1)

  rerender(<ReviewDue detail={{ mastery_level: 'mastered', needs_attention: false }} onReview={onReview} />)
  expect(screen.queryByText('Time to review')).toBeNull()

  rerender(<ReviewDue detail={{ mastery_level: 'partial', needs_attention: true }} onReview={onReview} />)
  expect(screen.queryByRole('button', { name: 'Review now' })).toBeNull()

  rerender(<ReviewDue detail={{ mastery_level: 'mastered', needs_attention: true }} onReview={onReview} disabled />)
  expect(screen.getByRole('button', { name: 'Review now' })).toBeDisabled()
})

