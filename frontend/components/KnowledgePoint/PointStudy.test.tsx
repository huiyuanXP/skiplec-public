import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { setAccountSession } from '@/lib/accountSession'
import type { SlotRender } from '@/platform/slots'
import { ApiError } from '@/services/api/client'
import type { KnowledgeAnswer, KnowledgePointDetail, PointExplanation } from '@/services/api/knowledgeApi'
import { setTestLanguage } from '@/test/localeI18n'
import { renderSlotTree } from '@/test/slotHarness'
import { PointEvidence } from './PointEvidence'
import { PointStudy } from './PointStudy'
import { usePointDetail } from './usePointDetail'

const { api, notifications } = vi.hoisted(() => ({
  api: {
    getKnowledgePoint: vi.fn(),
    explainKnowledgePoint: vi.fn(),
    restoreKnowledgeExplanation: vi.fn(),
    setKnowledgeMastery: vi.fn(),
    undoKnowledgeMastery: vi.fn(),
    deleteKnowledgePoint: vi.fn(),
    restoreTrashItem: vi.fn(),
  },
  notifications: { notifySuccess: vi.fn(), notifyError: vi.fn() },
}))

vi.mock('@/services/api', () => ({ apiService: api, API_BASE_URL: '/api' }))
vi.mock('@/components/NotificationSystem', () => ({ useTaskNotifications: () => notifications }))
vi.mock('react-i18next', () => import('@/test/localeI18n'))

const detail: KnowledgePointDetail = {
  id: 'p1', term: '梯度 Gradient', definition: 'Rate of change', kind: 'concept', version: '1',
  mastery: 30, mastery_source: 'computed', needs_attention: true, review_step: 0, next_review_at: null,
  source_task_id: 'n1', created_at: '', updated_at: '', answers: [], answers_truncated: false,
  explanation: null, explanation_unavailable: false, changes: [],
}
const saved: PointExplanation = {
  id: 'e1', text: '**Gradient explained**', created_at: '', stale: false, has_previous: false,
}
const options = { taskId: 'n1', onChanged: vi.fn() }
const host = {
  taskId: 'n1', close: vi.fn(), openPanel: vi.fn(), isPanelVisible: () => false, setUrlNode: vi.fn(), mobilePanel: null,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function Study({ renderSlot, defaultOpen }: { renderSlot: SlotRender; defaultOpen?: boolean }) {
  const point = usePointDetail('p1', options)
  return point.detail && (
    <PointStudy
      detail={point.detail}
      explanation={point.explanation}
      explaining={point.explaining}
      error={point.error}
      onExplain={point.explain}
      onRestore={point.restoreExplanation}
      renderSlot={renderSlot}
      host={host}
      defaultOpen={defaultOpen}
    />
  )
}

function mountStudy(defaultOpen = false) {
  return renderSlotTree(({ renderSlot }) => <Study renderSlot={renderSlot} defaultOpen={defaultOpen} />, { optional: false })
}

beforeEach(() => {
  vi.resetAllMocks()
  setAccountSession(null)
  setAccountSession('reader')
  api.getKnowledgePoint.mockResolvedValue(detail)
})

it('keeps one generation across remounts and ignores a late detail read', async () => {
  const generation = deferred<PointExplanation>()
  const refresh = deferred<KnowledgePointDetail>()
  api.explainKnowledgePoint.mockReturnValue(generation.promise)
  const first = mountStudy()
  const button = await screen.findByRole('button', { name: 'Explain in detail' })
  expect(screen.getByText('This action calls a model and generates usage.')).toBeVisible()
  fireEvent.click(button)
  fireEvent.click(button)
  expect(api.explainKnowledgePoint).toHaveBeenCalledTimes(1)
  expect(api.explainKnowledgePoint).toHaveBeenCalledWith('p1', { replaces: null, task_id: 'n1', language: 'en' })
  first.unmount()
  api.getKnowledgePoint.mockReturnValue(refresh.promise)
  mountStudy()
  expect(screen.getByRole('button', { name: 'Explaining…' })).toBeDisabled()
  expect(screen.queryByText('This action calls a model and generates usage.')).toBeNull()
  await act(async () => generation.resolve(saved))
  await act(async () => refresh.resolve(detail))
  expect(screen.getByText('Gradient explained').tagName).toBe('STRONG')
  expect(screen.getByRole('button', { name: 'Hide explanation' })).toHaveAttribute('aria-expanded', 'true')
  expect(options.onChanged).toHaveBeenCalledTimes(1)
})

it('explains a failure in the UI language and retries on click', async () => {
  setTestLanguage('zh')
  api.explainKnowledgePoint.mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValueOnce(saved)
  mountStudy()
  fireEvent.click(await screen.findByRole('button', { name: '详细解释' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('网络请求失败')
  expect(screen.getByText('此操作会调用模型并产生用量。')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '详细解释' }))
  expect(await screen.findByText('Gradient explained')).toBeVisible()
  expect(api.explainKnowledgePoint).toHaveBeenLastCalledWith('p1', { replaces: null, task_id: 'n1', language: 'zh' })
  expect(screen.queryByRole('alert')).toBeNull()
})

it('toggles an existing explanation locally, regenerates and swaps back', async () => {
  api.getKnowledgePoint.mockResolvedValue({ ...detail, explanation: { ...saved, stale: true } })
  api.explainKnowledgePoint.mockResolvedValue({ ...saved, id: 'e2', text: 'New version', has_previous: true })
  api.restoreKnowledgeExplanation.mockResolvedValue(saved)
  mountStudy()
  const toggle = await screen.findByRole('button', { name: 'Explain in detail' })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(toggle)
  expect(screen.getByText('The definition changed after this was written.')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Hide explanation' }))
  expect(screen.queryByText('Gradient explained')).toBeNull()
  fireEvent.click(toggle)
  expect(api.explainKnowledgePoint).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }))
  expect(await screen.findByText('New version')).toBeVisible()
  expect(api.explainKnowledgePoint).toHaveBeenCalledWith('p1', expect.objectContaining({ replaces: 'e1' }))
  fireEvent.click(screen.getByRole('button', { name: 'Use previous version' }))
  expect(await screen.findByText('Gradient explained')).toBeVisible()
  expect(api.restoreKnowledgeExplanation).toHaveBeenCalledWith('p1', 'e2')
  expect(options.onChanged).toHaveBeenCalledTimes(2)
})

it('reloads an unavailable explanation without charging for a new one', async () => {
  api.getKnowledgePoint.mockResolvedValueOnce({ ...detail, explanation_unavailable: true })
    .mockResolvedValueOnce({ ...detail, explanation: saved })
  mountStudy(true)
  expect(await screen.findByText('The saved explanation could not be loaded.')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Explain in detail' }))
  expect(await screen.findByText('Gradient explained')).toBeVisible()
  expect(api.explainKnowledgePoint).not.toHaveBeenCalled()
})

it('deduplicates simultaneous requests from both surfaces and renders the saved result open on the page', async () => {
  const generation = deferred<PointExplanation>()
  api.explainKnowledgePoint.mockReturnValue(generation.promise)
  const first = renderHook(() => usePointDetail('p1', options))
  await waitFor(() => expect(first.result.current.detail).toEqual(detail))
  const second = renderHook(() => usePointDetail('p1', options))
  act(() => {
    first.result.current.explain(null)
    second.result.current.explain(null)
  })
  expect(api.explainKnowledgePoint).toHaveBeenCalledTimes(1)
  first.unmount()
  second.unmount()
  await act(async () => generation.resolve(saved))
  api.getKnowledgePoint.mockResolvedValue({ ...detail, explanation: saved })
  mountStudy(true)
  expect(await screen.findByText('Gradient explained')).toBeVisible()
  expect(options.onChanged).toHaveBeenCalledTimes(1)
})

it('clears a cached point when the server confirms it no longer exists', async () => {
  const { result } = renderHook(() => usePointDetail('p1', options))
  await waitFor(() => expect(result.current.detail).toEqual(detail))
  api.getKnowledgePoint.mockRejectedValueOnce(new ApiError('Point not found', 404, 'Not Found'))
  await act(() => result.current.reload())
  expect(result.current.loadError).toBe('Point not found')
  expect(result.current.detail).toBeNull()
})

it('drops cached detail, pending reads and generation results on account change', async () => {
  const generation = deferred<PointExplanation>()
  const refresh = deferred<KnowledgePointDetail>()
  const next = deferred<KnowledgePointDetail>()
  api.explainKnowledgePoint.mockReturnValue(generation.promise)
  const { result } = renderHook(() => usePointDetail('p1', options))
  await waitFor(() => expect(result.current.detail).toEqual(detail))
  api.getKnowledgePoint.mockReturnValueOnce(refresh.promise).mockReturnValueOnce(next.promise)
  act(() => {
    result.current.explain(null)
    void result.current.reload()
  })
  act(() => setAccountSession('other'))
  await act(async () => {
    generation.resolve(saved)
    refresh.resolve(detail)
  })
  expect(result.current.detail).toBeNull()
  expect(result.current.explaining).toBe(false)
  expect(result.current.explanation).toBeNull()
  expect(options.onChanged).not.toHaveBeenCalled()
  await act(async () => next.resolve({ ...detail, term: 'Other' }))
  expect(result.current.detail?.term).toBe('Other')
})

const undo = { before: { mastery: 30 }, after: { mastery: 100 } }

async function markAndClose() {
  api.setKnowledgeMastery.mockResolvedValue({ ...detail, mastery: 100, undo })
  const { result, unmount } = renderHook(() => usePointDetail('p1', options))
  await waitFor(() => expect(result.current.detail).toEqual(detail))
  await act(() => result.current.setMastery('mark_mastered'))
  expect(result.current.detail?.mastery).toBe(100)
  unmount()
  const [title, term, , action] = notifications.notifySuccess.mock.calls[0]
  expect([title, term, action.label]).toEqual(['Marked as mastered', detail.term, 'Undo'])
  return action.onClick
}

it('keeps the new explanation and the refreshed mistakes when reset overlaps generation', async () => {
  const generation = deferred<PointExplanation>()
  const refresh = deferred<KnowledgePointDetail>()
  const answer = { id: 'q1', correct: false, counts_toward_mastery: true } as KnowledgeAnswer
  api.getKnowledgePoint.mockResolvedValueOnce({ ...detail, answers: [answer] }).mockReturnValueOnce(refresh.promise)
  api.explainKnowledgePoint.mockReturnValue(generation.promise)
  api.setKnowledgeMastery.mockResolvedValue({ id: 'p1', term: detail.term, mastery: 0, undo })
  const { result } = renderHook(() => usePointDetail('p1', options))
  await waitFor(() => expect(result.current.detail?.answers).toEqual([answer]))
  act(() => result.current.explain(null))
  await act(() => result.current.setMastery('reset'))
  await act(async () => generation.resolve(saved))
  await act(async () => refresh.resolve({
    ...detail, mastery: 0, answers: [{ ...answer, counts_toward_mastery: false }],
  }))
  expect(result.current.detail?.answers[0].counts_toward_mastery).toBe(false)
  expect(result.current.explanation).toEqual(saved)
})

it('undoes mastery from the notification after the card closes', async () => {
  const revert = await markAndClose()
  api.undoKnowledgeMastery.mockResolvedValue(detail)
  await revert()
  expect(api.undoKnowledgeMastery).toHaveBeenCalledWith('p1', undo)
  expect(options.onChanged).toHaveBeenCalledTimes(2)
})

it('reports a conflicting undo after the card closes', async () => {
  const revert = await markAndClose()
  api.undoKnowledgeMastery.mockRejectedValue(new ApiError('Mastery changed since then', 409, 'Conflict'))
  await revert()
  expect(notifications.notifyError).toHaveBeenCalledWith('Task Failed', expect.stringContaining('Mastery changed since then'))
  expect(options.onChanged).toHaveBeenCalledTimes(1)
})

it('keeps failed deletes visible and restores successful deletes from Trash', async () => {
  const { result, unmount } = renderHook(() => usePointDetail('p1', options))
  await waitFor(() => expect(result.current.detail).toEqual(detail))
  api.deleteKnowledgePoint.mockRejectedValueOnce(new Error('Cannot delete')).mockResolvedValueOnce({ success: true })
  await act(async () => { expect(await result.current.remove()).toBe(false) })
  expect(result.current.error).toBe('Cannot delete')
  expect(result.current.detail).toEqual(detail)
  await act(async () => { expect(await result.current.remove()).toBe(true) })
  expect(result.current.detail).toBeNull()
  unmount()
  await notifications.notifySuccess.mock.calls[0][3].onClick()
  expect(api.restoreTrashItem).toHaveBeenCalledWith('knowledge_point', 'p1')
  expect(options.onChanged).toHaveBeenCalledTimes(2)
})

it('discloses only the last three mistakes that count toward mastery', () => {
  const answers = [1, 2, 3, 4, 5, 6].map((n) => ({
    id: String(n), stem: `Question ${n}`, correct: n === 5, counts_toward_mastery: n !== 6,
  } as KnowledgeAnswer))
  render(<PointEvidence detail={{ ...detail, mastery: 100, answers }} />)
  expect(screen.getByText('Review due')).toBeVisible()
  expect(screen.getByText('Recent mistakes')).not.toBeVisible()
  fireEvent.click(screen.getByText('Mastery and mistakes'))
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')
  expect(screen.getAllByText(/^Question/).map((item) => item.textContent)).toEqual(['Question 2', 'Question 3', 'Question 4'])
})
