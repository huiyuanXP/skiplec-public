import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { initReactI18next } from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocaleI18n } from '@/test/localeI18n'
import type { Proposal } from '@/services/api'
import { AgentProposalsSettings } from './AgentProposalsSettings'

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
    diff: null,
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

describe('AgentProposalsSettings', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
    for (const mock of Object.values(mocks)) mock.mockReset()
  })

  it('lists proposals of every status and opens pending ones in the review dialog', async () => {
    mocks.listProposals.mockResolvedValue([
      proposal(),
      proposal({
        id: 'proposal-2',
        operation: 'paper.translate_blocks',
        target_title: 'Optimization',
        writer_label: 'Translator',
        status: 'failed',
        error: 'Gateway unavailable',
      }),
      proposal({ id: 'proposal-3', writer_label: 'Old token', status: 'rejected' }),
    ])
    const user = userEvent.setup()
    render(<AgentProposalsSettings />)

    expect(await screen.findByText('Research assistant')).toBeInTheDocument()
    expect(screen.getByText('Translator')).toBeInTheDocument()
    expect(screen.getByText('Old token')).toBeInTheDocument()
    expect(screen.getByText('Pending')).toBeInTheDocument()
    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.getByText('Rejected')).toBeInTheDocument()
    expect(screen.getByText(/Translate paper blocks/)).toHaveTextContent('Optimization')
    const time = new Date('2026-12-20T10:00:00Z').toLocaleString()
    // A settled proposal states its status in the secondary line instead of a tag.
    expect(screen.getByText('Rejected').closest('p')).toHaveTextContent(`Edit note · ${time} · Rejected`)
    expect(screen.getByText('Pending').closest('p')).toBeNull()
    expect(screen.getByText('Failed').closest('p')).toBeNull()
    expect(screen.getByText('Gateway unavailable')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'View' })).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: 'View' }))
    expect(screen.getByRole('dialog', { name: 'Agent proposals' })).toBeInTheDocument()
    expect(screen.getByText('Edit note')).toBeInTheDocument()
  })

  it('reloads the list after a proposal is decided in the dialog', async () => {
    mocks.listProposals.mockResolvedValueOnce([proposal()]).mockResolvedValueOnce([proposal({ status: 'applied' })])
    mocks.applyProposal.mockResolvedValue({ ...proposal(), status: 'applied' })
    const user = userEvent.setup()
    render(<AgentProposalsSettings />)

    await user.click(await screen.findByRole('button', { name: 'View' }))
    await user.click(screen.getByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.listProposals).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('Applied')).toBeInTheDocument()
  })

  it('lets the user reject an interrupted proposal once and reloads the list', async () => {
    const rejected = proposal({ status: 'rejected' })
    mocks.listProposals.mockResolvedValueOnce([proposal({ status: 'applying' })]).mockResolvedValueOnce([rejected])
    let finish!: (result: Proposal) => void
    mocks.rejectProposal.mockReturnValueOnce(
      new Promise<Proposal>((resolve) => {
        finish = resolve
      }),
    )
    const user = userEvent.setup()
    render(<AgentProposalsSettings />)

    expect(await screen.findByText('Applying')).toBeInTheDocument()
    expect(screen.getByText('Execution may have been interrupted. Check the content first.')).toBeInTheDocument()
    const reject = screen.getByRole('button', { name: 'Reject' })
    await user.click(reject)
    expect(reject).toBeDisabled()
    await user.click(reject)
    expect(mocks.rejectProposal).toHaveBeenCalledTimes(1)
    expect(mocks.rejectProposal).toHaveBeenCalledWith('proposal-1')
    await act(async () => finish(rejected))

    expect(await screen.findByText('Rejected')).toBeInTheDocument()
    expect(mocks.listProposals).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument()
  })

  it('explains in Chinese when the proposal is still running and allows another attempt', async () => {
    await i18n.changeLanguage('zh')
    mocks.listProposals.mockResolvedValueOnce([proposal({ status: 'applying' })])
    mocks.rejectProposal.mockRejectedValueOnce({ statusCode: 409 })
    const user = userEvent.setup()
    render(<AgentProposalsSettings />)

    expect(await screen.findByText('执行可能已中断，请先核对内容。')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '拒绝' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('提案仍在执行，请稍后再查看。')
    expect(screen.getByRole('button', { name: '拒绝' })).toBeEnabled()
  })

  it('shows the cause when rejecting an interrupted proposal fails', async () => {
    mocks.listProposals.mockResolvedValueOnce([proposal({ status: 'applying' })])
    mocks.rejectProposal.mockRejectedValueOnce({ statusCode: 503, message: 'Service offline' })
    const user = userEvent.setup()
    render(<AgentProposalsSettings />)

    await user.click(await screen.findByRole('button', { name: 'Reject' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reject the proposal. Service offline')
  })

  it('shows a load failure and retries', async () => {
    mocks.listProposals.mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValueOnce([proposal()])
    const user = userEvent.setup()
    render(<AgentProposalsSettings />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load proposals.')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Research assistant')).toBeInTheDocument()
  })

  it('shows an empty state and does not load while inactive', async () => {
    mocks.listProposals.mockResolvedValue([])
    const { rerender } = render(<AgentProposalsSettings active={false} />)
    await act(async () => {})
    expect(mocks.listProposals).not.toHaveBeenCalled()

    rerender(<AgentProposalsSettings active />)
    expect(await screen.findByText('No proposals yet.')).toBeInTheDocument()
  })
})
