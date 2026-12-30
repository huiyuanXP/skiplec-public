import { setAccountSession } from '../../lib/accountSession'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlobalSearch, type GlobalSearchDocument } from './GlobalSearch'
import { recordRecentNote, recordRecentSearch, RECENT_SEARCHES_STORAGE_KEY } from '../../pages/HtmlNotes/noteRecents'
import { apiService } from '../../services/api'
import type { UnifiedSearchGroup, UnifiedSearchItem } from '../../services/api/htmlNotesApi'
import type { Course, NoteFolder, PaperFolder } from '../../services/api/types'
import type { HtmlNoteView } from '../../pages/HtmlNotes/types'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (key === 'Knowledge') return '知识点'
      let text = key
      if (vars) for (const [name, value] of Object.entries(vars)) text = text.replaceAll(`{{${name}}}`, String(value))
      return text
    },
  }),
}))
vi.mock('../../services/api', () => ({ apiService: { searchNotes: vi.fn(), searchAll: vi.fn(), listPaperFolders: vi.fn() } }))

const note = (id: string, title: string): HtmlNoteView =>
  ({ id, taskId: id, fileName: `${title}.md`, title, noteType: 'markdown' }) as HtmlNoteView
const notes = [note('a', 'Neuroscience 101'), note('b', 'Linear algebra'), note('c', 'Brain basics')]
const folders = [
  { id: 'f1', name: 'Readings', course_id: 'c1', is_collapsed: false, sort_order: 0, created_at: '', updated_at: '' },
] as unknown as NoteFolder[]
const courses = [
  { id: 'c1', name: 'Entropy 101', sort_order: 0, prerequisite_ids: [], created_at: '', updated_at: '' },
  { id: 'c2', name: 'Other 202', sort_order: 1, prerequisite_ids: [], created_at: '', updated_at: '' },
] as unknown as Course[]
const paperFolder = (id: string, name: string, courseId: string | null): PaperFolder =>
  ({ id, name, sort_order: 0, is_collapsed: false, course_id: courseId, version: 1, created_at: '', updated_at: '' })
const paperFolders = [paperFolder('pf1', 'Readings', 'c1'), paperFolder('pf2', 'Readings', 'c2')]

const hit: UnifiedSearchItem = {
  type: 'note',
  id: 'z/Zebra.md',
  title: 'Zebra stripes',
  snippet: 'The brain decodes stripes.',
  task_id: 'z',
  file_name: 'Zebra.md',
  note_type: 'markdown',
}
const group = (type: UnifiedSearchGroup['type'], items: Partial<UnifiedSearchItem>[], extra: Partial<UnifiedSearchGroup> = {}): UnifiedSearchGroup =>
  ({ type, status: 'ok', items: items.map((item) => ({ type, id: item.id ?? 'x', title: item.title ?? 'T', ...item })), next_cursor: null, ...extra })
const searchResponse = (groups: UnifiedSearchGroup[]) => ({ query: 'entropy', limit: 5, groups })

function setup(extra: Partial<React.ComponentProps<typeof GlobalSearch>> = {}) {
  const props = {
    open: true,
    notes,
    courses,
    folders,
    selectedNote: null,
    onOpen: vi.fn(),
    onClose: vi.fn(),
    onOpenResult: vi.fn(),
    ...extra,
  }
  render(<GlobalSearch {...props} />)
  return props
}
const input = () => screen.getByRole('combobox', { name: 'Quick switcher' })
// Native `<select>` options also have the option role; read the results list only.
const listedOptions = () => within(screen.getByRole('listbox')).queryAllByRole('option')
const optionTitles = () => listedOptions().map((option) => option.textContent)

const roots: HTMLElement[] = []
let debounce: { mockRestore: () => void }
const mountBody = (html: string, kind: 'note' | 'paper' = 'note') => {
  const root = document.createElement('div')
  root.innerHTML = html
  document.body.appendChild(root)
  roots.push(root)
  const reveal = vi.fn()
  const documentSource: GlobalSearchDocument = { kind, root: () => root, reveal }
  return { root, reveal, documentSource }
}

beforeEach(() => {
  setAccountSession('first')
  vi.clearAllMocks()
  localStorage.clear()
  window.history.replaceState(null, '', '/html-notes')
  vi.mocked(apiService.searchAll).mockReset()
  vi.mocked(apiService.searchAll).mockResolvedValue(searchResponse([group('note', [hit])]))
  vi.mocked(apiService.listPaperFolders).mockReset()
  vi.mocked(apiService.listPaperFolders).mockResolvedValue([])
  // The 250 ms search debounce would be real waiting on every query; run it as the next task.
  const schedule = globalThis.setTimeout
  debounce = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: TimerHandler, delay?: number) =>
    schedule(handler, delay === 250 ? 0 : delay)) as typeof setTimeout)
})

afterEach(() => {
  debounce.mockRestore()
  act(() => setAccountSession(null))
  while (roots.length) roots.pop()?.remove()
})

describe('global search', () => {
  it('renders nothing while closed', () => {
    setup({ open: false })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('focuses the input and lists recently opened notes for an empty query', () => {
    recordRecentNote(notes[1])
    recordRecentNote(notes[0])
    setup()
    expect(screen.getByRole('dialog', { name: 'Quick switcher' })).toBeVisible()
    expect(input()).toHaveFocus()
    expect(screen.getByText('Recent notes')).toBeVisible()
    expect(optionTitles().slice(0, 2)).toEqual(['Neuroscience 101', 'Linear algebra'])
    expect(optionTitles()).toContain('Courses')
    expect(apiService.searchAll).not.toHaveBeenCalled()
  })

  it('uses the heading for recent notes and matches both names without renaming the opened note', async () => {
    const original = { ...note('a', 'note'), heading: 'Vectors' }
    recordRecentNote(original)
    const props = setup({ notes: [original] })
    expect(optionTitles()[0]).toBe('Vectors')
    fireEvent.change(input(), { target: { value: 'note' } })
    expect(optionTitles()[0]).toBe('Vectors')
    fireEvent.change(input(), { target: { value: 'vec' } })
    expect(optionTitles()[0]).toBe('Vectors')
    await userEvent.keyboard('{Enter}')
    expect(props.onOpenResult).toHaveBeenCalledWith({ kind: 'note', note: original, query: 'vec' })
  })

  it('resolves full-text labels by task and preserves the course, snippet and search destination', async () => {
    const result = { ...hit, title: 'note', course_name: 'Biology' }
    vi.mocked(apiService.searchAll).mockResolvedValue(searchResponse([group('note', [result])]))
    const props = setup({ notes: [{ ...note('z', 'note'), heading: 'Vision' }] })
    fireEvent.change(input(), { target: { value: 'brain' } })
    const option = await within(screen.getByRole('listbox')).findByRole('option', { name: /Vision/ })
    expect(option).toHaveTextContent('Biology')
    expect(option).toHaveTextContent('The brain decodes stripes.')
    await userEvent.click(option)
    expect(props.onOpenResult).toHaveBeenCalledWith({ kind: 'item', item: result, query: 'brain' })
  })

  it('distinguishes recent notes with the same title across courses', () => {
    const first = { ...note('a', 'Lecture'), courseId: 'c1', heading: 'Vectors' }
    const second = { ...note('b', 'Lecture'), courseId: 'c2', heading: 'Matrices' }
    recordRecentNote(first)
    recordRecentNote(second)
    setup({ notes: [first, second] })
    expect(listedOptions()[0]).toHaveAccessibleName('Lecture Matrices')
    expect(listedOptions()[1]).toHaveAccessibleName('Lecture Vectors')
  })

  it('uses the whole title for the language of a recent note and its highlighted match', () => {
    const japanese = note('ja', '日本語のノート')
    recordRecentNote(japanese)
    setup({ notes: [japanese] })
    expect(screen.getByText(japanese.title)).toHaveAttribute('lang', 'ja')

    fireEvent.change(input(), { target: { value: '日本語' } })
    const highlight = screen.getByText('日本語', { selector: 'mark' })
    expect(highlight.parentElement).toHaveTextContent(japanese.title)
    expect(highlight.parentElement).toHaveAttribute('lang', 'ja')
  })

  it('offers navigation without recent entries on an empty query', () => {
    setup()
    expect(screen.getByText('Jump to')).toBeVisible()
    expect(screen.getByRole('option', { name: 'Courses' })).toBeVisible()
    expect(screen.queryByText('Recent notes')).not.toBeInTheDocument()
  })

  it('leaves the page the reader is on out of the destinations', () => {
    window.history.replaceState(null, '', '/paper-reader')
    setup()
    expect(screen.queryByRole('option', { name: 'Paper Reader' })).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Courses' })).toBeVisible()
  })

  it('puts workspace destinations after recent notes and opens one with the keyboard', async () => {
    recordRecentNote(notes[1])
    const onOpenResult = vi.fn()
    const props = setup({ onOpenResult })

    expect(optionTitles()).toEqual(['Linear algebra', 'Courses', '知识点', 'Paper Reader', 'Setting'])
    expect(screen.getByText('Jump to')).toBeVisible()
    expect(screen.getByText('知识点')).not.toHaveAttribute('lang')
    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(props.onClose).toHaveBeenCalledOnce()
    expect(onOpenResult).toHaveBeenCalledWith({ kind: 'navigate', path: '/courses' })
    expect(apiService.searchAll).not.toHaveBeenCalled()
  })

  it('filters by the translated page name even when full-text search fails', async () => {
    vi.mocked(apiService.searchAll).mockRejectedValueOnce(new Error('offline'))
    const onOpenResult = vi.fn()
    setup({ onOpenResult })
    fireEvent.change(input(), { target: { value: '知识' } })

    expect(await screen.findByRole('alert')).toHaveTextContent('Search failed. Try again.')
    expect(optionTitles()).toEqual(['知识点'])
    await userEvent.click(listedOptions()[0])
    expect(onOpenResult).toHaveBeenCalledWith({ kind: 'navigate', path: '/knowledge' })
  })

  it('keeps the selected destination when full-text hits arrive above it', async () => {
    let finishSearch!: (response: ReturnType<typeof searchResponse>) => void
    vi.mocked(apiService.searchAll).mockReturnValueOnce(new Promise((resolve) => { finishSearch = resolve }))
    const onOpenResult = vi.fn()
    setup({ notes: [note('a', 'Paper notes')], onOpenResult })
    fireEvent.change(input(), { target: { value: 'paper' } })
    expect(optionTitles()).toEqual(['Paper notes', 'Paper Reader'])

    await userEvent.keyboard('{ArrowDown}')
    expect(listedOptions()[1]).toHaveAttribute('aria-selected', 'true')
    await waitFor(() => expect(apiService.searchAll).toHaveBeenCalledOnce())
    await act(async () => finishSearch(searchResponse([group('note', [hit])])))
    expect(optionTitles()).toEqual(['Paper notes', expect.stringContaining('Zebra'), 'Paper Reader'])
    expect(listedOptions()[2]).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{Enter}')
    expect(onOpenResult).toHaveBeenCalledWith({ kind: 'navigate', path: '/paper-reader' })
  })

  it('fuzzy-matches titles at once and adds unified full-text hits below them', async () => {
    setup()
    fireEvent.change(input(), { target: { value: 'brain' } })
    expect(optionTitles()).toEqual(['Brain basics'])
    await waitFor(() => expect(optionTitles()).toHaveLength(2))
    expect(apiService.searchAll).toHaveBeenCalledWith({
      q: 'brain',
      types: undefined,
      course_id: undefined,
      folder_id: undefined,
      modified_after: undefined,
      limit: 5,
    })
    expect(optionTitles()[0]).toBe('Brain basics')
    expect(optionTitles()[1]).toContain('Zebra stripes')
    expect(within(screen.getByRole('listbox')).getAllByText('Full-text results').length).toBeGreaterThan(0)
  })

  it('does not repeat a note that is already a title match', async () => {
    vi.mocked(apiService.searchAll).mockResolvedValue(
      searchResponse([
        group('note', [
          { id: 'c/Brain basics.md', task_id: 'c', file_name: 'Brain basics.md', title: 'Brain basics' },
          hit,
        ]),
      ]),
    )
    setup()
    fireEvent.change(input(), { target: { value: 'brain' } })
    await waitFor(() => expect(optionTitles()).toHaveLength(2))
    expect(optionTitles().filter((title) => title?.startsWith('Brain basics'))).toHaveLength(1)
  })

  it('renders every hit type in its own labeled group with its destination', async () => {
    vi.mocked(apiService.searchAll).mockResolvedValue(
      searchResponse([
        group('folder', [{ id: 'f1', title: 'Readings', course_name: 'Entropy 101', note_count: 0 }]),
        group('knowledge', [{ id: 'k1', title: 'Entropy', snippet: 'disorder' }]),
        group('conversation', [{ id: 'v1', title: 'Entropy questions', message_count: 3 }]),
        group('paper', [{ id: 'p1', title: 'Entropy paper' }]),
        group('course', [{ id: 'c1', title: 'Entropy 101' }]),
      ]),
    )
    const props = setup()
    fireEvent.change(input(), { target: { value: 'entropy' } })

    const list = () => within(screen.getByRole('listbox'))
    await waitFor(() => expect(list().getByRole('option', { name: /Readings/ })).toBeVisible())
    expect(list().getByText('Folders')).toBeVisible()
    expect(list().getByText('Knowledge points')).toBeVisible()
    expect(list().getByText('Conversations')).toBeVisible()
    expect(list().getByText('3 messages')).not.toHaveAttribute('lang')
    expect(list().getByText('Papers')).toBeVisible()
    expect(list().getByText('Courses')).toBeVisible()

    await userEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Readings/ }))
    expect(props.onOpenResult).toHaveBeenCalledWith({ kind: 'item', item: expect.objectContaining({ type: 'folder', id: 'f1' }), query: 'entropy' })
  })

  it('toggles a type chip and searches only the remaining types', async () => {
    setup()
    fireEvent.change(input(), { target: { value: 'entropy' } })
    await userEvent.click(screen.getByRole('button', { name: 'Papers' }))

    await waitFor(() =>
      expect(apiService.searchAll).toHaveBeenLastCalledWith(
        expect.objectContaining({ types: 'note,folder,knowledge,conversation,course' }),
      ),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Papers' }))
    await waitFor(() =>
      expect(apiService.searchAll).toHaveBeenLastCalledWith(expect.objectContaining({ types: undefined })),
    )
  })

  it('groups note and paper folders in the folder filter when both exist', async () => {
    vi.mocked(apiService.listPaperFolders).mockResolvedValue(paperFolders)
    setup()
    const folderSelect = screen.getByRole('combobox', { name: 'Folder' })
    await waitFor(() => expect(within(folderSelect).getByRole('group', { name: 'Paper folders' })).toBeInTheDocument())
    const noteGroup = within(folderSelect).getByRole('group', { name: 'Note folders' })
    const paperGroup = within(folderSelect).getByRole('group', { name: 'Paper folders' })
    expect(within(noteGroup).getByRole('option', { name: 'Readings' })).toBeInTheDocument()
    expect(within(paperGroup).getByRole('option', { name: 'Readings · Entropy 101' })).toBeInTheDocument()
    expect(within(paperGroup).getByRole('option', { name: 'Readings · Other 202' })).toBeInTheDocument()
  })

  it('keeps the folder filter flat when only one folder kind exists', async () => {
    setup()
    const folderSelect = () => screen.getByRole('combobox', { name: 'Folder' })
    await waitFor(() => expect(apiService.listPaperFolders).toHaveBeenCalled())
    expect(within(folderSelect()).queryByRole('group')).not.toBeInTheDocument()
    expect(within(folderSelect()).getByRole('option', { name: 'Readings' })).toBeInTheDocument()

    cleanup()
    vi.mocked(apiService.listPaperFolders).mockResolvedValue(paperFolders.slice(0, 1))
    setup({ folders: [] })
    await waitFor(() => expect(within(folderSelect()).getByRole('option', { name: 'Readings' })).toBeInTheDocument())
    expect(within(folderSelect()).queryByRole('group')).not.toBeInTheDocument()
  })

  it('filters by a paper folder and hides client-side title matches', async () => {
    vi.mocked(apiService.listPaperFolders).mockResolvedValue(paperFolders)
    vi.mocked(apiService.searchAll).mockResolvedValue(
      searchResponse([group('paper', [{ id: 'p1', title: 'Entropy paper', folder_id: 'pf1', folder_name: 'Readings' }])]),
    )
    setup()
    fireEvent.change(input(), { target: { value: 'brain' } })
    expect(optionTitles()).toContain('Brain basics')
    const folderSelect = screen.getByRole('combobox', { name: 'Folder' })
    await waitFor(() => expect(within(folderSelect).getByRole('option', { name: 'Readings · Entropy 101' })).toBeInTheDocument())
    fireEvent.change(folderSelect, { target: { value: 'pf1' } })
    await waitFor(() =>
      expect(apiService.searchAll).toHaveBeenLastCalledWith(expect.objectContaining({ folder_id: 'pf1' })),
    )
    await waitFor(() => expect(within(screen.getByRole('listbox')).getByRole('option', { name: /Entropy paper/ })).toBeVisible())
    expect(optionTitles()).not.toContain('Brain basics')
  })

  it('marks a paper folder hit with its kind', async () => {
    vi.mocked(apiService.searchAll).mockResolvedValue(
      searchResponse([
        group('folder', [
          { id: 'pf1', title: 'Readings', course_name: 'Entropy 101', folder_kind: 'paper', paper_count: 2 },
          { id: 'f1', title: 'Lecture notes', course_name: 'Entropy 101', folder_kind: 'note', note_count: 3 },
        ]),
      ]),
    )
    setup()
    fireEvent.change(input(), { target: { value: 'entropy' } })
    const option = await within(screen.getByRole('listbox')).findByRole('option', { name: /Readings/ })
    expect(option).toHaveTextContent('Entropy 101 · Paper folder')
    const noteOption = within(screen.getByRole('listbox')).getByRole('option', { name: /Lecture notes/ })
    expect(noteOption).not.toHaveTextContent('Paper folder')
  })

  it('keeps searching when paper folders fail to load', async () => {
    vi.mocked(apiService.listPaperFolders).mockRejectedValue(new Error('offline'))
    setup()
    await waitFor(() => expect(apiService.listPaperFolders).toHaveBeenCalled())
    const folderSelect = screen.getByRole('combobox', { name: 'Folder' })
    expect(within(folderSelect).getByRole('option', { name: 'Readings' })).toBeInTheDocument()
    expect(within(folderSelect).queryByRole('group')).not.toBeInTheDocument()
    fireEvent.change(input(), { target: { value: 'entropy' } })
    await waitFor(() => expect(within(screen.getByRole('listbox')).getByRole('option', { name: /Zebra/ })).toBeVisible())
  })

  it('ignores paper folders that arrive after the panel closed', async () => {
    let finish!: (folders: PaperFolder[]) => void
    vi.mocked(apiService.listPaperFolders).mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const props = {
      notes,
      courses,
      folders,
      selectedNote: null,
      onOpen: vi.fn(),
      onClose: vi.fn(),
      onOpenResult: vi.fn(),
    }
    const { rerender } = render(<GlobalSearch open {...props} />)
    rerender(<GlobalSearch open={false} {...props} />)
    await act(async () => finish(paperFolders))
    rerender(<GlobalSearch open {...props} />)
    const folderSelect = screen.getByRole('combobox', { name: 'Folder' })
    expect(within(folderSelect).queryByRole('group')).not.toBeInTheDocument()
  })

  it('sends the course, folder and date filters with the query', async () => {
    setup()
    fireEvent.change(input(), { target: { value: 'entropy' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Course' }), { target: { value: 'c1' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Folder' }), { target: { value: '__none__' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Modified' }), { target: { value: 'week' } })

    await waitFor(() => {
      const calls = vi.mocked(apiService.searchAll).mock.calls
      const call = calls[calls.length - 1]?.[0]
      expect(call?.course_id).toBe('c1')
      expect(call?.folder_id).toBe('')
      const modifiedAfter = call?.modified_after ?? ''
      expect(modifiedAfter).toBeTruthy()
      expect(new Date(modifiedAfter).getTime()).toBeLessThan(Date.now())
    })
  })

  it('loads the next page of a group onto the same list', async () => {
    vi.mocked(apiService.searchAll)
      .mockResolvedValueOnce(searchResponse([group('note', [{ id: 'n1/N.md', task_id: 'n1', file_name: 'N.md', title: 'Entropy one' }], { next_cursor: 5 })]))
      .mockResolvedValueOnce(searchResponse([group('note', [{ id: 'n2/M.md', task_id: 'n2', file_name: 'M.md', title: 'Entropy two' }])]))
    setup()
    fireEvent.change(input(), { target: { value: 'entropy' } })

    await waitFor(() => expect(within(screen.getByRole('listbox')).getByRole('option', { name: /Entropy one/ })).toBeVisible())
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))

    await waitFor(() => expect(within(screen.getByRole('listbox')).getByRole('option', { name: /Entropy two/ })).toBeVisible())
    expect(apiService.searchAll).toHaveBeenLastCalledWith(
      expect.objectContaining({ types: 'note', limit: 5, cursors: { note: 5 } }),
    )
    expect(within(screen.getByRole('listbox')).getByRole('option', { name: /Entropy one/ })).toBeVisible()
  })

  it('moves the selection with the arrow keys, wrapping around, and opens a note with Enter', async () => {
    const props = setup()
    fireEvent.change(input(), { target: { value: 'brain' } })
    await waitFor(() => expect(optionTitles()).toHaveLength(2))
    expect(listedOptions()[0]).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{ArrowDown}')
    expect(listedOptions()[1]).toHaveAttribute('aria-selected', 'true')
    expect(input()).toHaveAttribute('aria-activedescendant', listedOptions()[1].id)
    await userEvent.keyboard('{ArrowDown}')
    expect(listedOptions()[0]).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{ArrowUp}{ArrowUp}')
    expect(listedOptions()[0]).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{Enter}')
    expect(props.onOpenResult).toHaveBeenCalledWith({ kind: 'note', note: notes[2], query: 'brain' })
    expect(props.onClose).toHaveBeenCalled()
  })

  it('opens a unified note hit with the typed query so the reader jumps to the match', async () => {
    const props = setup()
    fireEvent.change(input(), { target: { value: 'stripes' } })
    await waitFor(() => expect(within(screen.getByRole('listbox')).getByRole('option', { name: /Zebra/ })).toBeVisible())
    await userEvent.keyboard('{Enter}')
    expect(props.onOpenResult).toHaveBeenCalledTimes(1)
    expect(props.onOpenResult).toHaveBeenCalledWith({ kind: 'item', item: hit, query: 'stripes' })
  })

  it('opens a clicked option', async () => {
    recordRecentNote(notes[1])
    const props = setup()
    await userEvent.click(screen.getByRole('option', { name: /Linear algebra/ }))
    expect(props.onOpenResult).toHaveBeenCalledWith({ kind: 'note', note: notes[1], query: '' })
  })

  it('closes on Escape and on a click outside the panel', async () => {
    const props = setup()
    await userEvent.keyboard('{Escape}')
    expect(props.onClose).toHaveBeenCalledTimes(1)
    fireEvent.mouseDown(screen.getByRole('dialog').parentElement as HTMLElement)
    expect(props.onClose).toHaveBeenCalledTimes(2)
  })

  it('does nothing on Enter when there is nothing to open', async () => {
    vi.mocked(apiService.searchAll).mockResolvedValue(searchResponse([]))
    const props = setup()
    fireEvent.change(input(), { target: { value: 'zzzz' } })
    await waitFor(() => expect(screen.getByText('No matching notes')).toBeVisible())
    await userEvent.keyboard('{Enter}')
    expect(props.onOpenResult).not.toHaveBeenCalled()
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it('shows an empty state when nothing matches', async () => {
    vi.mocked(apiService.searchAll).mockResolvedValue(searchResponse([]))
    setup()
    fireEvent.change(input(), { target: { value: 'qqq' } })
    expect(await screen.findByText('No matching notes')).toBeVisible()
  })

  it('keeps title matches usable when the unified search fails', async () => {
    vi.mocked(apiService.searchAll).mockRejectedValue(new Error('offline'))
    const props = setup()
    fireEvent.change(input(), { target: { value: 'brain' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Search failed. Try again.')
    expect(optionTitles()).toEqual(['Brain basics'])
    await userEvent.keyboard('{Enter}')
    expect(props.onOpenResult).toHaveBeenCalledWith({ kind: 'note', note: notes[2], query: 'brain' })
  })

  it('reports a search index that is still building', async () => {
    vi.mocked(apiService.searchAll).mockResolvedValue(
      searchResponse([group('note', [], { index_status: 'building' })]),
    )
    setup()
    fireEvent.change(input(), { target: { value: 'brain' } })
    expect(await screen.findByText('Building search index… Results will update automatically.')).toBeVisible()
  })

  it('reports group-level failures without dropping the working groups', async () => {
    vi.mocked(apiService.searchAll).mockResolvedValue(
      searchResponse([group('conversation', [], { status: 'failed' }), group('note', [hit])]),
    )
    setup()
    fireEvent.change(input(), { target: { value: 'entropy' } })
    expect(await screen.findByText('Some result types are unavailable right now.')).toBeVisible()
    expect(within(screen.getByRole('listbox')).getByRole('option', { name: /Zebra/ })).toBeVisible()
  })

  it('ignores a response that arrives after the query changed', async () => {
    let finish!: (value: ReturnType<typeof searchResponse>) => void
    vi.mocked(apiService.searchAll).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    setup()
    fireEvent.change(input(), { target: { value: 'stripes' } })
    await waitFor(() => expect(apiService.searchAll).toHaveBeenCalledTimes(1))
    fireEvent.change(input(), { target: { value: '' } })
    await act(async () => finish(searchResponse([group('note', [hit])])))
    expect(screen.queryByText('Zebra stripes')).not.toBeInTheDocument()
  })

  it('starts empty each time it is reopened', () => {
    const { rerender } = render(
      <GlobalSearch
        open
        notes={notes}
        courses={courses}
        folders={folders}
        selectedNote={null}
        onOpen={vi.fn()}
        onClose={vi.fn()}
        onOpenResult={vi.fn()}
      />,
    )
    fireEvent.change(input(), { target: { value: 'brain' } })
    rerender(
      <GlobalSearch
        open={false}
        notes={notes}
        courses={courses}
        folders={folders}
        selectedNote={null}
        onOpen={vi.fn()}
        onClose={vi.fn()}
        onOpenResult={vi.fn()}
      />,
    )
    rerender(
      <GlobalSearch
        open
        notes={notes}
        courses={courses}
        folders={folders}
        selectedNote={null}
        onOpen={vi.fn()}
        onClose={vi.fn()}
        onOpenResult={vi.fn()}
      />,
    )
    expect(input()).toHaveValue('')
  })

  it('excludes client-side title hits when the note chip is off or a server filter is on', async () => {
    setup()
    fireEvent.change(input(), { target: { value: 'brain' } })
    await userEvent.click(screen.getByRole('button', { name: 'Full-text results' }))
    expect(optionTitles()).not.toContain('Brain basics')
    await userEvent.click(screen.getByRole('button', { name: 'Full-text results' }))
    expect(optionTitles()).toContain('Brain basics')
    // A date preset is a server filter, so the client-side section steps aside entirely.
    fireEvent.change(screen.getByRole('combobox', { name: 'Modified' }), { target: { value: 'week' } })
    await waitFor(() => expect(optionTitles()).not.toContain('Brain basics'))
  })

  it('sends the date filter in one stable request per change', async () => {
    setup()
    fireEvent.change(input(), { target: { value: 'entropy' } })
    await waitFor(() => expect(apiService.searchAll).toHaveBeenCalledTimes(1))
    fireEvent.change(screen.getByRole('combobox', { name: 'Modified' }), { target: { value: 'day' } })
    await waitFor(() => expect(apiService.searchAll).toHaveBeenCalledTimes(2))
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(apiService.searchAll).toHaveBeenCalledTimes(2)
    const calls = vi.mocked(apiService.searchAll).mock.calls
    const modifiedAfter = calls[1]?.[0]?.modified_after ?? ''
    expect(modifiedAfter).toBeTruthy()
    expect(new Date(modifiedAfter).getTime()).toBeLessThan(Date.now())
  })

  it('offers a retry when loading the next page fails', async () => {
    vi.mocked(apiService.searchAll)
      .mockResolvedValueOnce(searchResponse([group('paper', [{ id: 'p1', title: 'Paper one' }], { next_cursor: 1 })]))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(searchResponse([group('paper', [{ id: 'p2', title: 'Paper two' }])]))
    setup()
    fireEvent.change(input(), { target: { value: 'paper' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry search' }))
    expect(await screen.findByRole('option', { name: /Paper two/ })).toBeVisible()
  })

  it('ignores a second Load more click while a page is in flight', async () => {
    let finish!: (value: ReturnType<typeof searchResponse>) => void
    vi.mocked(apiService.searchAll)
      .mockResolvedValueOnce(searchResponse([group('paper', [{ id: 'p1', title: 'Paper one' }], { next_cursor: 1 })]))
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve
          }),
      )
    setup()
    fireEvent.change(input(), { target: { value: 'one' } })
    const more = await screen.findByRole('button', { name: 'Load more' })
    fireEvent.click(more)
    fireEvent.click(more)
    expect(apiService.searchAll).toHaveBeenCalledTimes(2)
    await act(async () => finish(searchResponse([group('paper', [{ id: 'p2', title: 'Paper two' }])])))
    expect(within(screen.getByRole('listbox')).getAllByRole('option', { name: /Paper two/ })).toHaveLength(1)
  })

  it('retries a group the server failed from its first page', async () => {
    vi.mocked(apiService.searchAll)
      .mockResolvedValueOnce(searchResponse([group('conversation', [], { status: 'failed' }), group('note', [hit])]))
      .mockResolvedValueOnce(searchResponse([group('conversation', [{ id: 'v1', title: 'Entropy questions' }])]))
    setup()
    fireEvent.change(input(), { target: { value: 'entropy' } })
    expect(await screen.findByText('Some result types are unavailable right now.')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Retry search' }))
    expect(await screen.findByRole('option', { name: /Entropy questions/ })).toBeVisible()
    expect(apiService.searchAll).toHaveBeenLastCalledWith(expect.objectContaining({ types: 'conversation' }))
    expect(within(screen.getByRole('listbox')).getByRole('option', { name: /Zebra/ })).toBeVisible()
  })

  it('searches nothing while every type is off and says so', async () => {
    setup()
    fireEvent.change(input(), { target: { value: 'entropy' } })
    await waitFor(() => expect(apiService.searchAll).toHaveBeenCalledTimes(1))
    for (const label of ['Full-text results', 'Folders', 'Knowledge points', 'Conversations', 'Papers', 'Courses']) {
      fireEvent.click(screen.getByRole('button', { name: label }))
    }
    await waitFor(() => expect(screen.getByText('Turn a result type back on to search again.')).toBeVisible())
    expect(apiService.searchAll).toHaveBeenCalledTimes(1)
  })

  it('scopes the search to the open note or its folder', async () => {
    const selected = note('a', 'Brain basics')
    setup({ selectedNote: selected })
    fireEvent.change(input(), { target: { value: 'entropy' } })
    await waitFor(() => expect(apiService.searchAll).toHaveBeenCalledTimes(1))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search scope' }), { target: { value: 'file' } })
    await waitFor(() => {
      const calls = vi.mocked(apiService.searchAll).mock.calls
      expect(calls[calls.length - 1]?.[0]).toMatchObject({ note_id: 'a' })
    })
    fireEvent.change(screen.getByRole('combobox', { name: 'Search scope' }), { target: { value: 'folder' } })
    await waitFor(() => {
      const calls = vi.mocked(apiService.searchAll).mock.calls
      expect(calls[calls.length - 1]?.[0]).toMatchObject({ folder_id: '' })
    })
  })

  it('re-polls a building index with backoff until it is ready', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(apiService.searchAll)
        .mockResolvedValueOnce(searchResponse([group('note', [], { index_status: 'building' })]))
        .mockResolvedValue(searchResponse([group('note', [hit])]))
      setup()
      fireEvent.change(input(), { target: { value: 'entropy' } })
      // Fake timers: flush each step with advanceTimersByTimeAsync instead of waitFor.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300)
      })
      expect(screen.getByText('Building search index… Results will update automatically.')).toBeVisible()
      expect(apiService.searchAll).toHaveBeenCalledTimes(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      // The retry re-queries on a 0 ms timer scheduled after the clock moved; nudge it once more.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
      })
      expect(apiService.searchAll).toHaveBeenCalledTimes(2)
      expect(within(screen.getByRole('listbox')).getByRole('option', { name: /Zebra/ })).toBeVisible()
      expect(screen.queryByText('Building search index… Results will update automatically.')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a recent search open, refills the input, and searches from inside the panel', async () => {
    recordRecentSearch('first', 'entropy past')
    const props = setup()
    expect(screen.getByText('Recent searches')).toBeVisible()
    await userEvent.click(screen.getByRole('option', { name: /entropy past/ }))
    expect(props.onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Quick switcher' })).toBeVisible()
    expect(input()).toHaveValue('entropy past')
    expect(input()).toHaveFocus()
    await waitFor(() =>
      expect(apiService.searchAll).toHaveBeenCalledWith(expect.objectContaining({ q: 'entropy past' })),
    )
  })

  it('records a search when a hit is opened', async () => {
    setup()
    fireEvent.change(input(), { target: { value: 'stripes' } })
    await waitFor(() => expect(within(screen.getByRole('listbox')).getByRole('option', { name: /Zebra/ })).toBeVisible())
    await userEvent.keyboard('{Enter}')
    expect(JSON.parse(localStorage.getItem(RECENT_SEARCHES_STORAGE_KEY + ':first') ?? '[]')).toEqual(['stripes'])
  })

  it('keeps native Enter and arrows working on the filter selects', async () => {
    const props = setup()
    fireEvent.change(input(), { target: { value: 'entropy' } })
    await waitFor(() => expect(apiService.searchAll).toHaveBeenCalledTimes(1))
    const course = screen.getByRole('combobox', { name: 'Course' })
    fireEvent.keyDown(course, { key: 'Enter' })
    fireEvent.keyDown(course, { key: 'ArrowDown' })
    expect(props.onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeInTheDocument()
  })

  it('says when a result type does not support the current filters', async () => {
    vi.mocked(apiService.searchAll).mockResolvedValueOnce(
      searchResponse([group('knowledge', [], { status: 'skipped' }), group('note', [hit])]),
    )
    setup()
    fireEvent.change(input(), { target: { value: 'entropy' } })
    await waitFor(() => expect(within(screen.getByRole('listbox')).getByRole('option', { name: /Zebra/ })).toBeVisible())
    expect(screen.getByText('Knowledge points does not support the current filters.')).toBeVisible()
    // The skipped type speaks for the empty panel; the plain empty state stays silent.
    expect(screen.queryByText('No matching notes')).not.toBeInTheDocument()
  })

  it('disambiguates same-named folders with their course', () => {
    const sharedFolders = [
      { id: 'f1', name: 'Readings', course_id: 'c1', is_collapsed: false, sort_order: 0, created_at: '', updated_at: '' },
      { id: 'f2', name: 'Readings', course_id: 'c2', is_collapsed: false, sort_order: 1, created_at: '', updated_at: '' },
    ] as unknown as NoteFolder[]
    const twoCourses = [
      courses[0],
      { id: 'c2', name: 'Signal 202', sort_order: 1, prerequisite_ids: [], created_at: '', updated_at: '' },
    ] as unknown as Course[]
    setup({ folders: sharedFolders, courses: twoCourses })
    const folderSelect = screen.getByRole('combobox', { name: 'Folder' })
    expect(within(folderSelect).getByText('Readings · Entropy 101')).toBeVisible()
    expect(within(folderSelect).getByText('Readings · Signal 202')).toBeVisible()
  })

  describe('this document group', () => {
    it('comes first, caps at five hits with total count, shows note sections, and marks the match', () => {
      const { documentSource } = mountBody(
        '<h2>First section</h2><p>alpha one</p><p>alpha two</p><p>alpha three</p>' +
          '<h2>Second section</h2><p>alpha four</p><p>alpha five</p><p>alpha six</p><p>alpha seven</p>',
      )
      setup({ thisDocument: documentSource })
      fireEvent.change(input(), { target: { value: 'alpha' } })

      expect(screen.getByText('This document (7 matches)')).toBeVisible()
      const options = listedOptions()
      expect(options).toHaveLength(6)
      expect(options.slice(0, 5).map((option) => option.textContent)).toEqual([
        expect.stringContaining('alpha one'),
        expect.stringContaining('alpha two'),
        expect.stringContaining('alpha three'),
        expect.stringContaining('alpha four'),
        expect.stringContaining('alpha five'),
      ])
      expect(options[5]).toHaveTextContent('View all in this document')
      expect(within(options[0]).getByText('First section')).toBeVisible()
      expect(within(options[3]).getByText('Second section')).toBeVisible()
      expect(within(options[0]).getByText('alpha', { selector: 'mark' })).toBeVisible()
      expect(within(screen.getByRole('listbox')).getAllByText('This document (7 matches)')).toHaveLength(1)
    })

    it('reveals the exact chosen occurrence and the find-all action from the start', async () => {
      const { documentSource, reveal } = mountBody('<p>hit here</p><p>hit there</p>')
      const props = setup({ thisDocument: documentSource })
      fireEvent.change(input(), { target: { value: 'hit' } })

      await userEvent.click(listedOptions()[1])
      expect(props.onClose).toHaveBeenCalled()
      expect(reveal).toHaveBeenCalledWith('hit', 9)

      cleanup()
      const reopened = setup({ open: true, thisDocument: documentSource })
      fireEvent.change(input(), { target: { value: 'hit' } })
      await userEvent.click(listedOptions().at(-1)!)
      expect(reveal).toHaveBeenLastCalledWith('hit')
      expect(reopened.onClose).toHaveBeenCalled()
    })

    it('keeps this document usable when the server request fails and shows the retry', async () => {
      vi.mocked(apiService.searchAll).mockRejectedValue(new Error('offline'))
      const { documentSource, reveal } = mountBody('<p>needle one</p><p>needle two</p>')
      setup({ thisDocument: documentSource })
      fireEvent.change(input(), { target: { value: 'needle' } })
      expect(screen.getByText('This document (2 matches)')).toBeVisible()
      await waitFor(() => expect(apiService.searchAll).toHaveBeenCalled())
      expect(await screen.findByRole('alert')).toHaveTextContent('Search failed. Try again.')
      expect(screen.getByRole('button', { name: 'Retry search' })).toBeVisible()
      await userEvent.click(listedOptions()[1])
      expect(reveal).toHaveBeenCalledWith('needle', 11)
    })

    it('hides this document when its type chip is off and brings it back when enabled', async () => {
      const { documentSource } = mountBody('<p>alpha one</p>')
      setup({ thisDocument: documentSource })
      fireEvent.change(input(), { target: { value: 'alpha' } })
      expect(screen.getByText('This document (1 matches)')).toBeVisible()
      await userEvent.click(screen.getByRole('button', { name: 'Full-text results' }))
      expect(screen.queryByText('This document (1 matches)')).not.toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Full-text results' }))
      expect(screen.getByText('This document (1 matches)')).toBeVisible()
    })

    it('excludes paper UI labels and hidden translations from the paper body group', () => {
      const { documentSource } = mountBody(
        '<p>protons flow</p><span data-mineru-note="">protons note</span>' +
          '<div data-translations="hidden"><span data-mineru-translation-id="x">protons hidden</span></div>',
        'paper',
      )
      setup({ thisDocument: documentSource })
      fireEvent.change(input(), { target: { value: 'protons' } })
      expect(screen.getByText('This document (1 matches)')).toBeVisible()
      expect(listedOptions().slice(0, -1)).toHaveLength(1)
      expect(within(screen.getByRole('listbox')).queryByText(/protons note/)).not.toBeInTheDocument()
      expect(within(screen.getByRole('listbox')).queryByText(/protons hidden/)).not.toBeInTheDocument()
    })

    it('waits for IME composition to finish before searching this document', () => {
      const { documentSource } = mountBody('<p>pin yin</p>')
      setup({ thisDocument: documentSource })
      fireEvent.compositionStart(input())
      fireEvent.change(input(), { target: { value: 'pinyin' } })
      expect(screen.queryByText(/This document/)).not.toBeInTheDocument()
      expect(apiService.searchAll).not.toHaveBeenCalled()
      fireEvent.change(input(), { target: { value: 'pin' } })
      expect(screen.queryByText(/This document/)).not.toBeInTheDocument()
      fireEvent.compositionEnd(input())
      expect(screen.getByText('This document (1 matches)')).toBeVisible()
    })

    it('selects all text when opened with a query from the find bar', async () => {
      setup({ initialQuery: 'alpha' })
      const field = input()
      expect(field).toHaveValue('alpha')
      expect(field).toHaveFocus()
      expect(field.selectionStart).toBe(0)
      expect(field.selectionEnd).toBe(5)
      await waitFor(() => expect(apiService.searchAll).toHaveBeenCalledWith(expect.objectContaining({ q: 'alpha' })))
    })
  })

  it('opens from Cmd/Ctrl+K and closes when another dialog owns the shortcut', () => {
    const onOpen = vi.fn()
    const onClose = vi.fn()
    const view = render(
      <GlobalSearch
        open={false}
        notes={notes}
        courses={courses}
        folders={folders}
        selectedNote={null}
        onOpen={onOpen}
        onClose={onClose}
        onOpenResult={vi.fn()}
      />,
    )
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })
    expect(onOpen).toHaveBeenCalled()
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true })
    expect(onOpen).toHaveBeenCalledTimes(2)

    view.rerender(
      <>
        <dialog open>Diagram</dialog>
        <GlobalSearch
          open={false}
          notes={notes}
          courses={courses}
          folders={folders}
          selectedNote={null}
          onOpen={onOpen}
          onClose={onClose}
          onOpenResult={vi.fn()}
        />
      </>,
    )
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })
    expect(onOpen).toHaveBeenCalledTimes(2)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

})

it('ignores IME Enter during composition and on key code 229', () => {
  const { documentSource, reveal } = mountBody('汉')
  setup({ thisDocument: documentSource, initialQuery: '汉' })
  fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 })
  fireEvent.compositionStart(input())
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(reveal).not.toHaveBeenCalled()
  fireEvent.compositionEnd(input())
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(reveal).toHaveBeenCalledOnce()
})

it.each([
  ['Course', 'c1'],
  ['Folder', 'f1'],
  ['Modified', 'week'],
])('filters This document by %s', (name, value) => {
  const { documentSource } = mountBody('probe')
  setup({ selectedNote: { ...notes[0], modifiedAt: new Date(0) }, thisDocument: documentSource, initialQuery: 'probe' })
  const filter = screen.getByRole('combobox', { name })
  fireEvent.change(filter, { target: { value } })
  expect(screen.queryByText(/This document/)).toBeNull()
  fireEvent.change(filter, { target: { value: name === 'Modified' ? 'all' : '__none__' } })
  expect(screen.getByText(/This document/)).toBeVisible()
})

it('migrates recent queries once and keeps them with the signed-in account', () => {
  localStorage.setItem(RECENT_SEARCHES_STORAGE_KEY, JSON.stringify(['legacy']))
  const { documentSource } = mountBody('probe', 'paper')
  setup({ thisDocument: documentSource })
  expect(optionTitles()).toContain('legacy')
  fireEvent.change(input(), { target: { value: 'probe' } })
  fireEvent.click(listedOptions()[0])
  cleanup()
  setAccountSession('second')
  setup()
  expect(optionTitles()).not.toContain('probe')
  expect(optionTitles()).not.toContain('legacy')
  act(() => setAccountSession('first'))
  expect(optionTitles().slice(0, 2)).toEqual(['probe', 'legacy'])
  expect(localStorage.getItem(RECENT_SEARCHES_STORAGE_KEY)).toBeNull()
})

it('applies course and date filters to paper metadata and skips papers for a folder scope', () => {
  const { documentSource } = mountBody('probe', 'paper')
  const paper = { courseId: 'c1', mtime: Date.now() / 1000 }
  setup({ thisDocument: { ...documentSource, paper }, initialQuery: 'probe' })
  const course = screen.getByRole('combobox', { name: 'Course' })
  fireEvent.change(course, { target: { value: '__none__' } })
  expect(screen.queryByText(/This document/)).toBeNull()
  fireEvent.change(course, { target: { value: 'c1' } })
  fireEvent.change(screen.getByRole('combobox', { name: 'Modified' }), { target: { value: 'day' } })
  expect(screen.getByText(/This document/)).toBeVisible()
  fireEvent.change(screen.getByRole('combobox', { name: 'Folder' }), { target: { value: 'f1' } })
  expect(screen.queryByText(/This document/)).toBeNull()
})

it('keeps a paper with an unknown course out of uncategorized results', () => {
  const { documentSource } = mountBody('probe', 'paper')
  setup({ thisDocument: documentSource, initialQuery: 'probe' })
  fireEvent.change(screen.getByRole('combobox', { name: 'Course' }), { target: { value: '__none__' } })
  expect(screen.queryByText(/This document/)).toBeNull()
})
