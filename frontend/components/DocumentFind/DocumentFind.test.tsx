import { useRef } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { GlobalSearch, useGlobalSearch } from '../GlobalSearch'
import { MenuButton } from '../ui/Menu'
import { DocumentFind } from './DocumentFind'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string>) =>
      key.replace(/{{(\w+)}}/g, (_, name) => vars?.[name] ?? ''),
  }),
}))
vi.mock('../../services/api', () => ({ apiService: { searchAll: vi.fn(async () => ({ groups: [] })), listPaperFolders: vi.fn(async () => []) } }))

function Reader({ ready = true }: { ready?: boolean }) {
  const body = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const search = useGlobalSearch()
  return (
    <>
      <MenuButton label="Filter" header={<input autoFocus aria-label="Title" />} entries={[]}>
        Filter
      </MenuButton>
      <DocumentFind kind="paper" content={content} body={body} onSearchAll={search.openSearch} />
      <div ref={content} tabIndex={-1} data-testid="reader">
        {ready ? <div ref={body}>found token</div> : 'Offline'}
      </div>
      <GlobalSearch
        open={search.open}
        initialQuery={search.initialQuery}
        onOpen={search.openSearch}
        onClose={search.closeSearch}
        onOpenResult={vi.fn()}
        notes={[]}
        courses={[]}
        folders={[]}
        selectedNote={null}
      />
    </>
  )
}

describe('reader search', () => {
  it.each(['ctrlKey', 'metaKey'])('hands off focus from the menu for %s shortcuts', (modifier) => {
    render(<Reader />)
    for (const key of ['k', 'f']) {
      fireEvent.click(screen.getByRole('button', { name: 'Filter' }))
      const field = screen.getByRole('textbox', { name: 'Title' })
      expect(field).toHaveFocus()
      fireEvent.keyDown(field, { key, [modifier]: true })
      const input = screen.getByRole(key === 'k' ? 'combobox' : 'searchbox', {
        name: key === 'k' ? 'Quick switcher' : 'Find in paper',
      })
      expect(input).toHaveFocus()
      expect(field).not.toBeInTheDocument()
      fireEvent.keyDown(input, { key: 'Escape' })
    }
  })

  it('leaves menu shortcuts to the IME on key code 229', () => {
    render(<Reader />)
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }))
    const field = screen.getByRole('textbox', { name: 'Title' })
    for (const key of ['f', 'k']) {
      fireEvent.keyDown(field, { key, ctrlKey: true, keyCode: 229 })
      expect(field).toHaveFocus()
    }
  })

  it('allows shortcuts again when the dialog closes before compositionend', () => {
    render(<Reader />)
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true })
    fireEvent.compositionStart(screen.getByRole('combobox', { name: 'Quick switcher' }))
    fireEvent.mouseDown(screen.getByRole('dialog').parentElement!)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true })
    expect(screen.getByRole('combobox', { name: 'Quick switcher' })).toHaveFocus()
  })

  it('rescans a paper whose body mounts after a retry', async () => {
    const view = render(<Reader ready={false} />)
    fireEvent.keyDown(screen.getByTestId('reader'), { key: 'f', ctrlKey: true })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'token' } })
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })
    expect(screen.getByText('No matches')).toBeVisible()
    view.rerender(<Reader />)
    expect(await screen.findByText('1 of 1')).toBeInTheDocument()
  })

  it('returns focus to the reader after Search all and Escape', () => {
    render(<Reader />)
    const reader = screen.getByTestId('reader')
    reader.focus()
    fireEvent.keyDown(reader, { key: 'f', ctrlKey: true })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'token' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search all notes and papers' }))
    const input = screen.getByRole('combobox', { name: 'Quick switcher' })
    expect(input).toHaveValue('token')
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(reader).toHaveFocus()
  })
})
