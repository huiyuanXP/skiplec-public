import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatHistoryDropdown } from './ChatHistoryDropdown'
import type { ChatSessionSummary } from '../../types'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

function session(id: string, title: string, updatedAt: number = Date.now()): ChatSessionSummary {
  return { id, noteId: 'note-1', title, messageCount: 2, createdAt: updatedAt, updatedAt }
}

describe('ChatHistoryDropdown', () => {
  const sessions = [session('s1', 'Entropy basics'), session('s2', 'Markov chains')]
  const onRenameSession = vi.fn()
  const onDeleteSession = vi.fn()

  async function open(user: ReturnType<typeof userEvent.setup>) {
    render(
      <ChatHistoryDropdown
        sessions={sessions}
        activeSessionId="s1"
        onSelectSession={vi.fn()}
        onNewChat={vi.fn()}
        onRenameSession={onRenameSession}
        onDeleteSession={onDeleteSession}
      />,
    )
    await user.click(screen.getByRole('button', { name: /Entropy basics/ }))
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renames a conversation inline when Enter is pressed', async () => {
    const user = userEvent.setup()
    await open(user)

    await user.click(screen.getAllByRole('button', { name: 'Rename chat' })[1])
    const input = screen.getByRole('textbox', { name: 'Chat title' })
    await user.clear(input)
    await user.type(input, '  Markov chains II {Enter}')

    expect(onRenameSession).toHaveBeenCalledTimes(1)
    expect(onRenameSession).toHaveBeenCalledWith('s2', 'Markov chains II')
    expect(screen.queryByRole('textbox', { name: 'Chat title' })).not.toBeInTheDocument()
  })

  it('keeps the title when the rename is cancelled, blank or unchanged', async () => {
    const user = userEvent.setup()
    await open(user)

    await user.click(screen.getAllByRole('button', { name: 'Rename chat' })[1])
    await user.type(screen.getByRole('textbox', { name: 'Chat title' }), ' extra{Escape}')
    await user.click(screen.getAllByRole('button', { name: 'Rename chat' })[1])
    await user.clear(screen.getByRole('textbox', { name: 'Chat title' }))
    await user.keyboard('{Enter}')
    await user.click(screen.getAllByRole('button', { name: 'Rename chat' })[1])
    await user.keyboard('{Enter}')

    expect(onRenameSession).not.toHaveBeenCalled()
  })

  it('saves a rename when the field loses focus', async () => {
    const user = userEvent.setup()
    await open(user)

    await user.click(screen.getAllByRole('button', { name: 'Rename chat' })[0])
    const input = screen.getByRole('textbox', { name: 'Chat title' })
    await user.clear(input)
    await user.type(input, 'Renamed')
    await user.click(screen.getByText('Markov chains'))

    expect(onRenameSession).toHaveBeenCalledWith('s1', 'Renamed')
  })

  it('selects a conversation with Enter or Space from the keyboard', async () => {
    const onSelectSession = vi.fn()
    const user = userEvent.setup()
    render(
      <ChatHistoryDropdown
        sessions={sessions}
        activeSessionId="s1"
        onSelectSession={onSelectSession}
        onNewChat={vi.fn()}
        onRenameSession={onRenameSession}
        onDeleteSession={onDeleteSession}
      />,
    )
    await user.click(screen.getByRole('button', { name: /Entropy basics/ }))
    const markov = screen.getByRole('button', { name: /Markov chains/ })
    markov.focus()
    await user.keyboard('{Enter}')
    expect(onSelectSession).toHaveBeenCalledWith('s2')
    expect(screen.queryByRole('searchbox', { name: 'Search chats' })).not.toBeInTheDocument()

    onSelectSession.mockClear()
    await user.click(screen.getByRole('button', { name: /Entropy basics/, expanded: false }))
    screen.getByRole('button', { name: /Markov chains/ }).focus()
    await user.keyboard(' ')
    expect(onSelectSession).toHaveBeenCalledWith('s2')
  })

  it('marks the active conversation with aria-current', async () => {
    const user = userEvent.setup()
    await open(user)

    const current = screen
      .getAllByRole('button', { name: /Entropy basics/ })
      .filter((button) => !button.hasAttribute('aria-expanded'))
    expect(current).toHaveLength(1)
    expect(current[0]).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('button', { name: /Markov chains/ })).not.toHaveAttribute('aria-current')
  })

  it('stretches the session row click area and keeps the actions above it', async () => {
    const user = userEvent.setup()
    await open(user)

    const select = screen.getByText('Markov chains').closest('button') as HTMLButtonElement
    expect(select.parentElement).toHaveClass('relative')
    expect(select).toHaveClass('after:absolute', 'after:inset-0')
    expect(select).not.toHaveClass('relative')
    const rename = screen.getAllByRole('button', { name: 'Rename chat' })[1]
    expect(rename.parentElement).toHaveClass('relative', 'z-10')
  })

  it('asks for confirmation before deleting a conversation', async () => {
    const user = userEvent.setup()
    await open(user)

    await user.click(screen.getAllByRole('button', { name: 'Delete chat' })[1])
    expect(onDeleteSession).not.toHaveBeenCalled()
    expect(screen.getByText('Delete Chat')).toBeInTheDocument()
    expect(screen.getByText('"Markov chains"')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onDeleteSession).not.toHaveBeenCalled()
    expect(screen.queryByText('Delete Chat')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Entropy basics/ }))
    await user.click(screen.getAllByRole('button', { name: 'Delete chat' })[1])
    await user.click(screen.getByRole('button', { name: 'Delete' }))

    expect(onDeleteSession).toHaveBeenCalledWith('s2')
    expect(screen.queryByText('Delete Chat')).not.toBeInTheDocument()
  })

  it('returns focus to the history trigger when the delete confirmation is dismissed with Escape', async () => {
    const user = userEvent.setup()
    await open(user)
    const trigger = screen.getByRole('button', { name: /Entropy basics/, expanded: true })

    await user.click(screen.getAllByRole('button', { name: 'Delete chat' })[1])
    expect(screen.getByRole('dialog', { name: 'Delete Chat' })).toBeInTheDocument()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    expect(onDeleteSession).not.toHaveBeenCalled()
  })

  it('closes the confirmation after a failed delete so the reader can try again', async () => {
    onDeleteSession.mockRejectedValueOnce(new Error('server down'))
    const user = userEvent.setup()
    await open(user)

    await user.click(screen.getAllByRole('button', { name: 'Delete chat' })[0])
    await user.click(screen.getByRole('button', { name: 'Delete' }))

    expect(onDeleteSession).toHaveBeenCalledWith('s1')
    expect(screen.queryByText('Delete Chat')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Entropy basics/ })).toBeInTheDocument()
  })

  describe('history groups and search', () => {
    const DAY = 24 * 60 * 60 * 1000
    const dated = [
      session('today', 'Entropy basics', Date.now()),
      session('yesterday', 'Markov chains', Date.now() - DAY),
      session('old', 'Bayes rule', Date.now() - 5 * DAY),
    ]

    async function openWith(user: ReturnType<typeof userEvent.setup>, list: ChatSessionSummary[]) {
      render(
        <ChatHistoryDropdown
          sessions={list}
          activeSessionId="today"
          onSelectSession={vi.fn()}
          onNewChat={vi.fn()}
          onRenameSession={onRenameSession}
          onDeleteSession={onDeleteSession}
        />,
      )
      await user.click(screen.getByRole('button', { name: /Entropy basics/ }))
    }

    it('lists conversations under Today, Yesterday and Earlier', async () => {
      const user = userEvent.setup()
      await openWith(user, dated)

      const headings = screen.getAllByText(/^(Today|Yesterday|Earlier)$/).map((node) => node.textContent)
      expect(headings).toEqual(['Today', 'Yesterday', 'Earlier'])
    })

    it('filters by title as the reader types and says when nothing matches', async () => {
      const user = userEvent.setup()
      await openWith(user, dated)

      await user.type(screen.getByRole('searchbox', { name: 'Search chats' }), 'markov')
      expect(screen.getByText('Markov chains')).toBeInTheDocument()
      expect(screen.queryByText('Bayes rule')).not.toBeInTheDocument()
      expect(screen.queryByText('Today')).not.toBeInTheDocument()

      await user.clear(screen.getByRole('searchbox', { name: 'Search chats' }))
      await user.type(screen.getByRole('searchbox', { name: 'Search chats' }), 'zzz')
      expect(screen.getByText('No matching chats')).toBeInTheDocument()
    })

    it('shows no search box and a hint when there is no history', async () => {
      const user = userEvent.setup()
      render(
        <ChatHistoryDropdown
          sessions={[]}
          activeSessionId={null}
          onSelectSession={vi.fn()}
          onNewChat={vi.fn()}
          onRenameSession={onRenameSession}
          onDeleteSession={onDeleteSession}
        />,
      )
      await user.click(screen.getByRole('button', { name: /New Chat/ }))

      expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
      expect(screen.getByText('No chat history')).toBeInTheDocument()
    })

    it('starts every opening with an empty search', async () => {
      const user = userEvent.setup()
      await openWith(user, dated)
      await user.type(screen.getByRole('searchbox', { name: 'Search chats' }), 'bayes')

      await user.click(screen.getByRole('button', { name: /Entropy basics/, expanded: true }))
      await user.click(screen.getByRole('button', { name: /Entropy basics/, expanded: false }))

      expect(screen.getByRole('searchbox', { name: 'Search chats' })).toHaveValue('')
    })
  })
})
