import { fireEvent, render, screen } from '@testing-library/react'
import { expect, vi } from 'vitest'
import { NoteHighlightPopover } from './NoteHighlightPopover'
import { testChineseErrors } from '@/test/localeI18n'

vi.mock('react-i18next', () => import('@/test/localeI18n'))

testChineseErrors('shows a highlight removal failure', async (message, expected) => {
  render(
    <NoteHighlightPopover
      color="yellow"
      anchor={new DOMRect(100, 100, 25, 20)}
      onRecolor={vi.fn()}
      onDelete={vi.fn().mockRejectedValue(new Error(message))}
      onClose={vi.fn()}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: '移除高亮' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(expected)
})
