import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { initReactI18next } from 'react-i18next'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createLocaleI18n } from '@/test/localeI18n'
import type { Proposal } from '@/services/api'
import { AgentProposalsDialog } from './AgentProposalsDialog'
import { subscribeNoteBodyChanged } from './proposalEvents'

const i18n = createLocaleI18n('en', initReactI18next)

const mocks = vi.hoisted(() => ({
  listProposals: vi.fn(),
  applyProposal: vi.fn(),
  rejectProposal: vi.fn(),
}))

vi.mock('@/services/api', () => ({
  apiService: {
    listProposals: (...args: unknown[]) => mocks.listProposals(...args),
    applyProposal: (...args: unknown[]) => mocks.applyProposal(...args),
    rejectProposal: (...args: unknown[]) => mocks.rejectProposal(...args),
  },
}))

function proposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    id: 'proposal-1',
    operation: 'note.apply_edit',
    target_title: null,
    input: { task_id: 'task-1', content: 'new' },
    diff: '--- current\n+++ proposed\n@@ -1 +1 @@\n-old\n+new\n',
    status: 'pending',
    writer_type: 'token',
    writer_id: 'token:one',
    writer_label: 'Research assistant',
    created_at: '2026-12-20T10:00:00Z',
    decided_at: null,
    result: null,
    error: null,
    ...overrides,
  }
}

describe('AgentProposalsDialog', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
    for (const mock of Object.values(mocks)) mock.mockReset()
  })

  it('shows the token, readable operation, target title, time and colored unified diff', () => {
    render(<AgentProposalsDialog proposals={[proposal({ target_title: 'Gradient descent' })]} onClose={vi.fn()} />)

    const dialog = screen.getByRole('dialog', { name: 'Agent proposals' })
    expect(dialog).toHaveTextContent('Research assistant')
    expect(dialog).toHaveTextContent('Edit note')
    expect(screen.getByText('Gradient descent')).toBeInTheDocument()
    expect(dialog).toHaveTextContent(String(new Date('2026-12-20T10:00:00Z').toLocaleString()))
    expect(screen.getByText('+new')).toHaveAttribute('data-diff-kind', 'add')
    expect(screen.getByText('+new')).toHaveClass('bg-accent')
    expect(screen.getByText('-old')).toHaveAttribute('data-diff-kind', 'remove')
    expect(screen.getByText('-old')).toHaveClass('bg-destructive/15')
    expect(screen.getByText('@@ -1 +1 @@')).toHaveAttribute('data-diff-kind', 'hunk')
  })

  it('clears the title when the next proposal has no target', () => {
    const { rerender } = render(
      <AgentProposalsDialog proposals={[proposal({ target_title: 'Gradient descent' })]} onClose={vi.fn()} />,
    )
    expect(screen.getByText('Gradient descent')).toBeInTheDocument()
    rerender(<AgentProposalsDialog proposals={[proposal({ id: 'legacy' })]} onClose={vi.fn()} />)
    expect(screen.queryByText('Gradient descent')).not.toBeInTheDocument()
    expect(screen.getByText('Edit note')).toBeInTheDocument()
  })

  it('lists input fields when there is no diff', () => {
    render(
      <AgentProposalsDialog
        proposals={[proposal({ diff: null, input: { task_id: 'task-1', content: 'Hello', force: true } })]}
        onClose={vi.fn()}
      />,
    )

    for (const line of ['task_id: task-1', 'content: Hello', 'force: true']) {
      expect(screen.getByText((_, node) => node?.tagName === 'P' && node.textContent === line)).toBeInTheDocument()
    }
  })

  it('names unknown operations and shows the target of job.start', () => {
    const { rerender } = render(
      <AgentProposalsDialog
        proposals={[proposal({ id: 'unknown', operation: 'custom.operation', diff: null })]}
        onClose={vi.fn()}
      />,
    )
    expect(screen.getByText('custom.operation')).toBeInTheDocument()
    expect(screen.queryByText('This action calls a model and generates usage.')).not.toBeInTheDocument()

    rerender(
      <AgentProposalsDialog
        proposals={[
          proposal({
            id: 'job',
            operation: 'job.start',
            input: { operation: 'note.plan_outline', input: { task_id: 'task-1' } },
            diff: null,
          }),
        ]}
        onClose={vi.fn()}
      />,
    )
    expect(screen.getByText('Plan note outline')).toBeInTheDocument()
    expect(screen.getByText('This action calls a model and generates usage.')).toBeInTheDocument()
  })

  it('renders the difference of a knowledge change proposal', () => {
    render(
      <AgentProposalsDialog
        proposals={[
          proposal({
            operation: 'knowledge.bulk_update',
            input: { ids: ['point-1'], kind: 'memory' },
            diff: '--- before\n+++ after\n@@ -1 +1 @@\n-concept\n+memory\n',
          }),
        ]}
        onClose={vi.fn()}
      />,
    )

    expect(screen.getByText('Change knowledge points')).toBeInTheDocument()
    expect(screen.getByText('-concept')).toHaveAttribute('data-diff-kind', 'remove')
    expect(screen.getByText('+memory')).toHaveAttribute('data-diff-kind', 'add')
  })

  it.each([
    ['term_exists', 'You already have this knowledge point; the difference is shown below and applying changes nothing.'],
    ['term_in_trash', 'This term is in the trash; restore it instead of creating it.'],
  ] as const)('explains a knowledge proposal notice above its difference: %s', (notice, message) => {
    render(
      <AgentProposalsDialog
        proposals={[
          proposal({
            operation: 'knowledge.create',
            notice,
            diff: '--- existing\n+++ proposed\n@@ -1 +1 @@\n-old\n+new\n',
          }),
        ]}
        onClose={vi.fn()}
      />,
    )

    const text = screen.getByText(message)
    const diff = screen.getByText('+new')
    expect(text.compareDocumentPosition(diff) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('disables both buttons while applying and submits once on repeated clicks', async () => {
    let finish!: (result: Proposal) => void
    mocks.applyProposal.mockReturnValue(
      new Promise<Proposal>((resolve) => {
        finish = resolve
      }),
    )
    const noteListener = vi.fn()
    const unsubscribe = subscribeNoteBodyChanged(noteListener)
    const onChanged = vi.fn()
    const user = userEvent.setup()
    render(<AgentProposalsDialog proposals={[proposal()]} onClose={vi.fn()} onChanged={onChanged} />)

    const confirm = screen.getByRole('button', { name: 'Confirm' })
    const reject = screen.getByRole('button', { name: 'Reject' })
    await user.click(confirm)
    expect(confirm).toBeDisabled()
    expect(reject).toBeDisabled()
    await user.click(confirm)
    expect(mocks.applyProposal).toHaveBeenCalledTimes(1)

    await act(async () => {
      finish({ ...proposal(), status: 'applied', result: { version: 2 } })
    })

    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(noteListener).toHaveBeenCalledWith('task-1')
    expect(screen.queryByText('Research assistant')).not.toBeInTheDocument()
    unsubscribe()
  })

  it('keeps a failed proposal in place and shows its error', async () => {
    mocks.applyProposal.mockResolvedValue({
      ...proposal(),
      status: 'failed',
      error: 'Permission denied',
    })
    const user = userEvent.setup()
    render(<AgentProposalsDialog proposals={[proposal()]} onClose={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Confirm' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Permission denied')
    expect(screen.getByText('Research assistant')).toBeInTheDocument()
    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument()
  })

  it('removes a rejected proposal', async () => {
    mocks.rejectProposal.mockResolvedValue({ ...proposal(), status: 'rejected' })
    const onChanged = vi.fn()
    const user = userEvent.setup()
    render(<AgentProposalsDialog proposals={[proposal()]} onClose={vi.fn()} onChanged={onChanged} />)

    await user.click(screen.getByRole('button', { name: 'Reject' }))

    await waitFor(() => expect(mocks.rejectProposal).toHaveBeenCalledWith('proposal-1'))
    expect(await screen.findByText('No pending proposals.')).toBeInTheDocument()
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('publishes one note change when a server error hides a successful edit', async () => {
    mocks.applyProposal.mockRejectedValueOnce({ statusCode: 502 })
    mocks.listProposals.mockResolvedValueOnce([proposal({ id: 'other' }), proposal({ status: 'applied' })])
    const noteListener = vi.fn()
    onTestFinished(subscribeNoteBodyChanged(noteListener))
    const onChanged = vi.fn()
    const user = userEvent.setup()
    render(<AgentProposalsDialog proposals={[proposal()]} onClose={vi.fn()} onChanged={onChanged} />)

    await user.click(screen.getByRole('button', { name: 'Confirm' }))

    expect(mocks.listProposals).toHaveBeenCalledWith()
    expect(screen.getByText('No pending proposals.')).toBeInTheDocument()
    expect(noteListener).toHaveBeenCalledTimes(1)
    expect(noteListener).toHaveBeenCalledWith('task-1')
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('keeps an applying proposal after a lost response and a pending list refresh until rejection succeeds', async () => {
    mocks.applyProposal.mockRejectedValueOnce(new Error('Failed to fetch'))
    mocks.listProposals.mockResolvedValueOnce([proposal({ status: 'applying' })])
    mocks.rejectProposal
      .mockRejectedValueOnce({ statusCode: 409 })
      .mockResolvedValueOnce(proposal({ status: 'rejected' }))
    const user = userEvent.setup()
    const { rerender } = render(<AgentProposalsDialog proposals={[proposal()]} onClose={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText('Applying')).toBeInTheDocument()
    rerender(<AgentProposalsDialog proposals={[]} onClose={vi.fn()} />)
    expect(screen.getByText('Execution may have been interrupted. Check the content first.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Reject' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The proposal is still running. Check again later.')
    await user.click(screen.getByRole('button', { name: 'Reject' }))
    expect(await screen.findByText('No pending proposals.')).toBeInTheDocument()
  })

  it.each([
    [503, 'pending'],
    [500, 'unavailable'],
    [408, 'missing'],
  ] as const)(
    'shows the original %i failure and keeps both actions when the proposal is %s',
    async (statusCode, result) => {
      mocks.applyProposal.mockRejectedValueOnce({ statusCode, message: 'Confirmation interrupted' })
      if (result === 'unavailable') mocks.listProposals.mockRejectedValueOnce(new Error('Read failed'))
      else mocks.listProposals.mockResolvedValueOnce(result === 'pending' ? [proposal()] : [])
      const user = userEvent.setup()
      render(<AgentProposalsDialog proposals={[proposal()]} onClose={vi.fn()} />)

      await user.click(screen.getByRole('button', { name: 'Confirm' }))

      expect(mocks.listProposals).toHaveBeenCalledTimes(1)
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Could not apply the proposal. Confirmation interrupted',
      )
      expect(screen.getByRole('button', { name: 'Confirm' })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'Reject' })).toBeEnabled()
    },
  )

  it('drops a proposal already handled elsewhere on 409 and refreshes the list', async () => {
    mocks.applyProposal.mockRejectedValue({ statusCode: 409 })
    const onChanged = vi.fn()
    const user = userEvent.setup()
    render(<AgentProposalsDialog proposals={[proposal()]} onClose={vi.fn()} onChanged={onChanged} />)

    await user.click(screen.getByRole('button', { name: 'Confirm' }))

    expect(await screen.findByText('No pending proposals.')).toBeInTheDocument()
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(mocks.listProposals).not.toHaveBeenCalled()
  })

  it('explains a client error without looking up the proposal again', async () => {
    mocks.applyProposal.mockRejectedValueOnce({ statusCode: 403, message: 'Permission denied' })
    const user = userEvent.setup()
    render(<AgentProposalsDialog proposals={[proposal()]} onClose={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Confirm' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not apply the proposal. Permission denied')
    expect(mocks.listProposals).not.toHaveBeenCalled()
    expect(screen.getByText('Research assistant')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeEnabled()
  })

  it('keeps the original network error if the proposal lookup also fails', async () => {
    mocks.applyProposal.mockRejectedValueOnce(new Error('Failed to fetch'))
    mocks.listProposals.mockRejectedValueOnce(new Error('Read failed'))
    const user = userEvent.setup()
    render(<AgentProposalsDialog proposals={[proposal()]} onClose={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Confirm' }))

    expect(mocks.listProposals).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not apply the proposal.')
    expect(screen.getByRole('alert')).not.toHaveTextContent('Read failed')
    expect(screen.getByText('Research assistant')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeEnabled()
  })
})
