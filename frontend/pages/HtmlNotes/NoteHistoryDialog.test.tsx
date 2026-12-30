import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../services/api'
import { NoteHistoryDialog } from './NoteHistoryDialog'
import type { HtmlNoteView } from './types'

const service = vi.hoisted(() => ({
  fetchNoteHistory: vi.fn(),
  fetchNoteVersion: vi.fn(),
  restoreNoteVersion: vi.fn(),
}))

vi.mock('../../services/noteContentService', () => service)
vi.mock('../../lib/errors', () => ({ captureError: vi.fn() }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => params[name] ?? '') : key,
  }),
}))

const note = {
  id: 'task-1-note.md',
  taskId: 'task-1',
  title: 'Lecture',
  fileName: 'note.md',
  noteType: 'markdown',
} as HtmlNoteView

const older = {
  id: '20261101T083000.000000Z~edit~note.md',
  created_at: '2026-11-01T08:30:00Z',
  source: 'edit',
  size: 2048,
  note_file: 'note.md',
}

const olderDetail = {
  ...older,
  content: '# Old dog\n\nThe dog sat down.',
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function renderDialog(overrides: Partial<React.ComponentProps<typeof NoteHistoryDialog>> = {}) {
  const props = {
    selectedNote: note,
    isOpen: true,
    currentContent: '# Current cat\n\nThe cat sat down.',
    currentVersion: 3,
    onClose: vi.fn(),
    onRestored: vi.fn(),
    ...overrides,
  }
  return { ...render(<NoteHistoryDialog {...props} />), props }
}

describe('NoteHistoryDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    service.fetchNoteHistory.mockResolvedValue({ versions: [older], has_more: false, next_offset: null })
  })

  it('renders nothing and makes no request for an HTML note', () => {
    const { container } = renderDialog({ selectedNote: { ...note, fileName: 'note.html', noteType: 'html' } })

    expect(container).toBeEmptyDOMElement()
    expect(service.fetchNoteHistory).not.toHaveBeenCalled()
  })

  it('lists versions with time, source and size, shows the diff and restores with confirmation', async () => {
    const user = userEvent.setup()
    service.fetchNoteVersion.mockResolvedValue(olderDetail)
    service.restoreNoteVersion.mockResolvedValue({
      success: true,
      version: 4,
      content: olderDetail.content,
      saved_at: '2026-11-02T00:00:00Z',
    })
    const { props } = renderDialog()

    expect(screen.getByRole('dialog', { name: 'Version history' })).toBeVisible()
    expect(await screen.findByRole('button', { name: /View.*Edit.*2.0 KB/ })).toBeVisible()
    await user.click(screen.getByRole('button', { name: /Edit/ }))

    expect(service.fetchNoteVersion).toHaveBeenCalledWith('task-1', older.id)
    const diff = await screen.findByRole('dialog', { name: 'Restore this version?' })
    expect(diff).toHaveTextContent('Restoring replaces your current note')
    const removed = Array.from(document.body.querySelectorAll('del')).map((node) => node.textContent).join('')
    const added = Array.from(document.body.querySelectorAll('ins')).map((node) => node.textContent).join('')
    expect(removed).toContain('Current')
    expect(removed).toContain('cat')
    expect(added).toContain('Old')
    expect(added).toContain('dog')
    expect(service.restoreNoteVersion).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Restore version' }))

    expect(service.restoreNoteVersion).toHaveBeenCalledWith('task-1', older.id, 3)
    await waitFor(() =>
      expect(props.onRestored).toHaveBeenCalledWith('task-1', {
        success: true,
        version: 4,
        content: olderDetail.content,
        saved_at: '2026-11-02T00:00:00Z',
      }),
    )
  })

  it('closes the diff back to the list without restoring', async () => {
    const user = userEvent.setup()
    service.fetchNoteVersion.mockResolvedValue(olderDetail)
    const { props } = renderDialog()
    await user.click(await screen.findByRole('button', { name: /Edit/ }))
    await screen.findByRole('dialog', { name: 'Restore this version?' })
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog', { name: 'Restore this version?' })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Version history' })).toBeVisible()
    expect(screen.getByRole('dialog', { name: 'Version history' })).toHaveFocus()
    expect(service.restoreNoteVersion).not.toHaveBeenCalled()
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it('rejects a restore conflict and keeps the diff open with the server reason', async () => {
    const user = userEvent.setup()
    service.fetchNoteVersion.mockResolvedValue(olderDetail)
    service.restoreNoteVersion.mockRejectedValue(new ApiError('Version conflict', 409, 'Conflict'))
    const { props } = renderDialog()
    await user.click(await screen.findByRole('button', { name: /Edit/ }))
    await user.click(await screen.findByRole('button', { name: 'Restore version' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('This note changed while you were reviewing versions.')
    expect(screen.getByRole('dialog', { name: 'Restore this version?' })).toBeVisible()
    expect(props.onRestored).not.toHaveBeenCalled()
  })

  it('explains that a different-format version cannot be restored', async () => {
    const user = userEvent.setup()
    service.fetchNoteVersion.mockResolvedValue(olderDetail)
    service.restoreNoteVersion.mockRejectedValue(new ApiError('Version file format does not match', 400, 'Bad Request'))
    const { props } = renderDialog()
    await user.click(await screen.findByRole('button', { name: /Edit/ }))
    await user.click(await screen.findByRole('button', { name: 'Restore version' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This version has a different note format and cannot be restored.',
    )
    expect(props.onRestored).not.toHaveBeenCalled()
  })

  it('shows an empty state when there are no saved versions', async () => {
    service.fetchNoteHistory.mockResolvedValue({ versions: [], has_more: false, next_offset: null })
    renderDialog()
    expect(await screen.findByText('No saved versions yet. Versions are saved as you edit.')).toBeInTheDocument()
  })

  it('shows a load error and retries the list', async () => {
    const user = userEvent.setup()
    service.fetchNoteHistory
      .mockRejectedValueOnce(new Error('storage down'))
      .mockResolvedValueOnce({ versions: [older], has_more: false, next_offset: null })
    renderDialog()

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load version history.')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: /Edit/ })).toBeVisible()
  })

  it('labels a version submitted by an agent', async () => {
    service.fetchNoteHistory.mockResolvedValue({
      versions: [{ ...older, source: 'agent' }], has_more: false, next_offset: null,
    })
    renderDialog()
    expect(await screen.findByRole('button', { name: /Submitted by an agent/ })).toBeVisible()
  })

  it('ignores a slow response from the note that was open before a switch', async () => {
    const user = userEvent.setup()
    const slow = deferred<{ versions: (typeof older)[]; has_more: boolean; next_offset: number | null }>()
    const other = {
      ...older,
      id: '20261101T090000.000000Z~enrichment~note.md',
      source: 'enrichment',
      created_at: '2026-11-01T09:00:00Z',
    }
    service.fetchNoteHistory.mockImplementation((taskId: string) =>
      taskId === 'task-1'
        ? slow.promise
        : Promise.resolve({ versions: [other], has_more: false, next_offset: null }),
    )
    const { rerender, props } = renderDialog()

    rerender(<NoteHistoryDialog {...props} selectedNote={{ ...note, id: 'task-2-note.md', taskId: 'task-2' }} />)
    expect(await screen.findByRole('button', { name: /Enrichment/ })).toBeVisible()

    await act(async () => {
      slow.resolve({ versions: [older], has_more: false, next_offset: null })
    })
    expect(screen.queryByRole('button', { name: /Edit/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Enrichment/ })).toBeVisible()
    expect(service.fetchNoteHistory).toHaveBeenCalledWith('task-2', 0)
    await user.click(screen.getByRole('button', { name: /Enrichment/ }))
  })

  it('still reports the restored task after the dialog closes while the restore is in flight', async () => {
    const user = userEvent.setup()
    const slowDetail = deferred<typeof olderDetail>()
    service.fetchNoteVersion.mockReturnValueOnce(slowDetail.promise)
    const { rerender, props } = renderDialog()
    await user.click(await screen.findByRole('button', { name: /Edit/ }))

    rerender(<NoteHistoryDialog {...props} selectedNote={{ ...note, id: 'task-2-note.md', taskId: 'task-2' }} />)
    await act(async () => {
      slowDetail.resolve(olderDetail)
    })
    expect(screen.queryByRole('dialog', { name: 'Restore this version?' })).not.toBeInTheDocument()

    const slowRestore = deferred<{ success: boolean; version: number; content: string; saved_at: string }>()
    service.fetchNoteHistory.mockResolvedValue({ versions: [older], has_more: false, next_offset: null })
    service.fetchNoteVersion.mockResolvedValue(olderDetail)
    service.restoreNoteVersion.mockReturnValueOnce(slowRestore.promise)
    await user.click(await screen.findByRole('button', { name: /Edit/ }))
    await user.click(await screen.findByRole('button', { name: 'Restore version' }))
    rerender(<NoteHistoryDialog {...props} isOpen={false} />)
    await act(async () => {
      slowRestore.resolve({ success: true, version: 4, content: olderDetail.content, saved_at: '2026-11-02T00:00:00Z' })
    })
    expect(props.onRestored).toHaveBeenCalledWith('task-2', {
      success: true,
      version: 4,
      content: olderDetail.content,
      saved_at: '2026-11-02T00:00:00Z',
    })
  })

  it('reports a restore response that arrives after the dialog unmounts', async () => {
    const user = userEvent.setup()
    const slowRestore = deferred<{ success: boolean; version: number; content: string; saved_at: string }>()
    service.fetchNoteVersion.mockResolvedValue(olderDetail)
    service.restoreNoteVersion.mockReturnValueOnce(slowRestore.promise)
    const { unmount, props } = renderDialog()
    await user.click(await screen.findByRole('button', { name: /Edit/ }))
    await user.click(screen.getByRole('button', { name: 'Restore version' }))
    unmount()
    await act(async () => {
      slowRestore.resolve({ success: true, version: 4, content: olderDetail.content, saved_at: '2026-11-02T00:00:00Z' })
    })
    expect(props.onRestored).toHaveBeenCalledWith('task-1', {
      success: true,
      version: 4,
      content: olderDetail.content,
      saved_at: '2026-11-02T00:00:00Z',
    })
  })

  it('explains that the note is busy after a restore timeout and keeps the diff open', async () => {
    const user = userEvent.setup()
    service.fetchNoteVersion.mockResolvedValue(olderDetail)
    service.restoreNoteVersion.mockRejectedValue(new ApiError('Another save is in progress; retry shortly', 503, 'Unavailable'))
    const { props } = renderDialog()
    await user.click(await screen.findByRole('button', { name: /Edit/ }))
    await user.click(await screen.findByRole('button', { name: 'Restore version' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('The note is busy. Try restoring again shortly.')
    expect(props.onRestored).not.toHaveBeenCalled()
  })

  it('keeps Tab inside the panel from its focused container', async () => {
    renderDialog()
    const panel = screen.getByRole('dialog', { name: 'Version history' })
    expect(panel).toHaveFocus()
    await screen.findByRole('button', { name: /Edit/ })
    fireEvent.keyDown(panel, { key: 'Tab', shiftKey: true })
    expect(screen.getByRole('button', { name: /Edit/ })).toHaveFocus()
  })

  it('loads the next page of versions when the user asks for more', async () => {
    const user = userEvent.setup()
    const newer = {
      ...older,
      id: '20261101T100000.000000Z~import~note.md',
      created_at: '2026-11-01T10:00:00Z',
      source: 'import',
      size: 512,
    }
    service.fetchNoteHistory
      .mockResolvedValueOnce({ versions: [older], has_more: true, next_offset: 1 })
      .mockResolvedValueOnce({ versions: [newer], has_more: false, next_offset: null })
    renderDialog()

    await user.click(await screen.findByRole('button', { name: 'Load more versions' }))

    expect(service.fetchNoteHistory).toHaveBeenNthCalledWith(1, 'task-1', 0)
    expect(service.fetchNoteHistory).toHaveBeenNthCalledWith(2, 'task-1', 1)
    expect(await screen.findByRole('button', { name: /Import/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Load more versions' })).not.toBeInTheDocument()
  })

  it('closes on Escape while the list loads and on a backdrop click afterwards', async () => {
    const { props } = renderDialog()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(props.onClose).toHaveBeenCalledTimes(1)
    await screen.findByRole('button', { name: /Edit/ })
    fireEvent.click(screen.getByRole('presentation'))
    expect(props.onClose).toHaveBeenCalledTimes(2)
  })
})
