import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { getButton, queryAllButtons } from './buttonQueries'

it('finds a button by aria-label or text', () => {
  const { container } = render(
    <>
      <button aria-label="Delete paper">x</button>
      <div role="button">Delete paper</div>
    </>,
  )
  expect(queryAllButtons(container, 'Delete paper')).toHaveLength(2)
})

it('rejects a button whose accessible name differs from its label or text', () => {
  const { container } = render(
    <>
      <span id="wrong">Archive</span>
      <button aria-labelledby="wrong">Delete paper</button>
      <button aria-labelledby="wrong" aria-label="Delete paper" />
    </>,
  )
  expect(() => getButton(container, 'Delete paper')).toThrow('Unable to find a button named Delete paper')
  expect(() => getButton(container, /Delete/)).toThrow('Unable to find a button named /Delete/')
})

it('rejects a hidden button', () => {
  const { container } = render(
    <div hidden>
      <button>Delete paper</button>
    </div>,
  )
  expect(queryAllButtons(container, 'Delete paper')).toHaveLength(0)
})
