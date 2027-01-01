import { createRef } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { NotificationContainer, NotificationProvider } from '@/components/NotificationSystem'
import { setAccountSession } from '@/lib/accountSession'
import type { RouteRenderContext } from '@/platform/routeCatalog'
import { ApiError } from '@/services/api/client'
import { renderSlotTree, settleLazyContent } from '@/test/slotHarness'
import { KnowledgePage } from './KnowledgePage'
import { PointDetails } from './PointDetails'

vi.mock('react-i18next', () => import('@/test/localeI18n'))
const api = vi.hoisted(() => ({
  listKnowledgePoints: vi.fn(),
  getKnowledgePoint: vi.fn(),
  listPointNotes: vi.fn(),
  explainKnowledgePoint: vi.fn(),
  setKnowledgeMastery: vi.fn(),
  undoKnowledgeMastery: vi.fn(),
  updateKnowledgePoint: vi.fn(),
  deleteKnowledgePoint: vi.fn(),
  deleteKnowledgePoints: vi.fn(),
  mergeKnowledgePoints: vi.fn(),
  restoreTrashItem: vi.fn(),
  getReviewStats: vi.fn(),
  listCourses: vi.fn(),
  undoKnowledgeChange: vi.fn(),
}))
vi.mock('@/services/api', async (original) => ({
  ...(await original<typeof import('@/services/api')>()),
  apiService: api,
}))

const first = {
  id: 'p1', term: 'TLB', kind: 'memory', mastery: 40, mastery_level: 'low', definition_excerpt: 'Cache…',
  next_review_at: null, last_answered_at: null,
}
const second = { ...first, id: 'p2', term: 'Paging' }
const detail = { ...first, definition: 'Cache of translations.\nFull definition.', version: 'v1', answers: [], changes: [] }
const saved = { id: 'e1', text: '**Saved explanation**', stale: false, has_previous: false }
const source = { task_id: 'source', title: 'Original', count: 0, is_source: true, sections: [] }
const note = {
  task_id: 'a&b', title: 'Memory management', count: 3, is_source: false,
  sections: [{ section_id: null, title: '', count: 1 }, { section_id: 'a#1', title: 'Addresses', count: 2 }],
}
const hint = 'Vibe Study opens beside a note that contains this term.'

function History() {
  const location = useLocation()
  const navigate = useNavigate()
  return <button onClick={() => navigate(-1)}>{location.pathname}{location.search}</button>
}

function openPage(url = '/knowledge?point=p1', vibe = true, previous?: string) {
  let getStudyRequest: (() => unknown) | undefined
  renderSlotTree(({ renderSlot, useWorkbenchPanels }) => (
    <MemoryRouter initialEntries={previous ? [previous, url] : [url]}>
      <History />
      <NotificationProvider>
        <NotificationContainer />
        <Routes>
          <Route path="/html-notes" element={<Link to="/knowledge?point=p2">Open in Knowledge points</Link>} />
          <Route path="/knowledge" element={
            <KnowledgePage renderSlot={renderSlot} useWorkbenchPanels={useWorkbenchPanels as RouteRenderContext['useWorkbenchPanels']} />
          } />
        </Routes>
      </NotificationProvider>
    </MemoryRouter>
  ), {
    optional: vibe,
    setup(ctx) {
      const entry = ctx.slots.entriesOfSlot('term.action').find((item) => item.options.id === 'deep-learn')
      const hooks = entry?.inject?.().hooks as { vibe: { getSnapshot(): { deepLearn: unknown } } } | undefined
      getStudyRequest = () => hooks?.vibe.getSnapshot().deepLearn
    },
  })
  return () => getStudyRequest?.()
}

beforeEach(() => {
  vi.resetAllMocks()
  setAccountSession(null)
  setAccountSession('reader')
  api.listKnowledgePoints.mockResolvedValue({ items: [first, second], total: 2 })
  api.getKnowledgePoint.mockImplementation(async (id) =>
    id === 'p1' ? detail : { ...detail, ...second, definition: 'Pages of memory' })
  api.listPointNotes.mockResolvedValue({ notes: [], truncated: false, index_building: false })
  api.getReviewStats.mockResolvedValue({ total_reviews: 0 })
  api.listCourses.mockResolvedValue([])
  api.updateKnowledgePoint.mockResolvedValue({ ...detail, change_id: null })
})

it('keeps one row open in the URL, including on Back, and preserves search parameters on collapse', async () => {
  openPage('/knowledge?q=cache&extra=1')
  const tlb = await screen.findByRole('button', { name: 'TLB' })
  const paging = screen.getByRole('button', { name: 'Paging' })
  tlb.focus()
  await userEvent.keyboard('{Enter}')
  expect(tlb).toHaveAttribute('aria-expanded', 'true')
  const row = await screen.findByRole('row', { name: /Full definition/ })
  expect(tlb).toHaveAttribute('aria-controls', row.id)
  expect(row).toBe(tlb.closest('tr')?.nextElementSibling)
  expect(within(row).getByRole('cell')).toHaveAttribute('colspan', '8')
  expect(within(row).getByText(/Full definition/).textContent).toBe(detail.definition)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText('/knowledge?q=cache&extra=1&point=p1')).toBeVisible()
  fireEvent.click(paging)
  expect(await screen.findByText('Pages of memory')).toBeVisible()
  expect(tlb).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(screen.getByText('/knowledge?q=cache&extra=1&point=p2'))
  expect(tlb).toHaveAttribute('aria-expanded', 'true')
  expect(paging).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(tlb)
  expect(screen.getByText('/knowledge?q=cache&extra=1')).toBeVisible()
  expect(screen.queryByText(/Full definition/)).toBeNull()
})

function trackScroll() {
  const original = HTMLElement.prototype.scrollIntoView
  const scroll = vi.fn()
  HTMLElement.prototype.scrollIntoView = scroll
  onTestFinished(() => { HTMLElement.prototype.scrollIntoView = original })
  return scroll
}

it('scrolls the linked row to the top when navigating from a note', async () => {
  const scroll = trackScroll()
  openPage('/html-notes?note=source')
  await userEvent.click(screen.getByRole('link', { name: 'Open in Knowledge points' }))
  expect(await screen.findByText('Pages of memory')).toBeVisible()
  const row = screen.getByRole('button', { name: 'Paging' }).closest('tr')
  expect(scroll.mock.instances).toEqual([row])
  expect(scroll).toHaveBeenCalledWith({ block: 'start' })
})

it('scrolls a linked row into view and displays its saved explanation immediately', async () => {
  const scroll = trackScroll()
  api.getKnowledgePoint.mockResolvedValue({ ...detail, explanation: saved })
  openPage()
  expect(await screen.findByText('Saved explanation')).toBeVisible()
  expect(scroll.mock.instances).toContain(screen.getByRole('button', { name: 'TLB' }).closest('tr'))
  expect(scroll).toHaveBeenCalledWith({ block: 'start' })
  expect(api.explainKnowledgePoint).not.toHaveBeenCalled()
})

it('keeps the page in place when a term is clicked', async () => {
  const scroll = trackScroll()
  openPage('/knowledge')
  fireEvent.click(await screen.findByRole('button', { name: 'TLB' }))
  expect(await screen.findByText(/Full definition/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Paging' }))
  expect(await screen.findByText('Pages of memory')).toBeVisible()
  expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
  expect(scroll).not.toHaveBeenCalledWith({ block: 'start' })
})

it('clears the point from the URL with replace when the expanded point is deleted', async () => {
  api.listKnowledgePoints
    .mockResolvedValueOnce({ items: [first, second], total: 2 })
    .mockResolvedValue({ items: [second], total: 1 })
  api.deleteKnowledgePoints.mockResolvedValue({ deleted: ['p1'], missing: [] })
  openPage('/knowledge?point=p1', true, '/knowledge')
  await screen.findByText(/Full definition/)
  fireEvent.click(screen.getByRole('button', { name: 'More actions: TLB' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
  expect(await screen.findByText('Moved to Trash')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Undo' })).toBeVisible()
  expect(screen.getByText('/knowledge')).toBeVisible()
  expect(screen.getByText('Paging')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(screen.getByText('/knowledge'))
  expect(screen.getByText('/knowledge')).toBeVisible()
  expect(screen.queryByText('/knowledge?point=p1')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('clears the point when a bulk delete includes the expanded point', async () => {
  api.listKnowledgePoints
    .mockResolvedValueOnce({ items: [first, second], total: 2 })
    .mockResolvedValue({ items: [second], total: 1 })
  api.deleteKnowledgePoints.mockResolvedValue({ deleted: ['p1', 'p2'], missing: [] })
  openPage()
  await screen.findByText(/Full definition/)
  fireEvent.click(screen.getByLabelText('Select: TLB'))
  fireEvent.click(screen.getByLabelText('Select: Paging'))
  fireEvent.click(screen.getByRole('button', { name: 'Delete selected' }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
  expect(await screen.findByText('/knowledge')).toBeVisible()
  expect(api.deleteKnowledgePoints).toHaveBeenCalledWith(['p1', 'p2'])
  expect(screen.queryByRole('alert')).toBeNull()
})

it('moves the point to the merge target with replace when the expanded point is merged away', async () => {
  let merged = false
  api.listKnowledgePoints.mockImplementation(async () => {
    const items = merged ? [second] : [first, second]
    return { items, total: items.length }
  })
  api.mergeKnowledgePoints.mockImplementation(async () => {
    merged = true
    return second
  })
  openPage('/knowledge?point=p1', true, '/knowledge')
  await screen.findByText(/Full definition/)
  fireEvent.click(screen.getByRole('button', { name: 'More actions: TLB' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Merge into another point' }))
  const dialog = await screen.findByRole('dialog')
  fireEvent.click(await within(dialog).findByLabelText('Paging'))
  fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' }))
  expect(await screen.findByText('Pages of memory')).toBeVisible()
  expect(api.mergeKnowledgePoints).toHaveBeenCalledWith('p2', 'p1')
  expect(screen.getByText('/knowledge?point=p2')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(screen.getByText('/knowledge?point=p2'))
  expect(screen.getByText('/knowledge')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('offers a closeable, editable detail above the table when a filter hides the linked point', async () => {
  api.listKnowledgePoints.mockResolvedValue({ items: [second], total: 30 })
  api.getKnowledgePoint.mockResolvedValueOnce({ ...detail, definition: '' })
  openPage('/knowledge?q=other&point=p1')
  const heading = await screen.findByRole('heading', { name: 'TLB' })
  expect(heading.compareDocumentPosition(screen.getByRole('table')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(screen.getByText('No definition yet.')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Edit' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Write a definition' }))
  const dialog = screen.getByRole('dialog')
  fireEvent.change(within(dialog).getByLabelText('Definition (optional)'), { target: { value: detail.definition } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(dialog).not.toBeInTheDocument())
  expect(await screen.findByText(/Full definition/, { selector: 'p' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.getByText('/knowledge?q=other')).toBeVisible()
  expect(screen.queryByText(/Full definition/)).toBeNull()
})

it('explains a deleted deep link even in an empty library and lets the reader dismiss it', async () => {
  api.listKnowledgePoints.mockResolvedValue({ items: [], total: 0 })
  api.getKnowledgePoint.mockRejectedValue(new ApiError('Knowledge point not found', 404, 'Not Found'))
  openPage()
  expect(await screen.findByRole('alert')).toHaveTextContent('This knowledge point was not found.')
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.getByText('No knowledge points yet')).toBeVisible()
})

it('labels the definition, foreign-language lines and note links by content language', async () => {
  api.getKnowledgePoint.mockResolvedValue({ ...detail, definition: '请看下面这句日语。\nこれは骨です。' })
  api.listPointNotes.mockResolvedValue({ notes: [{ ...source, title: '' }, { ...note, title: '日语笔记' }] })
  openPage()
  const definition = await screen.findByText('请看下面这句日语。', { selector: 'p' })
  expect(definition).toHaveAttribute('lang', 'zh-CN')
  expect(within(definition).getByText('これは骨です。')).toHaveAttribute('lang', 'ja')
  expect(await screen.findByRole('link', { name: '日语笔记' })).toHaveAttribute('lang', 'zh-CN')
  expect(screen.getByRole('link', { name: 'Addresses' })).toHaveAttribute('lang', 'en')
  expect(screen.getByRole('link', { name: 'Beginning of the note' })).not.toHaveAttribute('lang')
  expect(screen.getByRole('link', { name: 'Untitled note' })).not.toHaveAttribute('lang')
})

it('retries the notes lookup and links to the source, introduction and encoded sections', async () => {
  api.listPointNotes.mockRejectedValueOnce(new Error('Notes unavailable')).mockResolvedValueOnce({
    notes: [source, note], truncated: true, index_building: true,
  })
  openPage()
  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent('Notes unavailable')
  expect(screen.queryByText(hint)).toBeNull()
  fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
  const link = await screen.findByRole('link', { name: 'Original' })
  expect(link).toHaveAttribute('href', '/html-notes?note=source')
  expect(within(link.closest('li') as HTMLElement).getByText('Added from this note')).toBeVisible()
  expect(screen.getByRole('link', { name: note.title })).toHaveAttribute('href', '/html-notes?note=a%26b')
  expect(screen.getByRole('link', { name: 'Beginning of the note' })).toHaveAttribute('href', '/html-notes?note=a%26b')
  expect(screen.getByRole('link', { name: 'Addresses' })).toHaveAttribute('href', '/html-notes?note=a%26b&sec=a%231')
  expect(screen.getByText('2 mentions')).toBeVisible()
  expect(screen.getByText('Only the most recently edited notes are listed.')).toBeVisible()
  expect(screen.getByText('Notes are still being indexed, so this list may grow.')).toBeVisible()
})

it('explains in place using the first matching note and refreshes the list', async () => {
  api.listPointNotes.mockResolvedValue({ notes: [{ ...source, count: 1 }, note] })
  api.explainKnowledgePoint.mockResolvedValue(saved)
  openPage()
  await screen.findByText('Original')
  fireEvent.click(screen.getByRole('button', { name: 'Explain in detail' }))
  expect(await screen.findByText('Saved explanation')).toBeVisible()
  expect(api.explainKnowledgePoint).toHaveBeenCalledWith('p1', { task_id: 'source', replaces: null, language: 'en' })
  expect(api.listKnowledgePoints).toHaveBeenCalledTimes(2)
  expect(screen.getByText('/knowledge?point=p1')).toBeVisible()
})

it.each(['Vibe Study', 'Self-test'])('opens %s beside the first note that still contains the term', async (name) => {
  api.listPointNotes.mockResolvedValue({ notes: [source, note] })
  const studyRequest = openPage()
  await screen.findByText('Original')
  await settleLazyContent()
  fireEvent.click(screen.getByRole('button', { name }))
  expect(studyRequest()).toMatchObject({ taskId: 'a&b', pointId: 'p1', term: 'TLB', test: name === 'Self-test' })
  expect(screen.getByText('/html-notes?note=a%26b&panel=vibe')).toBeVisible()
})

it.each([true, false])('explains unavailable study actions only with the plugin enabled (%s)', async (vibe) => {
  openPage(undefined, vibe)
  expect(await screen.findByText('This term is not in your notes yet.')).toBeVisible()
  await settleLazyContent()
  if (vibe) {
    expect(screen.getByRole('button', { name: 'Vibe Study' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Self-test' })).toBeDisabled()
    expect(screen.getByText(hint)).toBeVisible()
  } else {
    expect(screen.queryByText(hint)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Vibe Study' })).toBeNull()
  }
})

it('updates the expanded row after marking as mastered and undoing it', async () => {
  const mastered = { ...first, mastery: 100, mastery_level: 'mastered' }
  api.listKnowledgePoints.mockResolvedValueOnce({ items: [first], total: 1 })
    .mockResolvedValueOnce({ items: [mastered], total: 1 })
  api.setKnowledgeMastery.mockResolvedValue({ ...mastered, undo: { before: first, after: mastered } })
  api.undoKnowledgeMastery.mockResolvedValue(first)
  openPage()
  fireEvent.click(await screen.findByRole('button', { name: 'Mark as mastered' }))
  const row = screen.getByRole('button', { name: 'TLB' }).closest('tr') as HTMLElement
  await waitFor(() => expect(within(row).getByText('100%')).toBeVisible())
  expect(api.setKnowledgeMastery).toHaveBeenCalledWith('p1', 'mark_mastered')
  expect(screen.getByRole('button', { name: 'Reset to not mastered' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Mark as mastered' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
  await waitFor(() => expect(within(row).getByText('40%')).toBeVisible())
  expect(screen.getByRole('button', { name: 'TLB' })).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByRole('button', { name: 'Mark as mastered' })).toBeVisible()
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

const changeAt = '2026-12-29T10:30:00.000Z'
const changeDate = new Date(changeAt).toLocaleString('en', {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit',
})
const course = { id: 'c1', name: 'Algorithms', sort_order: 0, prerequisite_ids: [], created_at: '', updated_at: '' }
const change = {
  change_id: 'ch1',
  at: changeAt,
  writer_label: 'Agent Smith',
  by_user: false,
  before: {
    term: 'Old TLB',
    kind: 'concept',
    definition: 'Old definition',
    course_id: 'c1',
    term_key: 'ignored-key',
    definition_source: 'ignored-source',
  },
  after: { definition: detail.definition, course_id: 'c1' },
  point_count: 1,
}
const changed = {
  ...detail,
  course_id: 'c1',
  changes: [change],
}

function mountDetails({ onClose = vi.fn() }: { onClose?: () => void } = {}) {
  const onChanged = vi.fn()
  const onEdit = vi.fn()
  render(
    <MemoryRouter>
      <NotificationProvider>
        <NotificationContainer />
        <PointDetails
          pointId="p1"
          expandedRow={createRef<HTMLTableRowElement>()}
          vibeEnabled={false}
          onChanged={onChanged}
          onEdit={onEdit}
          onClose={onClose}
        />
      </NotificationProvider>
    </MemoryRouter>,
  )
  return { onChanged, onEdit, onClose }
}

it('shows who last changed the point, its course, and the values before the change', async () => {
  api.getKnowledgePoint.mockResolvedValue(changed)
  api.listCourses.mockResolvedValue([course])
  mountDetails()
  expect(await screen.findByText(`Changed by Agent Smith on ${changeDate} · Term, Kind, Definition, Course`)).toBeVisible()
  expect(await screen.findByText('Algorithms')).toBeVisible()
  expect(screen.getByRole('heading', { name: 'TLB' })).toBeVisible()
  expect(api.listCourses).toHaveBeenCalledTimes(1)
  const toggle = screen.getByRole('button', { name: 'Before this change' })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('button', { name: /Earlier changes/ })).toBeNull()
  fireEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByText('Old TLB')).toBeVisible()
  expect(screen.getByText('Old definition')).toBeVisible()
  expect(screen.getByText('Concept')).toBeVisible()
  expect(screen.queryByText('ignored-key')).toBeNull()
  expect(screen.queryByText('ignored-source')).toBeNull()
  fireEvent.click(toggle)
  expect(screen.queryByText('Old TLB')).toBeNull()
})

it('shows you as writer and the empty definition and course before the change', async () => {
  api.getKnowledgePoint.mockResolvedValue({
    ...detail,
    changes: [
      {
        change_id: 'ch2',
        at: changeAt,
        writer_label: null,
        by_user: true,
        before: { definition: '', course_id: null },
        after: { definition: detail.definition },
        point_count: 1,
      },
    ],
  })
  mountDetails()
  expect(await screen.findByText(`Changed by you on ${changeDate} · Definition, Course`)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Before this change' }))
  expect(screen.getByText('No definition yet.')).toBeVisible()
  expect(screen.getByText('No course')).toBeVisible()
  expect(screen.queryByText('Concept')).toBeNull()
  expect(api.listCourses).not.toHaveBeenCalled()
})

it('keeps the last-change row hidden when the point has no recorded change', async () => {
  api.getKnowledgePoint.mockResolvedValue(detail)
  mountDetails()
  expect(await screen.findByText(/Full definition/)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Before this change' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Undo this change' })).toBeNull()
  expect(screen.queryByRole('button', { name: /Earlier changes/ })).toBeNull()
})

it('shows that a mastered point is due for review above the definition and opens the review page', async () => {
  api.getKnowledgePoint.mockResolvedValue({ ...detail, mastery: 100, mastery_level: 'mastered', needs_attention: true })
  render(
    <MemoryRouter initialEntries={['/knowledge']}>
      <History />
      <NotificationProvider>
        <Routes>
          <Route
            path="/knowledge"
            element={(
              <PointDetails
                pointId="p1"
                expandedRow={createRef<HTMLTableRowElement>()}
                vibeEnabled={false}
                onChanged={vi.fn()}
                onEdit={vi.fn()}
              />
            )}
          />
          <Route path="/review" element={<p>Review session</p>} />
        </Routes>
      </NotificationProvider>
    </MemoryRouter>,
  )
  const definition = await screen.findByText(/Full definition/)
  const review = await screen.findByRole('button', { name: 'Review now' })
  expect(screen.getByText('Time to review')).toBeVisible()
  expect(screen.getByText('Time to review').compareDocumentPosition(definition) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  fireEvent.click(review)
  expect(await screen.findByText('Review session')).toBeVisible()
  expect(screen.getByText('/review')).toBeVisible()
})

it('undoes the last change, reloads the detail and refreshes the list', async () => {
  const pending = deferred<void>()
  api.getKnowledgePoint.mockResolvedValueOnce(changed).mockResolvedValue(changed)
  api.undoKnowledgeChange.mockReturnValue(pending.promise.then(() => ({
    kind: 'edit', change_id: 'ch2', restored: ['p1'], changed: ['p1'], missing: [],
  })))
  const { onChanged } = mountDetails()
  const undo = await screen.findByRole('button', { name: 'Undo this change' })
  fireEvent.click(undo)
  expect(undo).toBeDisabled()
  expect(api.undoKnowledgeChange).toHaveBeenCalledWith('ch1')
  pending.resolve()
  expect(await screen.findByText('Change undone')).toBeVisible()
  expect(screen.getByText('Kept, changed again since: TLB')).toBeVisible()
  await waitFor(() => expect(onChanged).toHaveBeenCalled())
  expect(api.getKnowledgePoint).toHaveBeenCalledTimes(2)
})

it('warns how many points a bulk change touched and reports other points by count after undo', async () => {
  api.getKnowledgePoint.mockResolvedValue({
    ...changed,
    changes: [{ ...change, point_count: 3 }],
  })
  api.undoKnowledgeChange.mockResolvedValue({
    kind: 'edit', change_id: 'ch2', restored: ['p1', 'p2', 'p3'], changed: ['p1'], missing: ['p2', 'p3'],
  })
  mountDetails()
  const undo = await screen.findByRole('button', { name: 'Undo for all 3 points' })
  expect(screen.queryByRole('button', { name: 'Undo this change' })).toBeNull()
  fireEvent.click(undo)
  expect(await screen.findByText('Change undone')).toBeVisible()
  expect(screen.getByText(/Kept, changed again since: TLB/)).toBeVisible()
  expect(screen.getByText(/Not undone, already deleted: 2 knowledge points/)).toBeVisible()
  expect(screen.queryByText(/p2/)).toBeNull()
})

it.each([
  [new ApiError('Gone', 404, 'Not Found'), 'This change was already undone or is older than 7 days.'],
  [
    new ApiError('Conflict', 409, 'Conflict', { reason: 'term_taken' }),
    'Another knowledge point now uses the original term. Rename it first.',
  ],
])('explains why the change could not be undone (%s)', async (failure, expected) => {
  api.getKnowledgePoint.mockResolvedValue(changed)
  api.undoKnowledgeChange.mockRejectedValue(failure)
  mountDetails()
  fireEvent.click(await screen.findByRole('button', { name: 'Undo this change' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  expect(screen.getByRole('button', { name: 'Undo this change' })).toBeEnabled()
})


const originalDefinition = 'Original definition before the agent edit'
const earlierChange = {
  change_id: 'ch0',
  at: changeAt,
  writer_label: 'Agent Smith',
  by_user: false,
  before: { definition: originalDefinition },
  after: { definition: detail.definition },
  point_count: 1,
}
const moveCourseChange = {
  change_id: 'ch3',
  at: changeAt,
  writer_label: null,
  by_user: true,
  before: { course_id: null },
  after: { course_id: 'c1' },
  point_count: 1,
}
const latestChangeText = `Changed by you on ${changeDate} · Course`
const earlierChangeText = `Changed by Agent Smith on ${changeDate} · Definition`

function twoChangeDetail() {
  return {
    ...detail,
    course_id: 'c1',
    changes: [moveCourseChange, earlierChange],
  }
}

it('expands earlier changes, shows the original definition, and undoes that change', async () => {
  const current = twoChangeDetail()
  api.getKnowledgePoint.mockResolvedValueOnce(current).mockResolvedValue(current)
  api.listCourses.mockResolvedValue([course])
  api.undoKnowledgeChange.mockResolvedValue({
    kind: 'edit', change_id: 'ch2', restored: ['p1'], changed: ['p1'], missing: [],
  })
  const { onChanged } = mountDetails()

  expect(await screen.findByText(latestChangeText)).toBeVisible()
  const toggle = screen.getByRole('button', { name: 'Earlier changes (1)' })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByText(earlierChangeText)).toBeNull()

  fireEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByText(earlierChangeText)).toBeVisible()
  expect(screen.queryByText(originalDefinition)).toBeNull()
  fireEvent.click(screen.getAllByRole('button', { name: 'Before this change' })[1])
  expect(screen.getByText(originalDefinition)).toBeVisible()

  fireEvent.click(screen.getAllByRole('button', { name: 'Undo this change' })[1])
  expect(api.undoKnowledgeChange).toHaveBeenCalledWith('ch0')
  await waitFor(() => expect(api.getKnowledgePoint).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(onChanged).toHaveBeenCalled())
})

it('disables every undo button and sends one request while an undo is in progress', async () => {
  const pending = deferred<void>()
  api.getKnowledgePoint.mockResolvedValue(twoChangeDetail())
  api.undoKnowledgeChange.mockReturnValue(pending.promise.then(() => ({
    kind: 'edit', change_id: 'ch4', restored: ['p1'], changed: [], missing: [],
  })))
  mountDetails()

  fireEvent.click(await screen.findByRole('button', { name: 'Earlier changes (1)' }))
  const undoButtons = screen.getAllByRole('button', { name: 'Undo this change' })
  expect(undoButtons).toHaveLength(2)
  fireEvent.click(undoButtons[0])
  fireEvent.click(undoButtons[0])
  fireEvent.click(undoButtons[1])
  expect(undoButtons[0]).toBeDisabled()
  expect(undoButtons[1]).toBeDisabled()
  expect(api.undoKnowledgeChange).toHaveBeenCalledTimes(1)
  expect(api.undoKnowledgeChange).toHaveBeenCalledWith('ch3')
  pending.resolve()
  await waitFor(() => expect(api.getKnowledgePoint).toHaveBeenCalledTimes(2))
})

it('shows an undo failure under the change that failed', async () => {
  api.getKnowledgePoint.mockResolvedValue(twoChangeDetail())
  api.undoKnowledgeChange.mockRejectedValue(
    new ApiError('Conflict', 409, 'Conflict', { reason: 'term_taken' }),
  )
  mountDetails()

  await screen.findByText(latestChangeText)
  fireEvent.click(screen.getByRole('button', { name: 'Earlier changes (1)' }))
  const earlierEntry = screen.getByText(earlierChangeText).closest('.space-y-tight') as HTMLElement
  fireEvent.click(within(earlierEntry).getByRole('button', { name: 'Undo this change' }))

  const alert = await within(earlierEntry).findByRole('alert')
  expect(alert).toHaveTextContent('Another knowledge point now uses the original term. Rename it first.')
  const latestEntry = screen.getByText(latestChangeText).closest('.space-y-tight') as HTMLElement
  expect(within(latestEntry).queryByRole('alert')).toBeNull()
  expect(within(earlierEntry).getByRole('button', { name: 'Undo this change' })).toBeEnabled()
})

it('loads course names for a course that appears only in an earlier change', async () => {
  api.getKnowledgePoint.mockResolvedValue({
    ...detail,
    changes: [
      {
        change_id: 'ch5',
        at: changeAt,
        writer_label: null,
        by_user: true,
        before: { definition: 'Old' },
        after: { definition: detail.definition },
        point_count: 1,
      },
      {
        change_id: 'ch6',
        at: changeAt,
        writer_label: null,
        by_user: true,
        before: { course_id: 'c1' },
        after: { course_id: null },
        point_count: 1,
      },
    ],
  })
  api.listCourses.mockResolvedValue([course])
  mountDetails()

  await screen.findByText(`Changed by you on ${changeDate} · Definition`)
  expect(api.listCourses).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Earlier changes (1)' }))
  const earlierEntry = screen
    .getByText(`Changed by you on ${changeDate} · Course`)
    .closest('.space-y-tight') as HTMLElement
  fireEvent.click(within(earlierEntry).getByRole('button', { name: 'Before this change' }))
  expect(within(earlierEntry).getByText('Algorithms')).toBeVisible()
})
