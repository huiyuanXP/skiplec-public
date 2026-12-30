import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { NoteEditDiffDialog } from './NoteEditDiffDialog'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const SPAN = '<span data-citation="" data-hash="abcd1234" data-page="3" data-label="p.3"></span>'

function renderDialog(overrides: Partial<React.ComponentProps<typeof NoteEditDiffDialog>> = {}) {
  const props = {
    original: `The cat sat down ${SPAN}`,
    suggestion: `The dog sat down ${SPAN}`,
    busy: false,
    message: null,
    onAccept: vi.fn(),
    onReject: vi.fn(),
    ...overrides,
  }
  return { ...render(<NoteEditDiffDialog {...props} />), props }
}

describe('NoteEditDiffDialog', () => {
  it('shows removed and added words and the citation labels as text', () => {
    renderDialog()
    expect(screen.getByRole('dialog', { name: 'Review suggested edit' })).toBeInTheDocument()
    expect(document.body.querySelector('del')?.textContent).toBe('cat')
    expect(document.body.querySelector('ins')?.textContent).toBe('dog')
    expect(screen.getByRole('dialog')).toHaveTextContent('[p.3]')
  })

  it.each(['paragraph', 'note'] as const)('leaves every run of a %s diff in the interface language', (variant) => {
    const sentence = (word: string) => `小海每天用「${word}」跟老师打招呼，老师也会向小海问好。`
    renderDialog({ variant, original: sentence('おはよう'), suggestion: sentence('おはようございます') })
    expect(document.body.querySelector('ins')?.textContent).toBe('ございます')
    expect(screen.getByRole('dialog').querySelectorAll('[lang]')).toHaveLength(0)
  })

  it('can diff whole notes line by line while keeping the default paragraph word diff', () => {
    renderDialog({
      variant: 'note',
      original: '# Note\n\nOld line\n',
      suggestion: '# Note\n\nNew line\n',
    })
    expect(document.body.querySelector('del')?.textContent).toBe('Old')
    expect(document.body.querySelector('ins')?.textContent).toBe('New')
  })

  it('warns and shows the whole note when the difference is too large', () => {
    const original = Array.from({ length: 2501 }, (_, index) => `old line ${index}\n`).join('')
    const suggestion = Array.from({ length: 2500 }, (_, index) => `new line ${index}\n`).join('')
    renderDialog({ variant: 'note', original, suggestion })
    expect(screen.getByRole('status')).toHaveTextContent(
      'The diff is too large; showing the whole note as removed and added.',
    )
    expect(document.body.querySelector('del')?.textContent).toBe(original)
    expect(document.body.querySelector('ins')?.textContent).toBe(suggestion)
  })

  it('accepts only through the Accept button', () => {
    const { props } = renderDialog()
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    expect(props.onAccept).toHaveBeenCalledTimes(1)
    expect(props.onReject).not.toHaveBeenCalled()
  })

  it.each([
    ['the Reject button', () => fireEvent.click(screen.getByRole('button', { name: 'Reject' }))],
    ['Escape', () => fireEvent.keyDown(document, { key: 'Escape' })],
    ['a click on the backdrop', () => fireEvent.click(screen.getByTestId('note-edit-backdrop'))],
  ])('rejects without accepting on %s', (_name, act) => {
    const { props } = renderDialog()
    act()
    expect(props.onReject).toHaveBeenCalledTimes(1)
    expect(props.onAccept).not.toHaveBeenCalled()
  })

  it('locks the controls while the accepted edit is being saved', () => {
    const { props } = renderDialog({ busy: true })
    expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeDisabled()
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByTestId('note-edit-backdrop'))
    expect(props.onReject).not.toHaveBeenCalled()
  })

  it('shows why an accept did not apply and keeps Accept off for a stale paragraph', () => {
    renderDialog({ message: 'This paragraph changed.', acceptable: false })
    expect(screen.getByRole('alert')).toHaveTextContent('This paragraph changed.')
    expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled()
  })

  it('moves focus into the dialog, traps Tab and restores focus on close', async () => {
    const user = userEvent.setup()
    render(<button type="button">Outside</button>)
    const outside = screen.getByRole('button', { name: 'Outside' })
    outside.focus()
    const { unmount } = renderDialog()
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveFocus()
    const accept = screen.getByRole('button', { name: 'Accept' })
    const reject = screen.getByRole('button', { name: 'Reject' })
    await user.tab()
    expect(reject).toHaveFocus()
    await user.tab()
    expect(accept).toHaveFocus()
    await user.tab()
    expect(reject).toHaveFocus()
    await user.tab({ shift: true })
    expect(accept).toHaveFocus()
    unmount()
    expect(outside).toHaveFocus()
  })
})

describe('custom dialog copy', () => {
  it('uses the supplied title, description and action labels', () => {
    const { props } = renderDialog({
      title: 'Restore this version?',
      description: 'Restoring replaces your current note.',
      acceptLabel: 'Restore version',
      rejectLabel: 'Close',
      busy: true,
      busyLabel: 'Restoring…',
    })
    expect(screen.getByRole('dialog', { name: 'Restore this version?' })).toHaveTextContent(
      'Restoring replaces your current note.',
    )
    expect(screen.getByRole('button', { name: 'Restoring…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(props.onReject).not.toHaveBeenCalled()
  })
})
