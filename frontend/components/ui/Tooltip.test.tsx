import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Tooltip } from './Tooltip'

describe('Tooltip', () => {
  it("gives screen readers the hint as the control's description", () => {
    render(
      <Tooltip hint="Upload a file to see pages">
        <button type="button" aria-label="PDF">
          <span aria-hidden="true" />
        </button>
      </Tooltip>,
    )
    expect(screen.getByRole('button', { name: 'PDF' })).toHaveAccessibleDescription(
      'Upload a file to see pages',
    )
  })

  it('turns a displayed shortcut into the key sequence assistive technology reads', () => {
    render(
      <Tooltip shortcut="⌘/Ctrl+K">
        <button type="button" aria-label="Search" />
      </Tooltip>,
    )
    expect(screen.getByRole('button', { name: 'Search' })).toHaveAttribute(
      'aria-keyshortcuts',
      'Meta+K Control+K',
    )
  })

  it('keeps the key sequence the control declares itself', () => {
    render(
      <Tooltip shortcut="Alt+Shift+L/R/T">
        <button type="button" aria-label="Notes" aria-keyshortcuts="Alt+Shift+L Alt+Shift+R" />
      </Tooltip>,
    )
    expect(screen.getByRole('button', { name: 'Notes' })).toHaveAttribute(
      'aria-keyshortcuts',
      'Alt+Shift+L Alt+Shift+R',
    )
  })

  it('leaves the description empty when nothing extra is carried', () => {
    render(
      <Tooltip>
        <button type="button" aria-label="Close" />
      </Tooltip>,
    )
    expect(screen.getByRole('button', { name: 'Close' })).toHaveAccessibleDescription('')
  })
})
