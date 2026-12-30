import { useState } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { MobileDrawer } from '../MobileDrawer'
import { MapDialog } from '../KnowledgeMap/MapDialog'
import { ModalFrame } from './ModalFrame'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

describe('ModalFrame', () => {
  it('allows unbroken names to wrap in the title and scroll area', () => {
    const name = 'AbcDef0123456789'.repeat(5)
    render(<ModalFrame title={name} onClose={vi.fn()}><p>Delete {name}?</p></ModalFrame>)
    expect(screen.getByRole('heading')).toHaveClass('[overflow-wrap:anywhere]')
    expect(screen.getByText(/Delete/).parentElement).toHaveClass('[overflow-wrap:anywhere]')
  })

  it('moves focus inside and cycles Tab in both directions across the footer', async () => {
    const user = userEvent.setup()
    render(
      <ModalFrame title="Edit" onClose={vi.fn()} footer={<button>Save</button>}>
        <input />
      </ModalFrame>,
    )
    const dialog = screen.getByRole('dialog', { name: 'Edit' })
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
    const first = screen.getByRole('button', { name: 'Close' })
    const last = screen.getByRole('button', { name: 'Save' })
    last.focus()
    await user.tab()
    expect(first).toHaveFocus()
    await user.tab({ shift: true })
    expect(last).toHaveFocus()
  })

  it('keeps autoFocus and returns focus to the opener on Escape', async () => {
    const user = userEvent.setup()
    function Launcher() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button onClick={() => setOpen(true)}>Open</button>
          {open && <ModalFrame title="Edit" onClose={() => setOpen(false)}><input autoFocus /></ModalFrame>}
        </>
      )
    }
    render(<Launcher />)
    const opener = screen.getByRole('button', { name: 'Open' })
    await user.click(opener)
    expect(screen.getByRole('textbox')).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })

  it('marks the opener while open and clears the mark after restoring focus', async () => {
    const user = userEvent.setup()
    function Launcher() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button onClick={() => setOpen(true)}>Open</button>
          {open && <ModalFrame title="Edit" onClose={() => setOpen(false)}>Details</ModalFrame>}
        </>
      )
    }
    render(<Launcher />)
    const opener = screen.getByRole('button', { name: 'Open' })
    await user.click(opener)
    expect(opener).toHaveAttribute('data-dialog-opener')
    await user.keyboard('{Escape}')
    expect(opener).not.toHaveAttribute('data-dialog-opener')
    expect(opener).toHaveFocus()
  })

  it('skips a detached opener', () => {
    const { unmount: removeOpener } = render(<button>Open</button>)
    const opener = screen.getByRole('button')
    opener.focus()
    const focus = vi.spyOn(opener, 'focus')
    const { unmount } = render(<ModalFrame title="Edit" onClose={vi.fn()}>Details</ModalFrame>)
    removeOpener()
    unmount()
    expect(focus).not.toHaveBeenCalled()
  })

  it('keeps focus in a replacement map dialog and returns to the original trigger', async () => {
    const user = userEvent.setup()
    function MapEditor() {
      const [step, setStep] = useState<string | null>(null)
      return (
        <>
          <button onClick={() => setStep('Relations')}>Open</button>
          {step && (
            <MapDialog key={step} title={step} onClose={() => setStep(null)}>
              <button onClick={() => setStep('Prerequisites')}>Edit</button>
            </MapDialog>
          )}
        </>
      )
    }
    render(<MapEditor />)
    const opener = screen.getByRole('button', { name: 'Open' })
    await user.click(opener)
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    const editor = screen.getByRole('dialog', { name: 'Prerequisites' })
    expect(editor).toContainElement(document.activeElement as HTMLElement)
    await user.keyboard('{Escape}')
    expect(opener).toHaveFocus()
  })

  it.each(['removed', 'disabled'])('recovers focus when a child control is %s', async (change) => {
    const user = userEvent.setup()
    function Action() {
      const [done, setDone] = useState(false)
      if (done && change === 'removed') return null
      return <button disabled={done} onClick={() => setDone(true)}>Apply</button>
    }
    render(<ModalFrame title="Edit" onClose={vi.fn()}><Action /></ModalFrame>)
    const action = screen.getByRole('button', { name: 'Apply' })
    await user.click(action)
    await waitFor(() => {
      expect(action).not.toHaveFocus()
      expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement)
    })
  })

  it('respects Escape handled by a child or composing text', () => {
    const onClose = vi.fn()
    render(
      <ModalFrame title="Edit" onClose={onClose}>
        <input onKeyDown={(event) => event.preventDefault()} />
      </ModalFrame>,
    )
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape', isComposing: true })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('keeps focus and blocks dismissal while busy, including when no control can take Tab', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<ModalFrame title="Edit" busy onClose={onClose}>Saving</ModalFrame>)
    await user.tab()
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement)
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await user.click(screen.getByRole('presentation'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('lets Escape and X cancel a busy request while the backdrop keeps focus in place', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onCancel = vi.fn()
    render(
      <ModalFrame title="Export" busy onClose={onClose} onCancel={onCancel}>
        <button autoFocus>Stop</button>
      </ModalFrame>,
    )
    await user.click(screen.getByRole('presentation'))
    expect(screen.getByRole('button', { name: 'Stop' })).toHaveFocus()
    expect(onCancel).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(onCancel).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledTimes(2)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('consumes Escape before a drawer already listening on the document', async () => {
    const user = userEvent.setup()
    const closeDrawer = vi.fn()
    const closeDialog = vi.fn()
    render(<MobileDrawer isOpen onClose={closeDrawer}>Drawer</MobileDrawer>)
    render(<ModalFrame title="Edit" onClose={closeDialog}>Details</ModalFrame>)
    await user.keyboard('{Escape}')
    expect(closeDialog).toHaveBeenCalledOnce()
    expect(closeDrawer).not.toHaveBeenCalled()
  })

  it('gives only the top frame Tab and Escape even when the lower frame rerenders', async () => {
    const user = userEvent.setup()
    const closeLower = vi.fn()
    const lower = render(<ModalFrame title="Lower" onClose={vi.fn()}>Details</ModalFrame>)
    const closeUpper = vi.fn()
    const upper = render(<ModalFrame title="Upper" onClose={closeUpper}><button>Save</button></ModalFrame>)
    lower.rerender(<ModalFrame title="Lower" onClose={closeLower}>Details</ModalFrame>)
    const dialog = screen.getByRole('dialog', { name: 'Upper' })
    within(dialog).getByRole('button', { name: 'Save' }).focus()
    await user.tab()
    expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(closeUpper).toHaveBeenCalledOnce()
    expect(closeLower).not.toHaveBeenCalled()
    upper.unmount()
    await user.keyboard('{Escape}')
    expect(closeLower).toHaveBeenCalledOnce()
  })
})
