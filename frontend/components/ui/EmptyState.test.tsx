import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { EmptyState } from './EmptyState'

it('exposes the first step and action while keeping the figure out of the accessibility tree', () => {
  render(
    <EmptyState title="No notes yet" figure={<svg role="img" />} action={<button>Create note</button>}>
      Start with a course.
    </EmptyState>,
  )

  expect(screen.getByRole('heading', { level: 2, name: 'No notes yet' })).toBeVisible()
  expect(screen.getByText('Start with a course.')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Create note' })).toBeEnabled()
  expect(screen.getByRole('img', { hidden: true })).toBeVisible()
  expect(screen.queryByRole('img')).toBeNull()
})
