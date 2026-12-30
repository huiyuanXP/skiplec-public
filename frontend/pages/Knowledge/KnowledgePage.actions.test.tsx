import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NotificationContainer, NotificationProvider } from '../../components/NotificationSystem'
import type { KnowledgePointListItem, KnowledgePointPage } from '../../services/api/knowledgeApi'
import { ApiError } from '../../services/api'
import { KnowledgePage } from './KnowledgePage'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

const { api } = vi.hoisted(() => ({
  api: {
    listKnowledgePoints: vi.fn(),
    getReviewStats: vi.fn(),
    getKnowledgePoint: vi.fn(),
    createKnowledgePoint: vi.fn(),
    updateKnowledgePoint: vi.fn(),
    bulkUpdateKnowledgePoints: vi.fn(),
    deleteKnowledgePoints: vi.fn(),
    undoKnowledgeChange: vi.fn(),
    restoreKnowledgePoints: vi.fn(),
    exportKnowledgePoints: vi.fn(),
    mergeKnowledgePoints: vi.fn(),
    listPointRelations: vi.fn(),
    listCourses: vi.fn(),
    listTrash: vi.fn(),
    restoreTrashItem: vi.fn(),
    listKnowledgeAnswers: vi.fn(),
  },
}))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))

function item(id: string, term: string, overrides: Partial<KnowledgePointListItem> = {}): KnowledgePointListItem {
  return {
    id,
    term,
    kind: 'concept',
    definition_excerpt: `${term} explained`,
    mastery: 40,
    mastery_source: 'computed',
    needs_attention: true,
    review_step: 0,
    next_review_at: null,
    last_answered_at: null,
    updated_at: '2026-12-01T09:00:00+00:00',
    course_id: null,
    ...overrides,
  }
}

function page(items: KnowledgePointListItem[], total = items.length): KnowledgePointPage {
  return { items, total, limit: 25, offset: 0 }
}

const TLB = item('p1', 'TLB', { kind: 'memory', mastery: 80, next_review_at: '2020-01-01T00:00:00+00:00', course_id: 'c1' })
const PAGE_TABLE = item('p2', 'Page table', { course_id: 'gone' })
const CACHE = item('p3', 'Cache')

function renderKnowledgePage() {
  return render(
    <MemoryRouter initialEntries={['/knowledge']}>
      <NotificationProvider>
        <NotificationContainer />
        <KnowledgePage />
      </NotificationProvider>
    </MemoryRouter>,
  )
}

async function renderPage(points: KnowledgePointListItem[] = [TLB, PAGE_TABLE, CACHE]) {
  api.listKnowledgePoints.mockResolvedValue(page(points))
  renderKnowledgePage()
  await screen.findByText(points[0]?.term ?? 'unreachable')
}

async function openRowMenu(term: string) {
  await userEvent.click(screen.getByRole('button', { name: `More actions: ${term}` }))
  return screen.findByRole('menu', { name: 'More actions' })
}

function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
}

function blobBytes(blob: Blob): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(Array.from(new Uint8Array(reader.result as ArrayBuffer)))
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(blob)
  })
}

describe('KnowledgePage row actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.getReviewStats.mockResolvedValue({ total_reviews: 0 })
    api.getKnowledgePoint.mockResolvedValue({ ...TLB, definition: 'Caches translations', version: 'v1', answers: [] })
    api.listCourses.mockResolvedValue([{ id: 'c1', name: 'Operating systems' }])
    api.listTrash.mockResolvedValue([])
    api.listKnowledgeAnswers.mockResolvedValue({ items: [], total: 0 })
  })

  it('opens the row menu with current kind and course checked and changes them', async () => {
    await renderPage()
    api.bulkUpdateKnowledgePoints.mockResolvedValue({ change_id: 'k1', updated: ['p1'], missing: [] })

    const menu = await openRowMenu('TLB')
    for (const name of ['Edit', 'Change kind', 'Move to course', 'Relations', 'Merge into another point', 'Export', 'Delete']) {
      expect(within(menu).getByRole('menuitem', { name })).toBeInTheDocument()
    }
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Change kind' }))
    expect(screen.getByRole('menuitemradio', { name: 'Memory' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('menuitemradio', { name: 'Concept' })).toHaveAttribute('aria-checked', 'false')
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Concept' }))
    await waitFor(() => expect(api.bulkUpdateKnowledgePoints).toHaveBeenCalledWith(['p1'], { kind: 'concept' }))

    const courseMenu = await openRowMenu('TLB')
    await userEvent.click(within(courseMenu).getByRole('menuitem', { name: 'Move to course' }))
    expect(screen.getByRole('menuitemradio', { name: 'Operating systems' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('menuitemradio', { name: 'No course' })).toHaveAttribute('aria-checked', 'false')
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'No course' }))
    await waitFor(() => expect(api.bulkUpdateKnowledgePoints).toHaveBeenLastCalledWith(['p1'], { course_id: null }))
  })

  it('opens the same single-row menu from the context menu key and Shift+F10', async () => {
    await renderPage()
    const row = screen.getByText('TLB').closest('tr') as HTMLElement

    fireEvent.contextMenu(row, { clientX: 20, clientY: 20 })
    const contextMenu = await screen.findByRole('menu', { name: 'More actions' })
    expect(within(contextMenu).getByRole('menuitem', { name: 'Edit' })).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    fireEvent.keyDown(row, { key: 'F10', shiftKey: true })
    const keyMenu = await screen.findByRole('menu', { name: 'More actions' })
    expect(within(keyMenu).getByRole('menuitem', { name: 'Edit' })).toBeInTheDocument()
  })

  it('acts on the whole selection when the clicked row is selected', async () => {
    await renderPage()
    await userEvent.click(screen.getByLabelText('Select: TLB'))
    await userEvent.click(screen.getByLabelText('Select: Cache'))
    await userEvent.click(screen.getByRole('button', { name: 'More actions: TLB' }))

    const menu = await screen.findByRole('menu', { name: '2 selected' })
    expect(within(menu).getByText('2 selected')).toBeInTheDocument()
    for (const name of ['Change kind', 'Move to course', 'Export', 'Delete']) {
      expect(within(menu).getByRole('menuitem', { name })).toBeInTheDocument()
    }
    for (const name of ['Edit', 'Relations', 'Merge into another point']) {
      expect(within(menu).queryByRole('menuitem', { name })).not.toBeInTheDocument()
    }
    await userEvent.keyboard('{Escape}')

    fireEvent.contextMenu(screen.getByText('Cache').closest('tr') as HTMLElement, { clientX: 20, clientY: 20 })
    expect(await screen.findByRole('menu', { name: '2 selected' })).toBeInTheDocument()
  })

  it('bulk changes missing terms, removes them from selection and explains undo results', async () => {
    await renderPage()
    api.bulkUpdateKnowledgePoints.mockResolvedValue({ change_id: 'ch1', updated: ['p1'], missing: ['p3'] })
    api.undoKnowledgeChange.mockResolvedValue({
      kind: 'bulk',
      change_id: 'ch1',
      restored: ['p1'],
      changed: ['p1'],
      missing: ['p3'],
    })
    await userEvent.click(screen.getByLabelText('Select: TLB'))
    await userEvent.click(screen.getByLabelText('Select: Cache'))
    await userEvent.click(screen.getByRole('button', { name: 'Change kind' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Memory' }))

    expect(await screen.findByText('Changed 1 knowledge points')).toBeInTheDocument()
    expect(screen.getByText('Not changed, already deleted: Cache')).toBeInTheDocument()
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    expect(screen.queryByLabelText('Select: Cache')).not.toBeChecked()

    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(await screen.findByText('Change undone')).toBeInTheDocument()
    expect(screen.getByText(/Kept, changed again since: TLB/)).toBeInTheDocument()
    expect(screen.getByText(/Not undone, already deleted: Cache/)).toBeInTheDocument()
    expect(api.undoKnowledgeChange).toHaveBeenCalledWith('ch1')
  })

  it('keeps the selection and reports the reason when a bulk change fails', async () => {
    await renderPage()
    api.bulkUpdateKnowledgePoints.mockRejectedValueOnce(new ApiError('Update refused', 500, 'Error'))
    await userEvent.click(screen.getByLabelText('Select: TLB'))
    await userEvent.click(screen.getByLabelText('Select: Cache'))
    await userEvent.click(screen.getByRole('button', { name: 'Change kind' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Memory' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Update refused')
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('deletes selected points once and offers one Undo restoring them all', async () => {
    await renderPage()
    let release!: (result: { deleted: string[]; missing: string[] }) => void
    api.deleteKnowledgePoints.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    api.restoreKnowledgePoints.mockResolvedValue({ restored: ['p1', 'p3'], missing: [] })
    await userEvent.click(screen.getByLabelText('Select: TLB'))
    await userEvent.click(screen.getByLabelText('Select: Cache'))
    await userEvent.click(screen.getByRole('button', { name: 'Delete selected' }))
    const dialog = screen.getByRole('dialog')
    const confirm = within(dialog).getByRole('button', { name: 'Delete' })

    fireEvent.click(confirm)
    fireEvent.click(confirm)
    await waitFor(() => expect(confirm).toBeDisabled())
    expect(api.deleteKnowledgePoints).toHaveBeenCalledTimes(1)
    expect(api.deleteKnowledgePoints).toHaveBeenCalledWith(['p1', 'p3'])
    release({ deleted: ['p1', 'p3'], missing: [] })

    expect(await screen.findByText('Moved to Trash')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.queryByText('2 selected')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(api.restoreKnowledgePoints).toHaveBeenCalledTimes(1)
    expect(api.restoreKnowledgePoints).toHaveBeenCalledWith(['p1', 'p3'])
    expect(await screen.findByText('Restore')).toBeInTheDocument()
  })

  it('deletes a single row through the row menu with the same endpoint', async () => {
    await renderPage([TLB])
    api.deleteKnowledgePoints.mockResolvedValue({ deleted: ['p1'], missing: [] })
    const menu = await openRowMenu('TLB')
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete' }))
    expect(screen.getByText('Delete knowledge point')).toBeInTheDocument()
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(api.deleteKnowledgePoints).toHaveBeenCalledWith(['p1']))
    expect(await screen.findByText('Moved to Trash')).toBeInTheDocument()
  })

  it('explains missing deletions by term and restores only the deleted ids', async () => {
    await renderPage()
    api.deleteKnowledgePoints.mockResolvedValue({ deleted: ['p1'], missing: ['p3'] })
    api.restoreKnowledgePoints.mockResolvedValue({ restored: ['p1'], missing: [] })
    await userEvent.click(screen.getByLabelText('Select: TLB'))
    await userEvent.click(screen.getByLabelText('Select: Cache'))
    await userEvent.click(screen.getByRole('button', { name: 'Delete selected' }))
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))

    expect(await screen.findByText(/Not deleted, already gone: Cache/)).toBeInTheDocument()
    expect(screen.queryByText('2 selected')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(api.restoreKnowledgePoints).toHaveBeenCalledWith(['p1'])
  })

  it('only explains and refreshes when every deleted target was already gone', async () => {
    await renderPage()
    api.deleteKnowledgePoints.mockResolvedValue({ deleted: [], missing: ['p1'] })
    await userEvent.click(screen.getByLabelText('Select: TLB'))
    const callsBefore = api.listKnowledgePoints.mock.calls.length
    await userEvent.click(screen.getByRole('button', { name: 'Delete selected' }))
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))

    expect(await screen.findByText('Not deleted, already gone: TLB')).toBeInTheDocument()
    expect(screen.queryByText('Moved to Trash')).not.toBeInTheDocument()
    expect(api.listKnowledgePoints.mock.calls.length).toBeGreaterThan(callsBefore)
    expect(screen.queryByText('1 selected')).not.toBeInTheDocument()
  })

  it('keeps the selection and explains a failed delete', async () => {
    await renderPage()
    api.deleteKnowledgePoints.mockRejectedValueOnce(new ApiError('Delete refused', 500, 'Error'))
    await userEvent.click(screen.getByLabelText('Select: TLB'))
    await userEvent.click(screen.getByLabelText('Select: Cache'))
    await userEvent.click(screen.getByRole('button', { name: 'Delete selected' }))
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Delete refused')
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('saves an edit with Undo and reports an undo failure', async () => {
    await renderPage()
    api.updateKnowledgePoint.mockResolvedValue({ ...TLB, term: 'Translation cache', change_id: 'ed1' })
    api.undoKnowledgeChange.mockRejectedValueOnce(new ApiError('Not found', 404, 'Not Found'))
    const menu = await openRowMenu('TLB')
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByLabelText('Definition (optional)')).toHaveValue('Caches translations')
    const term = within(dialog).getByLabelText('Term')
    await userEvent.clear(term)
    await userEvent.type(term, 'Translation cache')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(api.updateKnowledgePoint).toHaveBeenCalledWith('p1', { base_version: 'v1', term: 'Translation cache' })
    expect(await screen.findByText('Knowledge point saved')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))

    expect(await screen.findByText('Task failed')).toBeInTheDocument()
    expect(screen.getByText('This change was already undone or is older than 7 days.')).toBeInTheDocument()
    expect(api.undoKnowledgeChange).toHaveBeenCalledWith('ed1')
  })

  it('explains a 404 when opening the editor and refreshes the list', async () => {
    await renderPage()
    api.getKnowledgePoint.mockRejectedValueOnce(new ApiError('Knowledge point not found', 404, 'Not Found'))
    const callsBefore = api.listKnowledgePoints.mock.calls.length
    const menu = await openRowMenu('TLB')
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Edit' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Knowledge point not found')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => expect(api.listKnowledgePoints.mock.calls.length).toBeGreaterThan(callsBefore))
  })

  it('merges a row into a target, reports conflicts, offers Undo and clears its selection', async () => {
    await renderPage()
    api.mergeKnowledgePoints.mockRejectedValueOnce(
      new ApiError('Merging these points would create a cycle of relations', 409, 'Conflict'),
    )
    const menu = await openRowMenu('Cache')
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Merge into another point' }))
    const dialog = within(screen.getByRole('dialog'))
    const target = await dialog.findByLabelText('TLB')
    expect(dialog.queryByLabelText('Cache')).not.toBeInTheDocument()
    await userEvent.click(target)
    await userEvent.click(dialog.getByRole('button', { name: 'Merge' }))
    expect(await dialog.findByRole('alert')).toHaveTextContent('cycle of relations')
    expect(api.mergeKnowledgePoints).toHaveBeenCalledWith('p1', 'p3')

    api.mergeKnowledgePoints.mockResolvedValueOnce({ ...TLB, term: 'TLB', change_id: 'm1' })
    api.undoKnowledgeChange.mockResolvedValue({ kind: 'merge', change_id: 'm1', restored: [], changed: [], missing: [] })
    fireEvent.click(screen.getByLabelText('Select: Cache'))
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    await userEvent.click(dialog.getByRole('button', { name: 'Merge' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(await screen.findByText('Merged into "TLB"')).toBeInTheDocument()
    expect(screen.queryByText('1 selected')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(await screen.findByText('Merge undone')).toBeInTheDocument()
    expect(api.undoKnowledgeChange).toHaveBeenCalledWith('m1')
  })

  it('exports all points and a row as BOM CSV and explains missing terms', async () => {
    const createObjectURL = vi.fn(() => 'blob:csv')
    const revokeObjectURL = vi.fn()
    const originalCreate = URL.createObjectURL
    const originalRevoke = URL.revokeObjectURL
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })
    let downloaded: { download: string; href: string } | null = null
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloaded = { download: this.download, href: this.href }
    })
    try {
      await renderPage()
      api.exportKnowledgePoints.mockResolvedValueOnce({ filename: 'all.csv', content: 'Term\nTLB', count: 1, missing: [] })
      await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Export all' }))

      await waitFor(() => expect(api.exportKnowledgePoints).toHaveBeenCalledWith(null))
      const blob = createObjectURL.mock.calls[0][0] as Blob
      expect(blob.type).toBe('text/csv;charset=utf-8')
      expect((await blobBytes(blob)).slice(0, 3)).toEqual([0xef, 0xbb, 0xbf])
      expect(await blobText(blob)).toContain('Term\nTLB')
      expect(downloaded).toEqual({ download: 'all.csv', href: 'blob:csv' })
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:csv')

      api.exportKnowledgePoints.mockResolvedValueOnce({ filename: 'one.csv', content: 'Term\nTLB', count: 1, missing: ['p1'] })
      const menu = await openRowMenu('TLB')
      await userEvent.click(within(menu).getByRole('menuitem', { name: 'Export' }))
      await waitFor(() => expect(api.exportKnowledgePoints).toHaveBeenLastCalledWith(['p1']))
      expect(await screen.findByText('Not exported, already deleted: TLB')).toBeInTheDocument()
    } finally {
      click.mockRestore()
      if (originalCreate) Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreate })
      else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL
      if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevoke })
      else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL
    }
  })
})
