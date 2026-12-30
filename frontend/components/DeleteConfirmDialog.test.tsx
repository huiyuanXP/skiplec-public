import { useState } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import en from '../public/locales/en/translation.json'
import zh from '../public/locales/zh/translation.json'
import { DeleteConfirmDialog } from './DeleteConfirmDialog'

const state = vi.hoisted(() => ({ dictionary: {} as Record<string, string> }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => state.dictionary[key],
  }),
}))

vi.mock('lucide-react', () => ({
  X: () => <span data-testid="x-icon" />,
}))

describe('DeleteConfirmDialog', () => {
  const defaultProps = {
    isOpen: true,
    noteTitle: 'Test Note',
    isDeleting: false,
    recovery: 'trash' as const,
    onConfirm: vi.fn(),
    onCancel: vi.fn(),
  }

  beforeEach(() => {
    vi.clearAllMocks()
    state.dictionary = en
  })

  it('should not render when isOpen is false', () => {
    render(<DeleteConfirmDialog {...defaultProps} isOpen={false} />)

    expect(screen.queryByText('Delete Note')).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('should render when isOpen is true', () => {
    render(<DeleteConfirmDialog {...defaultProps} />)

    expect(screen.getByText('Delete Note')).toBeInTheDocument()
  })

  it('should expose a dialog named by the default title', () => {
    render(<DeleteConfirmDialog {...defaultProps} />)

    expect(screen.getByRole('dialog', { name: 'Delete Note' })).toBeInTheDocument()
  })

  it('should name the dialog with a custom dialogTitle', () => {
    render(<DeleteConfirmDialog {...defaultProps} dialogTitle="Delete Chat" />)

    expect(screen.getByRole('dialog', { name: 'Delete Chat' })).toBeInTheDocument()
  })

  it('should display the note title', () => {
    render(<DeleteConfirmDialog {...defaultProps} noteTitle="My Important Note" />)

    expect(screen.getByText(/"My Important Note"/)).toBeInTheDocument()
  })

  describe.each([
    {
      language: 'en',
      dictionary: en,
      question: 'Are you sure you want to delete "Test Note"?',
      trash: 'Moves to Trash and can be restored for 7 days. When your history storage is full, the oldest items are deleted sooner.',
      permanent: 'This cannot be undone.',
      consequence: 'The note will ask whether to regenerate.',
    },
    {
      language: 'zh',
      dictionary: zh,
      question: '确定要删除 "Test Note"?',
      trash: '将移到废纸篓，7 天内可以恢复；历史存储配额用满时，最早的内容会提前清理。',
      permanent: '此操作无法撤销。',
      consequence: '笔记会询问是否重新生成。',
    },
  ])('deletion notice in $language', ({ dictionary, question, trash, permanent, consequence }) => {
    beforeEach(() => {
      state.dictionary = dictionary
    })

    function paragraphs() {
      return Array.from(screen.getByRole('dialog').querySelectorAll('p'), (p) => p.textContent)
    }

    it('explains the retention period and storage limit for Trash', () => {
      render(<DeleteConfirmDialog {...defaultProps} />)
      expect(paragraphs()).toEqual([question, trash])
    })

    it('warns about irreversible deletion', () => {
      render(<DeleteConfirmDialog {...defaultProps} recovery="permanent" />)
      expect(paragraphs()).toEqual([question, permanent])
    })

    it('shows the extra consequence before the recovery notice', () => {
      render(<DeleteConfirmDialog {...defaultProps} description="The note will ask whether to regenerate." />)
      expect(paragraphs()).toEqual([question, consequence, trash])
    })
  })

  it('should call onConfirm when confirm button is clicked', async () => {
    const onConfirm = vi.fn()
    render(<DeleteConfirmDialog {...defaultProps} onConfirm={onConfirm} />)

    const confirmButton = screen.getByText('Delete')
    await userEvent.click(confirmButton)

    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('should call onCancel when cancel button is clicked', async () => {
    const onCancel = vi.fn()
    render(<DeleteConfirmDialog {...defaultProps} onCancel={onCancel} />)

    const cancelButton = screen.getByText('Cancel')
    await userEvent.click(cancelButton)

    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('should call onCancel when backdrop is clicked', async () => {
    const onCancel = vi.fn()
    render(<DeleteConfirmDialog {...defaultProps} onCancel={onCancel} />)

    await userEvent.click(screen.getByRole('presentation'))

    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('should call onCancel when close button is clicked', async () => {
    const onCancel = vi.fn()
    render(<DeleteConfirmDialog {...defaultProps} onCancel={onCancel} />)

    const closeButton = screen.getByRole('button', { name: 'Close' })
    expect(closeButton.querySelector('[data-testid="x-icon"]')).not.toBeNull()
    await userEvent.click(closeButton)

    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('should call onCancel once when Escape is pressed', async () => {
    const onCancel = vi.fn()
    render(<DeleteConfirmDialog {...defaultProps} onCancel={onCancel} />)

    await userEvent.keyboard('{Escape}')

    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('should disable buttons when isDeleting is true', () => {
    render(<DeleteConfirmDialog {...defaultProps} isDeleting={true} />)

    const confirmButton = screen.getByText('Deleting...')
    const cancelButton = screen.getByText('Cancel')

    expect(confirmButton).toBeDisabled()
    expect(cancelButton).toBeDisabled()
  })

  it('should show "Deleting..." text when isDeleting is true', () => {
    render(<DeleteConfirmDialog {...defaultProps} isDeleting={true} />)

    expect(screen.getByText('Deleting...')).toBeInTheDocument()
  })

  it('should show "Delete" text when isDeleting is false', () => {
    render(<DeleteConfirmDialog {...defaultProps} isDeleting={false} />)

    expect(screen.getByText('Delete')).toBeInTheDocument()
  })

  it('should not allow backdrop click when isDeleting', async () => {
    const onCancel = vi.fn()
    render(<DeleteConfirmDialog {...defaultProps} isDeleting={true} onCancel={onCancel} />)

    await userEvent.click(screen.getByRole('presentation'))

    expect(onCancel).not.toHaveBeenCalled()
  })

  it('should ignore Escape and the close button while isDeleting', async () => {
    const onCancel = vi.fn()
    render(<DeleteConfirmDialog {...defaultProps} isDeleting={true} onCancel={onCancel} />)

    const closeButton = screen.getByRole('button', { name: 'Close' })
    expect(closeButton).toBeDisabled()
    await userEvent.click(closeButton)
    await userEvent.keyboard('{Escape}')

    expect(onCancel).not.toHaveBeenCalled()
  })

  it('moves focus into the dialog and returns it to the opener on Escape', async () => {
    const user = userEvent.setup()
    function Launcher() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open
          </button>
          <DeleteConfirmDialog {...defaultProps} isOpen={open} onCancel={() => setOpen(false)} />
        </>
      )
    }
    render(<Launcher />)
    const opener = screen.getByRole('button', { name: 'Open' })

    await user.click(opener)
    const dialog = screen.getByRole('dialog', { name: 'Delete Note' })
    expect(dialog).toContainElement(document.activeElement as HTMLElement)

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })
})
