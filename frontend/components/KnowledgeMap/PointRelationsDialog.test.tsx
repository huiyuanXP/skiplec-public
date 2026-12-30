import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PointRelation } from '../../services/api/knowledgeApi'
import { PointRelationsDialog } from './PointRelationsDialog'
import { testChineseErrors } from '@/test/localeI18n'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

const { api, captureError } = vi.hoisted(() => ({
  api: {
    listPointRelations: vi.fn(),
    deleteRelation: vi.fn(),
    getKnowledgePrerequisites: vi.fn(),
    setKnowledgePrerequisites: vi.fn(),
    getKnowledgePoint: vi.fn(),
    listKnowledgePoints: vi.fn(),
    restoreTrashItem: vi.fn(),
  },
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
}))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))
vi.mock('../../lib/errors', () => ({ captureError }))

import { ApiError } from '../../services/api'
import { StalePrerequisitesError } from '../../services/api/knowledgeApi'

const MATRIX = { id: 'm', term: 'Matrix' }
const RELATIONS: PointRelation[] = [
  {
    kind: 'prerequisite',
    from: { id: 'v', term: 'Vector' },
    to: MATRIX,
    source: 'manual',
    confidence: null,
    quote: null,
    quote_task_id: null,
  },
  {
    kind: 'similar',
    from: MATRIX,
    to: { id: 't', term: 'Tensor' },
    source: 'model',
    confidence: 72,
    quote: 'A tensor generalises a matrix.',
    quote_task_id: 'task-1',
  },
]

const onChanged = vi.fn()
const onClose = vi.fn()
const renderDialog = () => render(<PointRelationsDialog point={MATRIX} onClose={onClose} onChanged={onChanged} />)
const click = (name: string) => userEvent.click(screen.getByRole('button', { name }))

describe('PointRelationsDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.setKnowledgePrerequisites.mockReset()
    api.listPointRelations.mockResolvedValue({ point_id: 'm', relations: RELATIONS })
    api.deleteRelation.mockResolvedValue({ deleted: true, trash_id: 'trash-1' })
    api.restoreTrashItem.mockResolvedValue({ success: true })
    api.getKnowledgePrerequisites.mockResolvedValue({ point_id: 'm', prerequisite_ids: ['v'] })
    api.getKnowledgePoint.mockImplementation((id: string) => Promise.resolve({ id, term: id.toUpperCase() }))
    api.listKnowledgePoints.mockResolvedValue({ items: [{ id: 's', term: 'Scalar' }], total: 1 })
  })

  testChineseErrors('loading relations', async (message, expected) => {
    api.listPointRelations.mockRejectedValueOnce(new Error(message))
    renderDialog()
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  testChineseErrors('restoring a removed relation', async (message, expected) => {
    api.restoreTrashItem.mockRejectedValueOnce(new Error(message))
    renderDialog()
    await userEvent.click(await screen.findByRole('button', { name: /^移除: .*Tensor/ }))
    await userEvent.click(await screen.findByRole('button', { name: /^撤销:/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('从废纸篓恢复失败。' + expected)
  })

  testChineseErrors('loading prerequisites', async (message, expected) => {
    api.getKnowledgePrerequisites.mockRejectedValueOnce(new Error(message))
    renderDialog()
    await click('编辑先修')
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  testChineseErrors('searching for a prerequisite in the point picker', async (message, expected) => {
    api.listKnowledgePoints.mockRejectedValueOnce(new Error(message))
    renderDialog()
    await click('编辑先修')
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('lists every accepted relation with its source, confidence and quote', async () => {
    renderDialog()

    expect(await screen.findByText('Vector is a prerequisite of Matrix')).toBeInTheDocument()
    expect(screen.getByText('Added by you')).toBeInTheDocument()
    expect(screen.getByText('Matrix is similar to Tensor')).toBeInTheDocument()
    expect(screen.getByText('Suggested by the model, confidence 72%')).toBeInTheDocument()
    expect(screen.getByText('A tensor generalises a matrix.')).toBeInTheDocument()
  })

  it('removes one relation and reports the change', async () => {
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')

    await click('Remove: Matrix is similar to Tensor')

    expect(api.deleteRelation).toHaveBeenCalledWith({ kind: 'similar', from_id: 'm', to_id: 't' })
    await waitFor(() => expect(screen.queryByText('Matrix is similar to Tensor')).not.toBeInTheDocument())
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('reads the list again when the relation was already removed', async () => {
    api.deleteRelation.mockRejectedValue(new ApiError('Relation not found', 404, 'Not Found'))
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')
    api.listPointRelations.mockResolvedValue({ point_id: 'm', relations: [] })

    await click('Remove: Matrix is similar to Tensor')

    expect(await screen.findByText('No relations yet.')).toBeInTheDocument()
    expect(screen.getByText('That relation was already removed.')).toBeInTheDocument()
  })

  it('keeps the relation and shows the error when the server refuses the removal', async () => {
    api.deleteRelation.mockRejectedValue(new ApiError('Not allowed', 403, 'Forbidden'))
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')

    await click('Remove: Matrix is similar to Tensor')

    expect(await screen.findByRole('alert')).toHaveTextContent('Not allowed')
    expect(screen.getByText('Matrix is similar to Tensor')).toBeInTheDocument()
    expect(onChanged).not.toHaveBeenCalled()
    expect(api.listPointRelations).toHaveBeenCalledTimes(1)
  })

  it('reads the map and the relations again when the answer to a removal is lost', async () => {
    api.deleteRelation.mockRejectedValue(new Error('Failed to fetch'))
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')
    api.listPointRelations.mockResolvedValue({ point_id: 'm', relations: [RELATIONS[0]] })

    await click('Remove: Matrix is similar to Tensor')

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch')
    await waitFor(() => expect(screen.queryByText('Matrix is similar to Tensor')).not.toBeInTheDocument())
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('brings a removed relation back with Undo, reachable by keyboard inside the dialog', async () => {
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')
    api.listPointRelations.mockResolvedValue({ point_id: 'm', relations: [RELATIONS[0]] })
    await click('Remove: Matrix is similar to Tensor')
    const undo = await screen.findByRole('button', { name: 'Undo: Removed: Matrix is similar to Tensor' })
    api.listPointRelations.mockResolvedValue({ point_id: 'm', relations: RELATIONS })

    for (let step = 0; step < 10 && document.activeElement !== undo; step += 1) await userEvent.tab()
    expect(undo).toHaveFocus()
    await userEvent.keyboard('{Enter}')

    expect(api.restoreTrashItem).toHaveBeenCalledWith('knowledge_relation', 'trash-1')
    expect(await screen.findByText('Matrix is similar to Tensor')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument()
    expect(onChanged).toHaveBeenCalledTimes(2)
  })

  it('shows why an Undo was refused', async () => {
    api.restoreTrashItem.mockRejectedValue(
      new ApiError('Restoring this relation would create a cycle', 409, 'Conflict'),
    )
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')
    await click('Remove: Matrix is similar to Tensor')

    await click('Undo: Removed: Matrix is similar to Tensor')

    expect(await screen.findByRole('alert')).toHaveTextContent('Restoring this relation would create a cycle')
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Undo: Removed: Matrix is similar to Tensor' })).toBeEnabled()
  })

  it('offers Undo again for what it could not bring back', async () => {
    api.setKnowledgePrerequisites.mockResolvedValue({ trash_ids: ['trash-2', 'trash-3', 'trash-4'] })
    api.restoreTrashItem.mockImplementation((_kind: string, id: string) => {
      if (id === 'trash-3') return Promise.reject(new ApiError('Bad gateway', 502, 'Bad Gateway'))
      if (id === 'trash-4') return Promise.reject(new ApiError('Not in Trash', 404, 'Not Found'))
      return Promise.resolve(undefined)
    })
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')
    await click('Edit prerequisites')
    await click('Remove prerequisite: V')
    await click('Save')
    await click('Undo: Removed prerequisites: V')
    await screen.findByRole('alert')
    api.restoreTrashItem.mockReset()
    api.restoreTrashItem.mockResolvedValue(undefined)

    await click('Undo: Removed prerequisites: V')

    expect(api.restoreTrashItem.mock.calls).toEqual([['knowledge_relation', 'trash-3']])
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument())
  })

  it('reads the map and the relations again when the answer to an Undo is lost', async () => {
    api.restoreTrashItem.mockRejectedValue(new Error('Failed to fetch'))
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')
    await click('Remove: Matrix is similar to Tensor')
    await waitFor(() => expect(screen.queryByText('Matrix is similar to Tensor')).not.toBeInTheDocument())

    await click('Undo: Removed: Matrix is similar to Tensor')

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to restore from Trash')
    expect(await screen.findByText('Matrix is similar to Tensor')).toBeInTheDocument()
    expect(onChanged).toHaveBeenCalledTimes(2)
  })

  it('offers Undo for the prerequisites a save removed', async () => {
    api.setKnowledgePrerequisites.mockResolvedValue({ trash_ids: ['trash-2', 'trash-3'] })
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')
    await click('Edit prerequisites')
    await click('Remove prerequisite: V')
    await click('Save')

    await click('Undo: Removed prerequisites: V')

    expect(api.restoreTrashItem.mock.calls).toEqual([
      ['knowledge_relation', 'trash-2'],
      ['knowledge_relation', 'trash-3'],
    ])
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2))
  })

  it('repeats a removal whose answer was lost and uses the returned Trash id for Undo', async () => {
    api.setKnowledgePrerequisites
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValue({ trash_ids: ['trash-v'] })
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')
    await click('Edit prerequisites')
    await click('Remove prerequisite: V')
    api.listPointRelations.mockResolvedValue({ point_id: 'm', relations: [RELATIONS[1]] })

    await click('Save')

    expect(api.setKnowledgePrerequisites.mock.calls).toEqual([
      ['m', [], ['v']],
      ['m', [], ['v']],
    ])
    expect(api.getKnowledgePrerequisites).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('dialog', { name: 'Relations: Matrix' })).toBeInTheDocument()
    expect(onChanged).toHaveBeenCalledTimes(1)
    api.listPointRelations.mockResolvedValue({ point_id: 'm', relations: RELATIONS })
    await click('Undo: Removed prerequisites: V')
    expect(api.restoreTrashItem).toHaveBeenCalledWith('knowledge_relation', 'trash-v')
    expect(await screen.findByText('Vector is a prerequisite of Matrix')).toBeInTheDocument()
  })

  it('reloads the relations after retrying an addition whose answer was lost', async () => {
    api.setKnowledgePrerequisites
      .mockRejectedValueOnce(new ApiError('Bad gateway', 502, 'Bad Gateway'))
      .mockResolvedValue({ trash_ids: [] })
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')
    await click('Edit prerequisites')
    await userEvent.click(await screen.findByLabelText('Scalar'))
    api.listPointRelations.mockResolvedValue({
      point_id: 'm',
      relations: [...RELATIONS, { ...RELATIONS[0], from: { id: 's', term: 'Scalar' } }],
    })

    await click('Save')

    expect(api.setKnowledgePrerequisites).toHaveBeenCalledTimes(2)
    expect(api.listPointRelations).toHaveBeenCalledTimes(2)
    expect(await screen.findByRole('button', { name: 'Remove: Scalar is a prerequisite of Matrix' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument()
  })

  it('keeps the selection and original base for Save when both answers are lost', async () => {
    api.setKnowledgePrerequisites
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValue({ trash_ids: ['trash-v'] })
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')
    await click('Edit prerequisites')
    await click('Remove prerequisite: V')
    await userEvent.click(await screen.findByLabelText('Scalar'))

    await click('Save')

    expect(await screen.findByRole('alert')).toHaveTextContent('Network timeout')
    expect(screen.getByLabelText('Scalar')).toBeChecked()
    expect(screen.queryByRole('button', { name: 'Remove prerequisite: V' })).not.toBeInTheDocument()
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(api.setKnowledgePrerequisites).toHaveBeenCalledTimes(2)
    await click('Save')
    expect(api.setKnowledgePrerequisites).toHaveBeenCalledTimes(3)
    expect(api.setKnowledgePrerequisites).toHaveBeenLastCalledWith('m', ['s'], ['v'])
    expect(await screen.findByRole('button', { name: 'Undo: Removed prerequisites: V' })).toBeEnabled()
  })

  it('retries a failed load, and says when the point is gone', async () => {
    api.listPointRelations.mockRejectedValueOnce(new Error('Failed to fetch'))
    const view = renderDialog()
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch')
    await click('Retry')
    expect(await screen.findByText('Matrix is similar to Tensor')).toBeInTheDocument()
    view.unmount()

    api.listPointRelations.mockRejectedValue(new ApiError('Knowledge point not found', 404, 'Not Found'))
    renderDialog()
    expect(await screen.findByRole('alert')).toHaveTextContent('This knowledge point was not found.')
    expect(screen.getByRole('button', { name: 'Edit prerequisites' })).toBeDisabled()
  })

  it('saves the prerequisites against the set it loaded and returns to the relations', async () => {
    api.setKnowledgePrerequisites.mockResolvedValue({ trash_ids: [] })
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')

    await click('Edit prerequisites')
    await userEvent.click(await screen.findByLabelText('Scalar'))
    await click('Save')

    expect(api.setKnowledgePrerequisites).toHaveBeenCalledWith('m', ['v', 's'], ['v'])
    expect(await screen.findByRole('dialog', { name: 'Relations: Matrix' })).toBeInTheDocument()
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it.each([1, 2])('loads the latest set on a stale answer to attempt %i, then saves against it', async (attempt) => {
    if (attempt === 2) api.setKnowledgePrerequisites.mockRejectedValueOnce(new Error('Failed to fetch'))
    api.setKnowledgePrerequisites
      .mockRejectedValueOnce(new StalePrerequisitesError())
      .mockResolvedValueOnce({ trash_ids: [] })
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')
    await click('Edit prerequisites')
    await userEvent.click(await screen.findByLabelText('Scalar'))
    api.getKnowledgePrerequisites.mockResolvedValue({ point_id: 'm', prerequisite_ids: ['v', 'w'] })

    await click('Save')

    expect(await screen.findByRole('alert')).toHaveTextContent('The prerequisites changed elsewhere.')
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(api.setKnowledgePrerequisites).toHaveBeenCalledTimes(attempt)
    const chosen = await screen.findByLabelText('Selected prerequisites')
    expect(within(chosen).getByText('W')).toBeInTheDocument()
    await click('Save')
    expect(api.setKnowledgePrerequisites).toHaveBeenLastCalledWith('m', ['v', 'w'], ['v', 'w'])
  })

  it('shows the cycle refusal and keeps the chosen set', async () => {
    api.setKnowledgePrerequisites.mockRejectedValue(
      new ApiError('These prerequisites would create a cycle', 409, 'Conflict'),
    )
    renderDialog()
    await screen.findByText('Matrix is similar to Tensor')
    await click('Edit prerequisites')
    await userEvent.click(await screen.findByLabelText('Scalar'))

    await click('Save')

    expect(await screen.findByRole('alert')).toHaveTextContent('would create a cycle')
    expect(screen.getByLabelText('Scalar')).toBeChecked()
    expect(api.getKnowledgePrerequisites).toHaveBeenCalledTimes(1)
    expect(api.setKnowledgePrerequisites).toHaveBeenCalledTimes(1)
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('tags the Chinese paragraph in a mixed-language quote', async () => {
    const text = '请解释这个标题里的骨字。\n人体の骨格構造と関節運動について'
    api.listPointRelations.mockResolvedValue({
      point_id: 'm',
      relations: [{ ...RELATIONS[1], quote: text }],
    })
    renderDialog()
    const chinese = await screen.findByText('请解释这个标题里的骨字。')
    const quote = chinese.closest('blockquote')
    expect(quote).toHaveAttribute('lang', 'ja')
    expect(chinese).toHaveAttribute('lang', 'zh-CN')
    expect(quote?.textContent).toBe(text)
  })
})
