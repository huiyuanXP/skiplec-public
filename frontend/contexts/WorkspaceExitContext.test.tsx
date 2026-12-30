import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import {
  WorkspaceExitProvider,
  useRegisterWorkspaceExit,
  useWorkspaceNavigation,
  type WorkspaceLeaveHandler,
} from './WorkspaceExitContext'

function RegisteredPage({ handler }: { handler: WorkspaceLeaveHandler }): JSX.Element {
  useRegisterWorkspaceExit(handler)
  return <p>Editor</p>
}

function Navigator({ onLeave }: { onLeave: () => void }): JSX.Element {
  const { leave } = useWorkspaceNavigation()
  return (
    <button type="button" onClick={() => leave(onLeave)}>
      Leave
    </button>
  )
}

describe('WorkspaceExitContext', () => {
  it('clears the registered save guard when the page unmounts', async () => {
    const user = userEvent.setup()
    const action = vi.fn()
    let pending: (() => void) | null = null
    const guard = vi.fn((next: () => void) => {
      pending = next
    })
    const view = (withPage: boolean) => (
      <MemoryRouter>
        <WorkspaceExitProvider>
          {withPage && <RegisteredPage handler={guard} />}
          <Navigator onLeave={action} />
        </WorkspaceExitProvider>
      </MemoryRouter>
    )

    const { rerender } = render(view(true))
    await user.click(screen.getByRole('button', { name: 'Leave' }))
    expect(guard).toHaveBeenCalledTimes(1)
    expect(action).not.toHaveBeenCalled()
    pending?.()
    expect(action).toHaveBeenCalledTimes(1)

    action.mockClear()
    rerender(view(false))
    await user.click(screen.getByRole('button', { name: 'Leave' }))
    expect(guard).toHaveBeenCalledTimes(1)
    expect(action).toHaveBeenCalledTimes(1)
  })
})
