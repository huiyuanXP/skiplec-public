import { createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginDocumentSummary } from '@/services/api/pluginsApi'
import { PluginDocumentsDialog } from './PluginDocumentsDialog'

const { api, captureError, downloadTextFile, notifications } = vi.hoisted(() => ({
  api: {
    listPluginDocuments: vi.fn(),
    getPluginDocument: vi.fn(),
    exportPluginDocument: vi.fn(),
    deletePluginDocument: vi.fn(),
    listHtmlNotes: vi.fn(),
    restoreTrashItem: vi.fn(),
  },
  captureError: vi.fn(),
  downloadTextFile: vi.fn(),
  notifications: { notifySuccess: vi.fn(), notifyError: vi.fn() },
}))

vi.mock('@/services/api', () => ({ apiService: api }))
vi.mock('@/lib/errors', () => ({ captureError }))
vi.mock('@/lib/imageActions', () => ({ downloadTextFile }))
vi.mock('@/components/NotificationSystem', () => ({ useTaskNotifications: () => notifications }))
vi.mock('@/components/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div data-testid="document-markdown">{content}</div>,
}))
vi.mock('@/components/TrashDialog', () => ({
  TrashDialog: ({
    onClose,
    onRestored,
  }: {
    onClose: () => void
    onRestored: (kind: string) => void | Promise<void>
  }) => (
    <div role="dialog" aria-label="Trash">
      <button type="button" onClick={onClose}>
        Close trash
      </button>
      <button type="button" onClick={() => void onRestored('plugin_document')}>
        Restore item
      </button>
    </div>
  ),
}))

const i18n = createLocaleI18n('en', initReactI18next)
beforeEach(async () => {
  await i18n.changeLanguage('en')
})

function doc(id: string, title: string, links: string[] = []): PluginDocumentSummary {
  return {
    id,
    plugin_id: 'cheatsheet',
    collection: 'cards',
    key: id,
    title,
    links,
    version: 1,
    size: 10,
    created_at: '2026-12-20T10:00:00Z',
    updated_at: '2026-12-20T10:00:00Z',
  }
}

function release<T>(pending: Map<string, (value: T) => void>, key: string): (value: T) => void {
  const resolve = pending.get(key)
  if (!resolve) throw new Error(`No pending request for ${key}`)
  return resolve
}

function renderDialog() {
  const onClose = vi.fn()
  const onChanged = vi.fn()
  render(<PluginDocumentsDialog pluginId="cheatsheet" title="单词卡片" onClose={onClose} onChanged={onChanged} />)
  return { onClose, onChanged }
}

function rowButton(title: string): HTMLButtonElement {
  return screen.getByText(title).closest('button') as HTMLButtonElement
}

describe('PluginDocumentsDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.listHtmlNotes.mockResolvedValue([])
    api.deletePluginDocument.mockResolvedValue({ success: true })
    api.restoreTrashItem.mockResolvedValue({ success: true })
  })

  it('ignores a search response that arrives after a newer one', async () => {
    const alpha = doc('a', 'Alpha')
    const pending = new Map<string, (value: { documents: PluginDocumentSummary[]; total: number }) => void>()
    api.listPluginDocuments.mockImplementation((input: { query?: string }) => {
      const query = input.query
      if (!query) return Promise.resolve({ documents: [alpha], total: 1 })
      return new Promise((resolve) => {
        pending.set(query, resolve)
      })
    })
    renderDialog()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()

    const input = screen.getByRole('textbox', { name: 'Search by title' })
    await userEvent.type(input, 'old')
    await waitFor(() => expect(pending.has('old')).toBe(true))
    await userEvent.clear(input)
    await userEvent.type(input, 'new')
    await waitFor(() => expect(pending.has('new')).toBe(true))

    await act(async () => {
      release(pending, 'new')({ documents: [doc('new', 'New result')], total: 1 })
    })
    expect(await screen.findByText('New result')).toBeInTheDocument()
    await act(async () => {
      release(pending, 'old')({ documents: [doc('old', 'Old result')], total: 1 })
    })
    expect(screen.queryByText('Old result')).not.toBeInTheDocument()
    expect(screen.getByText('New result')).toBeInTheDocument()
  })

  it('leaves the server query alone while the input method composes text', async () => {
    api.listPluginDocuments.mockResolvedValue({ documents: [doc('a', 'Alpha')], total: 1 })
    renderDialog()
    await screen.findByText('Alpha')
    const input = screen.getByRole('textbox', { name: 'Search by title' })

    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: '卡片' } })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300))
    })
    expect(api.listPluginDocuments).toHaveBeenCalledTimes(1)

    fireEvent.compositionEnd(input)
    await waitFor(() =>
      expect(api.listPluginDocuments).toHaveBeenLastCalledWith(expect.objectContaining({ query: '卡片' })),
    )
  })

  it('names the note a document comes from and ignores missing note metadata', async () => {
    api.listPluginDocuments.mockResolvedValue({ documents: [doc('a', 'Alpha', ['note:n1'])], total: 1 })
    api.listHtmlNotes.mockResolvedValue([{ task_id: 'n1', file_name: 'n1.md', mtime: 100, size: 10, display_name: 'Lecture 1' }])
    renderDialog()
    expect(await screen.findByText(/From Lecture 1 · Updated/)).toBeInTheDocument()
  })

  it('keeps the list when the note names cannot be loaded', async () => {
    api.listPluginDocuments.mockResolvedValue({ documents: [doc('a', 'Alpha', ['note:n1'])], total: 1 })
    api.listHtmlNotes.mockRejectedValue(new Error('notes unavailable'))
    renderDialog()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    await waitFor(() => expect(captureError).toHaveBeenCalledWith(expect.any(Error), 'plugin-document-notes'))
    expect(screen.getByText(/^Updated /)).toBeInTheDocument()
    expect(screen.queryByText(/From /)).not.toBeInTheDocument()
  })

  it('keeps the search text and rows after reading, then focuses the row it came from', async () => {
    const alpha = doc('a', 'Alpha')
    const beta = doc('b', 'Beta')
    api.listPluginDocuments.mockImplementation((input: { query?: string }) =>
      Promise.resolve(
        input.query === 'alp' ? { documents: [alpha], total: 1 } : { documents: [alpha, beta], total: 2 },
      ),
    )
    api.getPluginDocument.mockResolvedValue({ ...alpha, markdown: 'Readable body', data: null })
    renderDialog()
    expect(await screen.findByText('Beta')).toBeInTheDocument()
    await userEvent.type(screen.getByRole('textbox', { name: 'Search by title' }), 'alp')
    await waitFor(() => expect(screen.queryByText('Beta')).not.toBeInTheDocument())

    await userEvent.click(rowButton('Alpha'))
    expect(await screen.findByText('Readable body')).toBeInTheDocument()
    const listCalls = api.listPluginDocuments.mock.calls.length

    await userEvent.click(screen.getByRole('button', { name: 'Back to content list' }))
    expect(screen.getByRole('textbox', { name: 'Search by title' })).toHaveValue('alp')
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    expect(api.listPluginDocuments).toHaveBeenCalledTimes(listCalls)
    await waitFor(() => expect(rowButton('Alpha')).toHaveFocus())
  })

  it('shows the same actions from the overflow button, the context menu and Shift+F10', async () => {
    api.listPluginDocuments.mockResolvedValue({ documents: [doc('a', 'Alpha')], total: 1 })
    renderDialog()
    await screen.findByText('Alpha')
    const row = screen.getByText('Alpha').closest('li') as HTMLElement

    await userEvent.click(screen.getByRole('button', { name: 'More actions for Alpha' }))
    const fromButton = (await screen.findAllByRole('menuitem')).map((item) => item.getAttribute('aria-label'))
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())

    fireEvent.contextMenu(row)
    const fromContext = (await screen.findAllByRole('menuitem')).map((item) => item.getAttribute('aria-label'))
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())

    const button = rowButton('Alpha')
    button.focus()
    fireEvent.keyDown(button, { key: 'F10', shiftKey: true })
    const fromKeyboard = (await screen.findAllByRole('menuitem')).map((item) => item.getAttribute('aria-label'))

    expect(fromButton).toEqual(['Open', 'Export Markdown', 'Export JSON', 'Select multiple', 'Delete'])
    expect(fromContext).toEqual(fromButton)
    expect(fromKeyboard).toEqual(fromButton)
  })

  it('reports a partial multi-select delete and keeps the failed row', async () => {
    api.listPluginDocuments.mockResolvedValue({ documents: [doc('a', 'Alpha'), doc('b', 'Beta')], total: 2 })
    api.deletePluginDocument.mockImplementation((id: string) =>
      id === 'a' ? Promise.resolve({ success: true }) : Promise.reject(new Error('still in use')),
    )
    const { onChanged } = renderDialog()
    await screen.findByText('Beta')

    await userEvent.click(screen.getByRole('button', { name: 'More actions for Alpha' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Select multiple' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select: Beta' }))
    expect(screen.getByText('2 documents selected')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Deleted 1; 1 not deleted')
    expect(alert).toHaveTextContent('still in use')
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
    expect(screen.getByText('Beta')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(notifications.notifySuccess.mock.calls[0][1]).toBe('1 document moved to Trash')
  })

  it('reloads and calls onChanged again after undoing a delete', async () => {
    api.listPluginDocuments.mockResolvedValue({ documents: [doc('a', 'Alpha')], total: 1 })
    const { onChanged } = renderDialog()
    await screen.findByText('Alpha')
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Alpha' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByText('Alpha')).not.toBeInTheDocument())
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(api.listPluginDocuments).toHaveBeenCalledTimes(1)

    const undo = notifications.notifySuccess.mock.calls[0][3]
    expect(undo.label).toBe('Undo')
    await act(async () => {
      await undo.onClick()
    })

    expect(api.restoreTrashItem).toHaveBeenCalledWith('plugin_document', 'a')
    expect(api.listPluginDocuments).toHaveBeenCalledTimes(2)
    expect(onChanged).toHaveBeenCalledTimes(2)
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
  })

  it('shows the load failure in place and retries the first page', async () => {
    api.listPluginDocuments
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({ documents: [doc('a', 'Alpha')], total: 1 })
    renderDialog()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Failed to load content')
    expect(alert).toHaveTextContent('network down')
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    expect(api.listPluginDocuments).toHaveBeenCalledTimes(2)
  })

  it('reloads and calls onChanged after restoring from the Trash dialog', async () => {
    api.listPluginDocuments.mockResolvedValue({ documents: [], total: 0 })
    const { onChanged } = renderDialog()
    await waitFor(() => expect(api.listPluginDocuments).toHaveBeenCalledTimes(1))

    await userEvent.click(screen.getByRole('button', { name: 'Trash' }))
    expect(screen.getByRole('dialog', { name: 'Trash' })).toBeInTheDocument()
    api.listPluginDocuments.mockResolvedValue({ documents: [doc('a', 'Alpha')], total: 1 })
    await userEvent.click(screen.getByRole('button', { name: 'Restore item' }))

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    expect(api.listPluginDocuments).toHaveBeenCalledTimes(2)
  })

  it('clears the search from the empty result state and keeps focus in the search field', async () => {
    api.listPluginDocuments.mockImplementation((input: { query?: string }) =>
      Promise.resolve(
        input.query ? { documents: [], total: 0 } : { documents: [doc('a', 'Alpha')], total: 1 },
      ),
    )
    renderDialog()
    await screen.findByText('Alpha')
    await userEvent.type(screen.getByRole('textbox', { name: 'Search by title' }), 'zzz')
    expect(await screen.findByText('No content matches your search')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    const search = screen.getByRole('textbox', { name: 'Search by title' })
    expect(search).toHaveValue('')
    expect(search).toHaveFocus()
  })

  it('loads the next page when Load more is pressed', async () => {
    const firstPage = [doc('a', 'Alpha')]
    api.listPluginDocuments
      .mockResolvedValueOnce({ documents: firstPage, total: 2 })
      .mockResolvedValueOnce({ documents: [doc('b', 'Beta')], total: 2 })
    renderDialog()
    await screen.findByText('Alpha')

    await userEvent.click(screen.getByRole('button', { name: 'Load more' }))

    expect(await screen.findByText('Beta')).toBeInTheDocument()
    expect(api.listPluginDocuments.mock.calls[1][0]).toMatchObject({ plugin_id: 'cheatsheet', limit: 50, offset: 1 })
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
  })

  it('reloads the first page after deleting every loaded row instead of showing an empty list', async () => {
    const loaded = Array.from({ length: 50 }, (_, index) => doc(`d${index}`, `Doc ${index + 1}`))
    let resolveReload!: (value: { documents: PluginDocumentSummary[]; total: number }) => void
    api.listPluginDocuments
      .mockResolvedValueOnce({ documents: loaded, total: 60 })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveReload = resolve
          }),
      )
    const { onChanged } = renderDialog()
    await screen.findByText('Doc 50')

    await userEvent.click(screen.getByRole('button', { name: 'More actions for Doc 1' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Select multiple' }))
    // The row the menu opened from is already selected; tick the other loaded rows.
    for (const checkbox of screen.getAllByRole('checkbox')) {
      if (!(checkbox as HTMLInputElement).checked) fireEvent.click(checkbox)
    }
    expect(screen.getByText('50 documents selected')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(api.listPluginDocuments).toHaveBeenCalledTimes(2))
    expect(api.listPluginDocuments.mock.calls[1][0]).toMatchObject({ plugin_id: 'cheatsheet', limit: 50, offset: 0 })
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('No content here')).not.toBeInTheDocument()

    await act(async () => {
      resolveReload({ documents: [doc('r1', 'Remaining one')], total: 10 })
    })
    expect(await screen.findByText('Remaining one')).toBeInTheDocument()
    expect(screen.queryByText('Doc 1')).not.toBeInTheDocument()
  })
})
