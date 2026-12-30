import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { panelBand } from '@/components/ui/controls'
import { ChatHeader } from './ChatHeader'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

vi.mock('./ChatHistoryDropdown', () => ({
  ChatHistoryDropdown: ({ activeSessionId }: { activeSessionId: string | null }) => (
    <div data-testid="chat-history-dropdown" data-active={activeSessionId ?? 'draft'} />
  ),
}))

describe('ChatHeader', () => {
  const defaultProps = {
    sessions: [],
    activeSessionId: null,
    onSelectSession: vi.fn(),
    onNewChat: vi.fn(),
    onRenameSession: vi.fn(),
    onDeleteSession: vi.fn(),
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('uses the shared panel band as the drag handle without a collapse button', () => {
    const { container } = render(<ChatHeader {...defaultProps} />)

    const header = container.querySelector('[data-chat-header]')
    expect(header).toHaveAttribute('data-panel-handle', '')
    for (const className of panelBand.split(' ').filter((name) => !name.startsWith('px-') && !name.startsWith('gap-'))) {
      expect(header).toHaveClass(className)
    }
    expect(screen.getByTestId('chat-history-dropdown')).toHaveAttribute('data-active', 'draft')
    expect(screen.queryByRole('button', { name: 'Collapse Chat' })).not.toBeInTheDocument()
  })

  it('keeps instructions, export and save-as-note in the overflow menu', async () => {
    const user = userEvent.setup()
    const onExportMarkdown = vi.fn()
    const onSaveAsNote = vi.fn()
    const onOpenInstructions = vi.fn()
    render(
      <ChatHeader
        {...defaultProps}
        onExportMarkdown={onExportMarkdown}
        onSaveAsNote={onSaveAsNote}
        onOpenInstructions={onOpenInstructions}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'More actions' }))
    const instructions = screen.getByRole('menuitemradio', { name: 'Chat instructions' })
    expect(instructions).toHaveAttribute('aria-checked', 'false')
    await user.click(screen.getByRole('menuitem', { name: 'Export Markdown' }))
    expect(onExportMarkdown).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(screen.getByRole('menuitem', { name: 'Save as note' }))
    expect(onSaveAsNote).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Chat instructions' }))
    expect(onOpenInstructions).toHaveBeenCalledTimes(1)
  })

  it('checks the instructions item when the conversation has its own instruction', async () => {
    const user = userEvent.setup()
    render(<ChatHeader {...defaultProps} onOpenInstructions={vi.fn()} hasCustomInstruction />)

    await user.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menuitemradio', { name: 'Chat instructions' })).toHaveAttribute('aria-checked', 'true')
  })

  it('hides export items until a branch can be exported', async () => {
    const user = userEvent.setup()
    render(<ChatHeader {...defaultProps} onOpenInstructions={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menuitemradio', { name: 'Chat instructions' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Export Markdown' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Save as note' })).not.toBeInTheDocument()
  })

  it('opens suggested question settings from the overflow menu', async () => {
    const user = userEvent.setup()
    const onCustomizeSuggestedPrompts = vi.fn()
    render(<ChatHeader {...defaultProps} onCustomizeSuggestedPrompts={onCustomizeSuggestedPrompts} />)

    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(screen.getByRole('menuitem', { name: 'Customize suggested questions' }))
    expect(onCustomizeSuggestedPrompts).toHaveBeenCalledTimes(1)
  })

  it('closes only the menu on Escape', async () => {
    const user = userEvent.setup()
    const parentKeyDown = vi.fn()
    render(
      <div onKeyDown={parentKeyDown}>
        <ChatHeader {...defaultProps} onOpenInstructions={vi.fn()} />
      </div>,
    )

    const trigger = screen.getByRole('button', { name: 'More actions' })
    await user.click(trigger)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    expect(parentKeyDown).not.toHaveBeenCalled()
  })
})
