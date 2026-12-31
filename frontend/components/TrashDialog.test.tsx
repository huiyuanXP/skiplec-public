import { setTestLanguage, testChineseErrors, testLocale } from '@/test/localeI18n'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TrashEntry } from '../services/api'
import { ApiError } from '../services/api/client'
import { TrashDialog } from './TrashDialog'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: testLocale?.t ?? ((key: string, params?: Record<string, unknown>) => {
      if (!params) return key
      const filled = key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name]))
      return 'count' in params && !key.includes('{{count}}') ? `${filled} ${params.count}` : filled
    }),
    i18n: testLocale?.i18n ?? { language: 'en' },
  }),
}))

const { api, captureError, refreshEndpoints } = vi.hoisted(() => ({
  api: {
    listTrash: vi.fn(),
    restoreTrashItem: vi.fn(),
    deleteTrashItem: vi.fn(),
    emptyTrash: vi.fn(),
  },
  captureError: vi.fn(),
  refreshEndpoints: vi.fn(),
}))

vi.mock('../contexts/EndpointConfigContext', () => ({
  useOptionalEndpointConfig: () => ({ refreshEndpoints }),
}))
vi.mock('../services/api', async () => {
  const { ApiError } = await vi.importActual<typeof import('../services/api/client')>('../services/api/client')
  return { apiService: api, ApiError }
})
vi.mock('../lib/errors', () => ({ captureError }))

const entry = (kind: TrashEntry['kind'], id: string, name: string, days_left: number): TrashEntry => ({
  kind,
  id,
  name,
  deleted_at: '2026-12-05T10:00:00',
  expires_at: '2026-12-12T10:00:00',
  days_left,
})

const lecture = entry('note', 'task-1', 'Lecture 1', 3)
const week = entry('folder', 'f1', 'Week 1', 6)
const calculus = entry('course', 'c1', 'Calculus', 1)
const paper = entry('paper', 'task-p', 'A Review on Large Language Models', 4)
const material = entry('material', 'trash-1', 'slides.pdf', 5)

function renderDialog(onRestored = vi.fn(), onClose = vi.fn()) {
  render(<TrashDialog onClose={onClose} onRestored={onRestored} />)
  return { onRestored, onClose }
}

const conflict = (message = 'A file with this name already exists in the note') =>
  new ApiError(message, 409, 'Conflict')

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function openMaterialConflict(materialEntry = material) {
  api.listTrash.mockResolvedValue([materialEntry])
  api.restoreTrashItem.mockRejectedValueOnce(conflict())
  const view = renderDialog()
  const row = (await screen.findByText(materialEntry.name)).closest('li') as HTMLElement
  await userEvent.click(within(row).getByRole('button', { name: `Restore: ${materialEntry.name}` }))
  const input = await screen.findByRole('textbox', { name: 'New name' })
  return { ...view, row, input }
}

describe('TrashDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.listTrash.mockResolvedValue([lecture, week, calculus])
  })

  it('leaves the list inset to the dialog scroll area', async () => {
    renderDialog()
    const list = await screen.findByRole('list')
    expect(list.parentElement).not.toHaveClass('p-1')
    expect(list.parentElement).not.toHaveClass('px-1')
  })

  it('lists each item with its type, name, deletion date and time, and days left', async () => {
    renderDialog()

    const row = (await screen.findByText('Lecture 1')).closest('li') as HTMLElement
    expect(within(row).getByText('Note · Deleted 12/5/2026, 10:00 AM · N days left 3')).toBeInTheDocument()
    expect(screen.getByText('Week 1').closest('li')).toHaveTextContent('Folder')
    expect(screen.getByText('Calculus').closest('li')).toHaveTextContent('Course')
    expect(screen.getByText('Calculus').closest('li')).toHaveTextContent('1 day left')
  })

  it('closes the confirmation, then the dialog, with Escape', async () => {
    const user = userEvent.setup()
    const { onClose } = renderDialog()

    const opener = await screen.findByRole('button', { name: 'Delete permanently: Lecture 1' })
    await user.click(opener)
    expect(screen.getByRole('dialog', { name: 'Delete permanently' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Trash')
    expect(opener).toHaveFocus()
    expect(onClose).not.toHaveBeenCalled()

    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('distinguishes same-name translations deleted minutes apart on the same day', async () => {
    setTestLanguage('zh')
    api.listTrash.mockResolvedValueOnce([
      { ...entry('translation', 'translation-2', 'paper.md', 2), deleted_at: '2026-12-05T14:09:33' },
      { ...entry('translation', 'translation-1', 'paper.md', 2), deleted_at: '2026-12-05T14:07:12' },
    ])
    renderDialog()

    const rows = await screen.findAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(screen.getAllByText('paper.md')).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('论文翻译 · 删除于 2026/12/5 14:09 ·')
    expect(rows[1]).toHaveTextContent('论文翻译 · 删除于 2026/12/5 14:07 ·')
  })

  it('shows the name and type of trashed cheat sheets, explanations, paper translations and source materials', async () => {
    api.listTrash.mockResolvedValueOnce([
      entry('cheatsheet', 'sheet-1', 'Memory sheet', 4),
      entry('explanation', 'task-1', 'Lecture 1', 3),
      entry('translation', 'task-2', 'paper.md', 2),
      entry('material', 'trash-1', 'slides.pdf', 5),
    ])
    renderDialog()

    const sheetRow = (await screen.findByText('Memory sheet').then((node) => node.closest('li'))) as HTMLElement
    expect(sheetRow).toHaveTextContent('Cheat sheet')
    expect(screen.getByText('Lecture 1').closest('li')).toHaveTextContent('Explanation')
    expect(screen.getByText('paper.md').closest('li')).toHaveTextContent('Paper translation')
    expect(screen.getByText('slides.pdf').closest('li')).toHaveTextContent('Source material')
  })

  it('refreshes the endpoint list after restoring an endpoint', async () => {
    api.listTrash.mockResolvedValueOnce([entry('endpoint', 'alpha', 'Alpha', 4)])
    api.restoreTrashItem.mockResolvedValue({ success: true })
    const { onRestored } = renderDialog()
    const row = (await screen.findByText('Alpha')).closest('li') as HTMLElement
    expect(row).toHaveTextContent('Endpoint')
    await userEvent.click(within(row).getByRole('button', { name: 'Restore: Alpha' }))
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith('endpoint'))
    expect(api.restoreTrashItem).toHaveBeenCalledWith('endpoint', 'alpha')
    expect(refreshEndpoints).toHaveBeenCalledOnce()
  })

  it('lists a removed knowledge relation and reports its kind when restored', async () => {
    api.listTrash.mockResolvedValueOnce([entry('knowledge_relation', 'r1', 'Vector → Matrix', 6)])
    api.restoreTrashItem.mockResolvedValue({ success: true })
    const { onRestored } = renderDialog()

    const row = (await screen.findByText('Vector → Matrix')).closest('li') as HTMLElement
    expect(row).toHaveTextContent('Knowledge relation')
    await userEvent.click(within(row).getByRole('button', { name: 'Restore: Vector → Matrix' }))

    expect(api.restoreTrashItem).toHaveBeenCalledWith('knowledge_relation', 'r1')
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith('knowledge_relation'))
  })

  it('lists a merged-points change and undoes the merge when restored', async () => {
    api.listTrash.mockResolvedValueOnce([entry('knowledge_merge', 'chg-1', 'Vector → Matrix', 5)]).mockResolvedValueOnce([])
    api.restoreTrashItem.mockResolvedValue({ success: true })
    const { onRestored } = renderDialog()

    const row = (await screen.findByText('Vector → Matrix')).closest('li') as HTMLElement
    expect(row).toHaveTextContent('Merged points')
    await userEvent.click(within(row).getByRole('button', { name: 'Restore: Vector → Matrix' }))

    expect(api.restoreTrashItem).toHaveBeenCalledWith('knowledge_merge', 'chg-1')
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith('knowledge_merge'))
  })

  it.each([
    ['term_taken', 'Another knowledge point now uses the original term. Rename it first.'],
    ['target_missing', 'The point it was merged into no longer exists.'],
    ['merged_again', 'These points were merged again later. Undo the later merge first.'],
    ['relation_cycle', 'Undoing this would create a cycle of relations. Remove the newer relation first.'],
  ])('explains why restoring a merged-points change was refused: %s', async (reason, message) => {
    api.listTrash.mockResolvedValue([entry('knowledge_merge', 'chg-1', 'Vector → Matrix', 5)])
    api.restoreTrashItem.mockRejectedValue(
      new ApiError('Conflict', 409, 'Conflict', { message: 'Conflict', reason }),
    )
    renderDialog()

    await userEvent.click(await screen.findByRole('button', { name: 'Restore: Vector → Matrix' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.getByText('Vector → Matrix')).toBeInTheDocument()
  })

  it('explains a merged-points change that was already undone or expired', async () => {
    api.listTrash.mockResolvedValue([entry('knowledge_merge', 'chg-1', 'Vector → Matrix', 5)])
    api.restoreTrashItem.mockRejectedValue(new ApiError('Not found', 404, 'Not Found'))
    renderDialog()

    await userEvent.click(await screen.findByRole('button', { name: 'Restore: Vector → Matrix' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This change was already undone or is older than 7 days.',
    )
  })

  it('shows a trashed plugin document with its type and restores it', async () => {
    api.listTrash.mockResolvedValueOnce([entry('plugin_document', 'doc-1', 'Entropy card', 5)]).mockResolvedValueOnce([])
    api.restoreTrashItem.mockResolvedValue({ success: true })
    const { onRestored } = renderDialog()

    const row = (await screen.findByText('Entropy card')).closest('li') as HTMLElement
    expect(within(row).getByText(/^Plugin document · Deleted /)).toBeInTheDocument()
    await userEvent.click(within(row).getByRole('button', { name: 'Restore: Entropy card' }))

    expect(api.restoreTrashItem).toHaveBeenCalledWith('plugin_document', 'doc-1')
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith('plugin_document'))
    await waitFor(() => expect(screen.queryByText('Entropy card')).not.toBeInTheDocument())
  })

  it('shows a trashed paper title and restores it as a paper', async () => {
    api.listTrash.mockResolvedValueOnce([paper]).mockResolvedValueOnce([])
    api.restoreTrashItem.mockResolvedValue({ success: true })
    const { onRestored } = renderDialog()

    const row = (await screen.findByText('A Review on Large Language Models')).closest('li') as HTMLElement
    expect(row).toHaveTextContent('Paper')
    await userEvent.click(within(row).getByRole('button', { name: 'Restore: A Review on Large Language Models' }))

    expect(api.restoreTrashItem).toHaveBeenCalledWith('paper', 'task-p')
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith('paper'))
    await waitFor(() => expect(screen.queryByText('A Review on Large Language Models')).not.toBeInTheDocument())
  })

  it('permanently deletes a trashed paper after confirmation', async () => {
    api.listTrash.mockResolvedValueOnce([paper]).mockResolvedValueOnce([])
    api.deleteTrashItem.mockResolvedValue({ success: true })
    renderDialog()

    await userEvent.click(
      await screen.findByRole('button', { name: 'Delete permanently: A Review on Large Language Models' }),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))

    expect(api.deleteTrashItem).toHaveBeenCalledWith('paper', 'task-p')
    await waitFor(() => expect(screen.queryByText('A Review on Large Language Models')).not.toBeInTheDocument())
  })

  it('shows an error and keeps a paper listed when its restore fails', async () => {
    api.listTrash.mockResolvedValue([paper])
    api.restoreTrashItem.mockRejectedValue(new Error('paper restore failed'))
    renderDialog()

    await userEvent.click(await screen.findByRole('button', { name: 'Restore: A Review on Large Language Models' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to restore from Trash')
    expect(screen.getByText('A Review on Large Language Models')).toBeInTheDocument()
    expect(captureError).toHaveBeenCalledWith(expect.any(Error), 'trash-restore')
  })

  it('lists conversations and knowledge points and restores each through its own kind', async () => {
    const conversation = entry('conversation', 'conv-1', 'Markov chains', 5)
    const point = entry('knowledge_point', 'p1', 'TLB', 2)
    api.listTrash.mockResolvedValueOnce([conversation, point]).mockResolvedValueOnce([point]).mockResolvedValueOnce([])
    api.restoreTrashItem.mockResolvedValue({ success: true })
    const { onRestored } = renderDialog()

    const conversationRow = (await screen.findByText('Markov chains')).closest('li') as HTMLElement
    expect(within(conversationRow).getByText(/^Chat conversation · Deleted /)).toBeInTheDocument()
    const pointRow = screen.getByText('TLB').closest('li') as HTMLElement
    expect(within(pointRow).getByText(/^Knowledge point · Deleted /)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Restore: Markov chains' }))
    expect(api.restoreTrashItem).toHaveBeenCalledWith('conversation', 'conv-1')
    await waitFor(() => expect(screen.queryByText('Markov chains')).not.toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: 'Restore: TLB' }))
    expect(api.restoreTrashItem).toHaveBeenCalledWith('knowledge_point', 'p1')
    await waitFor(() => expect(screen.queryByText('TLB')).not.toBeInTheDocument())

    expect(onRestored).toHaveBeenNthCalledWith(1, 'conversation')
    expect(onRestored).toHaveBeenNthCalledWith(2, 'knowledge_point')
  })

  it('shows only the empty state when there is nothing to clear', async () => {
    api.listTrash.mockResolvedValue([])
    renderDialog()

    expect(await screen.findByText('Trash is empty')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Empty Trash' })).not.toBeInTheDocument()
  })

  it('retries a failed load and clears the error when items return', async () => {
    api.listTrash.mockRejectedValueOnce(new Error('offline'))
    renderDialog()
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Lecture 1')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(api.listTrash).toHaveBeenCalledTimes(2)
  })

  it('allows Escape, backdrop and close while the list loads', async () => {
    api.listTrash.mockReturnValueOnce(new Promise(() => {}))
    const { onClose } = renderDialog()
    expect(screen.getByText('Loading...')).toBeVisible()
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByRole('presentation'))
    await userEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(3)
  })

  it('blocks closing and further changes while restoring', async () => {
    api.restoreTrashItem.mockReturnValueOnce(new Promise(() => {}))
    const { onClose } = renderDialog()
    await userEvent.click(await screen.findByRole('button', { name: 'Restore: Lecture 1' }))
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByRole('presentation'))
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Empty Trash' })).toBeDisabled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('allows closing as soon as the write finishes while the caller refreshes its list', async () => {
    api.restoreTrashItem.mockResolvedValueOnce({ success: true })
    const refresh = vi.fn(() => new Promise<void>(() => {}))
    const { onClose } = renderDialog(refresh)
    await userEvent.click(await screen.findByRole('button', { name: 'Restore: Lecture 1' }))
    expect(refresh).toHaveBeenCalledWith('note')
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled()
    await userEvent.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('dismisses only the top confirmation and protects both dialogs during emptying', async () => {
    api.emptyTrash.mockReturnValueOnce(new Promise(() => {}))
    const { onClose } = renderDialog()
    const empty = await screen.findByRole('button', { name: 'Empty Trash' })
    await userEvent.click(empty)
    expect(screen.getByRole('dialog', { name: 'Empty Trash' })).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(empty).toHaveFocus()
    expect(api.emptyTrash).not.toHaveBeenCalled()
    await userEvent.click(empty)
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await userEvent.keyboard('{Escape}')
    for (const backdrop of screen.getAllByRole('presentation')) await userEvent.click(backdrop)
    expect(screen.getAllByRole('dialog')).toHaveLength(2)
    expect(onClose).not.toHaveBeenCalled()
  })

  testChineseErrors('shows why loading Trash failed', async (message, expected) => {
    api.listTrash.mockRejectedValueOnce(new Error(message))
    renderDialog()
    expect(await screen.findByRole('alert')).toHaveTextContent('加载废纸篓失败。' + expected)
  })

  it('reports a failed load and reports it to monitoring', async () => {
    api.listTrash.mockRejectedValue(new Error('offline'))
    renderDialog()

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load Trash')
    expect(captureError).toHaveBeenCalledWith(expect.any(Error), 'trash-list')
    expect(screen.queryByText('Trash is empty')).not.toBeInTheDocument()
  })

  it('restores an item, tells the caller what came back and reloads the list', async () => {
    api.restoreTrashItem.mockResolvedValue({ success: true })
    api.listTrash.mockResolvedValueOnce([lecture, week]).mockResolvedValueOnce([week])
    const { onRestored } = renderDialog()

    const restore = await screen.findByRole('button', { name: 'Restore: Lecture 1' })
    expect(restore).toHaveAttribute('data-tooltip')
    await userEvent.click(restore)

    expect(api.restoreTrashItem).toHaveBeenCalledWith('note', 'task-1')
    await waitFor(() => expect(screen.queryByText('Lecture 1')).not.toBeInTheDocument())
    expect(onRestored).toHaveBeenCalledWith('note')
    expect(screen.getByText('Week 1')).toBeInTheDocument()
  })

  it('shows an error and keeps the caller untouched when a restore fails', async () => {
    api.restoreTrashItem.mockRejectedValue(new Error('expired'))
    const { onRestored } = renderDialog()

    await userEvent.click(await screen.findByRole('button', { name: 'Restore: Lecture 1' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to restore from Trash')
    expect(onRestored).not.toHaveBeenCalled()
    expect(captureError).toHaveBeenCalledWith(expect.any(Error), 'trash-restore')
  })

  it('brings the failure into view when restoring the last item in a long list', async () => {
    const scrollIntoView = vi.fn()
    const original = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    try {
      api.listTrash.mockResolvedValue(Array.from({ length: 40 }, (_, i) => entry('note', String(i), `Note ${i}`, 3)))
      api.restoreTrashItem.mockRejectedValue(new Error('expired'))
      renderDialog()

      await userEvent.click(await screen.findByRole('button', { name: 'Restore: Note 39' }))

      const alert = await screen.findByRole('alert')
      expect(scrollIntoView.mock.instances).toContain(alert)
    } finally {
      HTMLElement.prototype.scrollIntoView = original
    }
  })

  it('opens a rename form under a conflicting material row', async () => {
    const scrollIntoView = vi.fn()
    const original = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    try {
      const { row, input } = await openMaterialConflict()

      expect(input).toHaveValue('slides (2)')
      expect(input).toHaveFocus()
      expect(input.selectionStart).toBe(0)
      expect(input.selectionEnd).toBe('slides (2)'.length)
      expect(input).toHaveAttribute('lang', 'en')
      expect(within(row).getByText('.pdf')).toBeInTheDocument()
      expect(within(row).getByRole('alert')).toHaveTextContent(
        'The note already has "slides.pdf". Restore this one under a new name to keep both.',
      )
      expect(within(row).getByRole('button', { name: 'Restore: slides.pdf' })).toBeDisabled()
      expect(within(row).getByRole('button', { name: 'Delete permanently: slides.pdf' })).toBeEnabled()
      expect(screen.queryByText('Failed to restore from Trash')).not.toBeInTheDocument()
      expect(captureError).not.toHaveBeenCalled()
      expect(scrollIntoView.mock.instances).toContain(input.closest('form'))
    } finally {
      HTMLElement.prototype.scrollIntoView = original
    }
  })

  it('suggests the next number for a name already ending with one and labels the main name', async () => {
    const named = entry('material', 'trash-2', '讲义 (2).pdf', 5)
    const { input } = await openMaterialConflict(named)

    expect(input).toHaveValue('讲义 (3)')
    expect(input).toHaveAttribute('lang', 'zh-CN')
  })

  it('restores under the edited name when Enter is pressed', async () => {
    api.listTrash
      .mockResolvedValueOnce([material])
      .mockResolvedValueOnce([material])
      .mockResolvedValueOnce([])
    api.restoreTrashItem.mockRejectedValueOnce(conflict()).mockResolvedValueOnce({ success: true })
    const { onRestored } = renderDialog()
    const row = (await screen.findByText('slides.pdf')).closest('li') as HTMLElement
    await userEvent.click(within(row).getByRole('button', { name: 'Restore: slides.pdf' }))
    const input = await screen.findByRole('textbox', { name: 'New name' })
    await userEvent.clear(input)
    await userEvent.type(input, 'handout{Enter}')

    expect(api.restoreTrashItem).toHaveBeenLastCalledWith('material', 'trash-1', 'handout.pdf')
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith('material'))
    await waitFor(() => expect(screen.queryByText('slides.pdf')).not.toBeInTheDocument())
    expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument()
  })

  it('disables Restore while the main name is blank', async () => {
    const { input } = await openMaterialConflict()
    const form = input.closest('form') as HTMLElement
    const restore = within(form).getByRole('button', { name: 'Restore' })
    expect(restore).toBeEnabled()
    await userEvent.clear(input)
    expect(restore).toBeDisabled()
    await userEvent.type(input, '   ')
    expect(restore).toBeDisabled()
    await userEvent.type(input, 'x')
    expect(restore).toBeEnabled()
  })

  it('keeps the typed name and marks the field invalid when the new name is also taken', async () => {
    const { row, input } = await openMaterialConflict()
    api.restoreTrashItem.mockRejectedValueOnce(conflict())
    const loadsBeforeSubmit = api.listTrash.mock.calls.length
    await userEvent.clear(input)
    await userEvent.type(input, 'handout')
    await userEvent.click(within(input.closest('form') as HTMLElement).getByRole('button', { name: 'Restore' }))

    expect(api.restoreTrashItem).toHaveBeenLastCalledWith('material', 'trash-1', 'handout.pdf')
    await waitFor(() =>
      expect(within(row).getByRole('alert')).toHaveTextContent(
        'The note already has "handout.pdf". Restore this one under a new name to keep both.',
      ),
    )
    await waitFor(() => expect(api.listTrash.mock.calls.length).toBeGreaterThan(loadsBeforeSubmit))
    const field = screen.getByRole('textbox', { name: 'New name' })
    expect(field).toHaveValue('handout')
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(within(row).getByRole('alert')).not.toHaveTextContent('slides.pdf')
  })

  it('closes the form when the refreshed list no longer contains the item', async () => {
    let resolveList: (entries: TrashEntry[]) => void = () => {}
    api.listTrash
      .mockResolvedValueOnce([material])
      .mockReturnValueOnce(new Promise((resolve) => { resolveList = resolve }))
    api.restoreTrashItem.mockRejectedValueOnce(conflict())
    renderDialog()
    const row = (await screen.findByText('slides.pdf')).closest('li') as HTMLElement
    await userEvent.click(within(row).getByRole('button', { name: 'Restore: slides.pdf' }))

    expect(await screen.findByRole('textbox', { name: 'New name' })).toBeInTheDocument()
    resolveList([])
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument())
  })

  it('shows a failed rename inside the form and retries with the kept input', async () => {
    api.listTrash
      .mockResolvedValueOnce([material])
      .mockResolvedValueOnce([material])
      .mockResolvedValueOnce([material])
      .mockResolvedValueOnce([])
    api.restoreTrashItem
      .mockRejectedValueOnce(conflict())
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ success: true })
    const { onRestored } = renderDialog()
    const row = (await screen.findByText('slides.pdf')).closest('li') as HTMLElement
    await userEvent.click(within(row).getByRole('button', { name: 'Restore: slides.pdf' }))
    const input = await screen.findByRole('textbox', { name: 'New name' })
    await userEvent.clear(input)
    await userEvent.type(input, 'handout')
    const form = input.closest('form') as HTMLElement
    await userEvent.click(within(form).getByRole('button', { name: 'Restore' }))

    await waitFor(() => expect(within(row).getByRole('alert')).toHaveTextContent('Failed to restore from Trash'))
    expect(within(row).getByRole('alert')).not.toHaveTextContent('slides.pdf')
    expect(screen.getByRole('textbox', { name: 'New name' })).toHaveValue('handout')
    expect(captureError).toHaveBeenCalledWith(expect.any(TypeError), 'trash-restore')

    await userEvent.click(within(form).getByRole('button', { name: 'Restore' }))
    expect(api.restoreTrashItem).toHaveBeenLastCalledWith('material', 'trash-1', 'handout.pdf')
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith('material'))
    await waitFor(() => expect(screen.queryByText('slides.pdf')).not.toBeInTheDocument())
  })

  it('closes only the rename form with Escape and keeps the dialog open', async () => {
    const { row, input, onClose } = await openMaterialConflict()

    expect(input).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Trash' })).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(within(row).getByRole('button', { name: 'Restore: slides.pdf' })).toBeEnabled()
  })

  it('cancels the rename form and leaves the material listed', async () => {
    const { row } = await openMaterialConflict()

    await userEvent.click(within(row).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument()
    expect(screen.getByText('slides.pdf')).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: 'Restore: slides.pdf' })).toBeEnabled()
    expect(api.restoreTrashItem).toHaveBeenCalledTimes(1)
  })

  it('keeps one rename form open and moves it when another row is restored', async () => {
    const other = entry('material', 'trash-2', 'notes.pdf', 5)
    api.listTrash.mockResolvedValue([material, other])
    api.restoreTrashItem.mockRejectedValue(conflict())
    renderDialog()
    const firstRow = (await screen.findByText('slides.pdf')).closest('li') as HTMLElement
    const secondRow = screen.getByText('notes.pdf').closest('li') as HTMLElement
    await userEvent.click(within(firstRow).getByRole('button', { name: 'Restore: slides.pdf' }))
    expect(await within(firstRow).findByRole('textbox', { name: 'New name' })).toBeInTheDocument()
    await userEvent.click(within(secondRow).getByRole('button', { name: 'Restore: notes.pdf' }))

    await waitFor(() => expect(within(secondRow).getByRole('textbox', { name: 'New name' })).toHaveValue('notes (2)'))
    expect(screen.getAllByRole('textbox', { name: 'New name' })).toHaveLength(1)
    expect(within(firstRow).queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument()
    expect(within(firstRow).getByRole('button', { name: 'Restore: slides.pdf' })).toBeEnabled()
  })

  it('shows the reason and no rename form when a non-material restore conflicts', async () => {
    api.restoreTrashItem.mockRejectedValueOnce(conflict())
    renderDialog()

    await userEvent.click(await screen.findByRole('button', { name: 'Restore: Lecture 1' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('A file with this name already exists in the note')
    expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument()
    expect(captureError).toHaveBeenCalledWith(expect.any(ApiError), 'trash-restore')
  })

  it('keeps focus in the new name field when Enter submit hits a conflict', async () => {
    const { row, input } = await openMaterialConflict()
    const pending = deferred<{ success: boolean }>()
    api.restoreTrashItem.mockReturnValueOnce(pending.promise)
    api.listTrash.mockResolvedValue([material])
    await userEvent.clear(input)
    await userEvent.type(input, 'handout{Enter}')
    expect(api.restoreTrashItem).toHaveBeenLastCalledWith('material', 'trash-1', 'handout.pdf')
    expect(input).toHaveAttribute('readonly')

    pending.reject(conflict())
    await waitFor(() =>
      expect(within(row).getByRole('alert')).toHaveTextContent(
        'The note already has "handout.pdf". Restore this one under a new name to keep both.',
      ),
    )
    expect(input).toHaveFocus()
    expect(input).not.toHaveAttribute('readonly')
    await userEvent.type(input, ' v2')
    expect(input).toHaveValue('handout v2')

    api.restoreTrashItem.mockResolvedValueOnce({ success: true })
    api.listTrash.mockResolvedValueOnce([])
    await userEvent.keyboard('{Enter}')
    expect(api.restoreTrashItem).toHaveBeenLastCalledWith('material', 'trash-1', 'handout v2.pdf')
  })

  it('keeps focus in the new name field when the request fails and retries with Enter', async () => {
    const { row, input, onRestored } = await openMaterialConflict()
    const pending = deferred<{ success: boolean }>()
    api.restoreTrashItem.mockReturnValueOnce(pending.promise)
    api.listTrash.mockResolvedValue([material])
    await userEvent.clear(input)
    await userEvent.type(input, 'handout{Enter}')

    pending.reject(new TypeError('Failed to fetch'))
    await waitFor(() => expect(within(row).getByRole('alert')).toHaveTextContent('Failed to restore from Trash'))
    expect(input).toHaveFocus()

    api.restoreTrashItem.mockResolvedValueOnce({ success: true })
    api.listTrash.mockResolvedValueOnce([])
    await userEvent.keyboard('{Enter}')
    expect(api.restoreTrashItem).toHaveBeenLastCalledWith('material', 'trash-1', 'handout.pdf')
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith('material'))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument())
  })

  it('returns focus to the new name field when clicking Restore hits a conflict', async () => {
    const { row, input } = await openMaterialConflict()
    const pending = deferred<{ success: boolean }>()
    api.restoreTrashItem.mockReturnValueOnce(pending.promise)
    api.listTrash.mockResolvedValue([material])
    const form = input.closest('form') as HTMLElement
    await userEvent.clear(input)
    await userEvent.type(input, 'handout')
    await userEvent.click(within(form).getByRole('button', { name: 'Restore' }))
    expect(input).toHaveAttribute('readonly')

    pending.reject(conflict())
    await waitFor(() =>
      expect(within(row).getByRole('alert')).toHaveTextContent(
        'The note already has "handout.pdf". Restore this one under a new name to keep both.',
      ),
    )
    expect(input).toHaveFocus()
  })

  it('keeps the name field read-only and ignores Enter while restoring', async () => {
    const { input } = await openMaterialConflict()
    const pending = deferred<{ success: boolean }>()
    api.restoreTrashItem.mockReturnValueOnce(pending.promise)
    api.listTrash.mockResolvedValue([material])
    await userEvent.clear(input)
    await userEvent.type(input, 'handout{Enter}')
    expect(api.restoreTrashItem).toHaveBeenCalledTimes(2)
    expect(input).toHaveAttribute('readonly')
    expect(input).toHaveFocus()

    await userEvent.keyboard('{Enter}')
    expect(api.restoreTrashItem).toHaveBeenCalledTimes(2)
  })

  it('disables the form and list actions while restoring under a new name', async () => {
    const { row, input } = await openMaterialConflict()
    api.restoreTrashItem.mockReturnValueOnce(new Promise(() => {}))
    const form = input.closest('form') as HTMLElement
    await userEvent.click(within(form).getByRole('button', { name: 'Restore' }))

    expect(input).toHaveAttribute('readonly')
    expect(within(form).getByRole('button', { name: 'Restore' })).toBeDisabled()
    expect(within(form).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(within(row).getByRole('button', { name: 'Restore: slides.pdf' })).toBeDisabled()
    expect(within(row).getByRole('button', { name: 'Delete permanently: slides.pdf' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Empty Trash' })).toBeDisabled()
    await userEvent.keyboard('{Escape}')
    expect(screen.getByRole('textbox', { name: 'New name' })).toBeInTheDocument()
  })

  it('explains the conflict in Chinese', async () => {
    setTestLanguage('zh')
    api.listTrash.mockResolvedValue([material])
    api.restoreTrashItem.mockRejectedValueOnce(conflict())
    renderDialog()

    await userEvent.click(await screen.findByRole('button', { name: '恢复: slides.pdf' }))
    const input = await screen.findByRole('textbox', { name: '新名称' })

    expect(input).toHaveValue('slides (2)')
    expect(screen.getByRole('alert')).toHaveTextContent('笔记里已有“slides.pdf”。换个名字恢复，两份都会保留。')
  })

  it('deletes one item permanently only after the user confirms', async () => {
    api.deleteTrashItem.mockResolvedValue({ success: true })
    api.listTrash.mockResolvedValueOnce([lecture, week]).mockResolvedValueOnce([week])
    renderDialog()

    await userEvent.click(await screen.findByRole('button', { name: 'Delete permanently: Lecture 1' }))
    expect(api.deleteTrashItem).not.toHaveBeenCalled()
    expect(screen.getByText('"Lecture 1"')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))

    expect(api.deleteTrashItem).toHaveBeenCalledWith('note', 'task-1')
    await waitFor(() => expect(screen.queryByText('Lecture 1')).not.toBeInTheDocument())
  })

  it('keeps the item when the user cancels the permanent delete', async () => {
    renderDialog()

    await userEvent.click(await screen.findByRole('button', { name: 'Delete permanently: Lecture 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(api.deleteTrashItem).not.toHaveBeenCalled()
    expect(screen.getByText('Lecture 1')).toBeInTheDocument()
  })

  it('shows an error when a permanent delete fails and keeps the item listed', async () => {
    api.deleteTrashItem.mockRejectedValue(new Error('storage down'))
    renderDialog()

    await userEvent.click(await screen.findByRole('button', { name: 'Delete permanently: Lecture 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to delete permanently')
    expect(screen.getByText('Lecture 1')).toBeInTheDocument()
  })

  it('empties the trash after confirmation', async () => {
    api.emptyTrash.mockResolvedValue({ success: true, purged: 3 })
    api.listTrash.mockResolvedValueOnce([lecture, week, calculus]).mockResolvedValueOnce([])
    renderDialog()

    const empty = await screen.findByRole('button', { name: 'Empty Trash' })
    expect(empty).toHaveAttribute('data-tooltip')
    await userEvent.click(empty)
    expect(api.emptyTrash).not.toHaveBeenCalled()
    expect(screen.getByText('"N items 3"')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))

    expect(api.emptyTrash).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('Trash is empty')).toBeInTheDocument()
  })
})
