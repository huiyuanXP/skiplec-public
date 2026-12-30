import type { ComponentProps } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { setTestLanguage } from '@/test/localeI18n'
import { PaperReaderSelectionNotePopover } from './PaperReaderSelectionNotePopover'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

function renderPopover(overrides: Partial<ComponentProps<typeof PaperReaderSelectionNotePopover>> = {}) {
  const props = {
    top: 40,
    left: 60,
    selectedText: 'Selected passage',
    noteText: '',
    onNoteTextChange: vi.fn(),
    onClose: vi.fn(),
    onSave: vi.fn(),
    onPin: vi.fn(),
    ...overrides,
  }
  render(<PaperReaderSelectionNotePopover {...props} />)
  return props
}

describe('PaperReaderSelectionNotePopover', () => {
  it('keeps deletion clickable with an empty note while Save and Pin stay disabled', () => {
    const onDelete = vi.fn()
    renderPopover({ onDelete })

    const deleteButton = screen.getByRole('button', { name: 'Delete annotation' })
    expect(deleteButton).toBeEnabled()
    fireEvent.click(deleteButton)
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Pin' })).toBeDisabled()
  })

  it('mentions the highlight in the delete label when deletion removes one', () => {
    renderPopover({ onDelete: vi.fn(), deleteRemovesHighlight: true })

    expect(screen.getByRole('button', { name: 'Delete annotation and highlight' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Delete annotation' })).not.toBeInTheDocument()
  })

  it('shows no delete button without a delete handler', () => {
    renderPopover()

    expect(screen.queryByRole('button', { name: /^Delete annotation/ })).not.toBeInTheDocument()
  })

  it('renders its labels and buttons in Chinese', () => {
    setTestLanguage('zh')
    renderPopover({ noteText: 'note content', onDelete: vi.fn() })

    expect(screen.getByLabelText('拖动批注')).toBeInTheDocument()
    expect(screen.getByLabelText('选区批注')).toHaveValue('note content')
    expect(screen.getByRole('button', { name: '保存' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '固定' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '删除批注' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^(Save|Pin|Delete)/ })).not.toBeInTheDocument()
  })
})
