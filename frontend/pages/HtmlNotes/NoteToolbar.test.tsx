import { act, render as rtlRender, screen, within } from '@testing-library/react'
import { cloneElement, type ReactElement } from 'react'
import { renderSlotTree } from '../../test/slotHarness'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'
import { NoteToolbar } from './NoteToolbar'
import { MENU_ITEM_CLASS } from '../../components/ui/Menu'
import type { HtmlNoteView } from './types'

const render = (ui: ReactElement) =>
  renderSlotTree((slotProps) => cloneElement(ui as ReactElement<Record<string, unknown>>, { ...slotProps }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
const note = { title: 'Lecture', noteType: 'markdown' } as HtmlNoteView
function toolbar(onDownloadNote = vi.fn(async () => true), compact = false) {
  return {
    onDownloadNote,
    ...render(
      <NoteToolbar
        compact={compact}
        selectedNote={note}
        selectedGeneratingNote={undefined}
        isDownloading={false}
        onDownloadNote={onDownloadNote}
        onRegenerateNote={vi.fn()}
        onShareNote={vi.fn()}
      />,
    ),
  }
}
describe('download format dialog', () => {
  it('keeps the title readable on mobile by offering downloads in More actions', async () => {
    const user = userEvent.setup()
    toolbar(undefined, true)
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(screen.getByRole('menuitem', { name: 'Download' }))
    expect(screen.getByRole('dialog', { name: 'Download note' })).toBeVisible()
  })

  it('selects multiple notes below formats and exports a copyright bundle', async () => {
    const user = userEvent.setup()
    const notes = [
      { ...note, id: 'one', title: 'Lecture one' },
      { ...note, id: 'two', title: 'Lecture two' },
    ]
    const onDownloadBatch = vi.fn(async () => true)
    const onDownloadNote = vi.fn(async () => true)
    render(
      <NoteToolbar
        selectedNote={notes[0]}
        selectedGeneratingNote={undefined}
        isDownloading={false}
        notes={notes}
        onDownloadBatch={onDownloadBatch}
        onDownloadNote={onDownloadNote}
        onRegenerateNote={vi.fn()}
        onShareNote={vi.fn()}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Download' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('checkbox', { name: 'Batch export' }))
    expect(within(dialog).getByRole('checkbox', { name: 'Lecture one' })).toBeChecked()
    await user.click(within(dialog).getByRole('checkbox', { name: 'Lecture two' }))
    await user.click(within(dialog).getByRole('checkbox', { name: 'Copyright mode' }))
    await user.click(within(dialog).getByRole('button', { name: 'Download' }))
    expect(onDownloadBatch).toHaveBeenCalledWith(notes, true, expect.any(AbortSignal))
    expect(onDownloadNote).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
  it('requires at least one note for batch export and preserves selection on failure', async () => {
    const user = userEvent.setup()
    const notes = [{ ...note, id: 'one', title: 'Lecture one' }]
    const onDownloadBatch = vi.fn(async () => false)
    render(
      <NoteToolbar
        selectedNote={notes[0]}
        selectedGeneratingNote={undefined}
        isDownloading={false}
        notes={notes}
        onDownloadBatch={onDownloadBatch}
        onDownloadNote={vi.fn(async () => true)}
        onRegenerateNote={vi.fn()}
        onShareNote={vi.fn()}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Download' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('checkbox', { name: 'Batch export' }))
    await user.click(within(dialog).getByRole('checkbox', { name: 'Lecture one' }))
    expect(within(dialog).getByRole('button', { name: 'Download' })).toBeDisabled()
    await user.click(within(dialog).getByRole('checkbox', { name: 'Lecture one' }))
    await user.click(within(dialog).getByRole('button', { name: 'Download' }))
    expect(dialog).toBeInTheDocument()
    expect(within(dialog).getByRole('checkbox', { name: 'Lecture one' })).toBeChecked()
  })
  it('opens with HTML selected and exports only after confirmation', async () => {
    const user = userEvent.setup()
    const { onDownloadNote } = toolbar()
    await user.click(screen.getByRole('button', { name: 'Download' }))
    const dialog = screen.getByRole('dialog', { name: 'Download note' })
    expect(within(dialog).getByRole('radio', { name: /HTML/, checked: true })).toHaveFocus()
    expect(onDownloadNote).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Download' }))
    expect(onDownloadNote).toHaveBeenCalledWith('html', expect.any(AbortSignal))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
  it('exports Markdown when selected and retains the dialog after an error', async () => {
    const user = userEvent.setup()
    const { onDownloadNote } = toolbar(vi.fn(async () => false))
    await user.click(screen.getByRole('button', { name: 'Download' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('radio', { name: /Markdown/ }))
    await user.click(within(dialog).getByRole('button', { name: 'Download' }))
    expect(onDownloadNote).toHaveBeenCalledWith('markdown', expect.any(AbortSignal))
    expect(dialog).toBeInTheDocument()
  })
  it('supports Escape and restores focus to the download trigger', async () => {
    const user = userEvent.setup()
    toolbar()
    const trigger = screen.getByRole('button', { name: 'Download' })
    await user.click(trigger)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })
  it('ignores the backdrop during an export and lets Escape cancel it', async () => {
    let finish!: (value: boolean) => void
    const { onDownloadNote } = toolbar(
      vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            finish = resolve
          }),
      ),
    )
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Download' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Download' }))
    expect(within(dialog).getByRole('button', { name: 'Downloading…' })).toBeDisabled()
    await user.click(screen.getByRole('presentation'))
    expect(within(dialog).getByRole('button', { name: 'Downloading…' })).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(dialog).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Download' })).toHaveFocus()
    expect(onDownloadNote).toHaveBeenCalledTimes(1)
    await act(async () => {
      finish(true)
    })
  })
})
describe('enrich with recording action', () => {
  function renderToolbar(selectedNote: HtmlNoteView, onEnrichNote = vi.fn()) {
    render(
      <NoteToolbar
        selectedNote={selectedNote}
        selectedGeneratingNote={undefined}
        isDownloading={false}
        onDownloadNote={vi.fn(async () => true)}
        onRegenerateNote={vi.fn()}
        onEnrichNote={onEnrichNote}
        onShareNote={vi.fn()}
      />,
    )
    return onEnrichNote
  }
  it('opens enrichment from a markdown note', async () => {
    const user = userEvent.setup()
    const onEnrichNote = renderToolbar({ ...note, noteType: 'markdown' })
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(screen.getByRole('menuitem', { name: 'Enrich with recording' }))
    expect(onEnrichNote).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })
  it('hides enrichment for HTML notes', async () => {
    renderToolbar({ ...note, noteType: 'html' })
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.queryByRole('menuitem', { name: 'Enrich with recording' })).not.toBeInTheDocument()
  })
  it('hides enrichment for imported shared notes', async () => {
    renderToolbar({ ...note, noteType: 'markdown', sharedSourceTaskId: 'source-task' })
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.queryByRole('menuitem', { name: 'Enrich with recording' })).not.toBeInTheDocument()
  })
})

describe('action row', () => {
  it('keeps download available and opens secondary actions by keyboard', async () => {
    const user = userEvent.setup()
    toolbar()
    expect(screen.getByRole('button', { name: 'Download' })).toBeVisible()
    expect(screen.queryByText('Regenerate')).not.toBeInTheDocument()
    const trigger = screen.getByRole('button', { name: 'More actions' })
    trigger.focus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Share' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Regenerate' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('offers shared media reconnection in the menu and dismisses on outside click', async () => {
    const user = userEvent.setup()
    const onReconnect = vi.fn()
    render(
      <NoteToolbar
        selectedNote={{ ...note, sharedSourceTaskId: 'source-task' }}
        selectedGeneratingNote={undefined}
        isDownloading={false}
        onDownloadNote={vi.fn(async () => true)}
        onRegenerateNote={vi.fn()}
        onShareNote={vi.fn()}
        canReconnectSharedMedia
        onReconnectSharedMedia={onReconnect}
      />,
    )
    const trigger = screen.getByRole('button', { name: 'More actions' })
    await user.click(trigger)
    await user.click(document.body)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    await user.click(trigger)
    await user.click(screen.getByRole('menuitem', { name: 'Upload Files' }))
    expect(onReconnect).toHaveBeenCalledTimes(1)
    expect(trigger).toHaveFocus()
  })
})

describe('version history action', () => {
  it('opens version history from the menu for the selected note', async () => {
    const user = userEvent.setup()
    const onOpenHistory = vi.fn()
    render(
      <NoteToolbar
        selectedNote={note}
        selectedGeneratingNote={undefined}
        isDownloading={false}
        onDownloadNote={vi.fn(async () => true)}
        onRegenerateNote={vi.fn()}
        onOpenHistory={onOpenHistory}
        onShareNote={vi.fn()}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(screen.getByRole('menuitem', { name: 'Version history' }))
    expect(onOpenHistory).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('hides version history for HTML notes', async () => {
    render(
      <NoteToolbar
        selectedNote={{ ...note, noteType: 'html' }}
        selectedGeneratingNote={undefined}
        isDownloading={false}
        onDownloadNote={vi.fn(async () => true)}
        onRegenerateNote={vi.fn()}
        onOpenHistory={vi.fn()}
        onShareNote={vi.fn()}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.queryByRole('menuitem', { name: 'Version history' })).not.toBeInTheDocument()
  })
})

describe('title row actions', () => {
  const props = {
    selectedNote: note,
    selectedGeneratingNote: undefined,
    isDownloading: false,
    onDownloadNote: vi.fn(async () => true),
    onRegenerateNote: vi.fn(),
    onShareNote: vi.fn(),
  }

  it.each([
    ['no note', { selectedNote: null }],
    ['a generating note', { selectedGeneratingNote: { id: 'generating', title: 'Generating' } }],
  ])('shows no note actions for %s', (_name, override) => {
    rtlRender(<NoteToolbar {...props} {...(override as Partial<Parameters<typeof NoteToolbar>[0]>)} />)
    expect(screen.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument()
  })

  it('keeps the download progress button visible in compact mode', async () => {
    const user = userEvent.setup()
    rtlRender(<NoteToolbar {...props} compact isDownloading />)
    expect(screen.getByRole('button', { name: 'Download' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.queryByRole('menuitem', { name: 'Download' })).not.toBeInTheDocument()
  })

  it('renders plugin actions in the shared menu style and closes the menu from the item', async () => {
    const user = userEvent.setup()
    const run = vi.fn()
    rtlRender(
      <NoteToolbar
        {...props}
        renderSlot={(name, owner) =>
          name === 'note.toolbarAction' ? (
            <button
              type="button"
              role="menuitem"
              className={MENU_ITEM_CLASS}
              onClick={() => {
                ;(owner as { closeMenu: () => void }).closeMenu()
                run()
              }}
            >
              Plugin action
            </button>
          ) : null
        }
      />,
    )
    const trigger = screen.getByRole('button', { name: 'More actions' })
    await user.click(trigger)
    const item = screen.getByRole('menuitem', { name: 'Plugin action' })
    expect(item).toHaveClass('min-w-0')
    await user.click(item)
    expect(run).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu', { name: 'More actions' })).not.toBeInTheDocument()
  })

  it('closes the menu with Escape without reaching page shortcuts', async () => {
    const user = userEvent.setup()
    const outer = vi.fn()
    rtlRender(<NoteToolbar {...props} />)
    window.addEventListener('keydown', outer)
    try {
      const trigger = screen.getByRole('button', { name: 'More actions' })
      await user.click(trigger)
      expect(screen.getByRole('menu', { name: 'More actions' })).toBeInTheDocument()
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('menu', { name: 'More actions' })).not.toBeInTheDocument()
      expect(outer).not.toHaveBeenCalled()
      expect(trigger).toHaveFocus()
    } finally {
      window.removeEventListener('keydown', outer)
    }
  })

  it('opens formatting and font size from the menu when the trigger is folded into it', async () => {
    const user = userEvent.setup()
    const onOpenFormat = vi.fn()
    rtlRender(<NoteToolbar {...props} onOpenFormat={onOpenFormat} />)
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(screen.getByRole('menuitem', { name: 'Formatting' }))
    expect(onOpenFormat).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu', { name: 'More actions' })).not.toBeInTheDocument()
  })
})
