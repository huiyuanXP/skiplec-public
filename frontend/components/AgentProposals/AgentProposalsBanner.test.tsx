import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { initReactI18next } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocaleI18n } from '@/test/localeI18n'
import { NotificationContainer, NotificationProvider } from '@/components/NotificationSystem'
import { setAccountSession } from '@/lib/accountSession'
import type { Proposal } from '@/services/api'
import { AgentProposalsBanner } from './AgentProposalsBanner'
import { PROPOSAL_POLL_INTERVAL_MS } from './proposalPresentation'

const i18n = createLocaleI18n('en', initReactI18next)

const mocks = vi.hoisted(() => ({
  listProposals: vi.fn(),
  listAgentNoteWrites: vi.fn(),
  applyProposal: vi.fn(),
  rejectProposal: vi.fn(),
}))

vi.mock('@/services/api', () => ({
  apiService: {
    listAgentNoteWrites: mocks.listAgentNoteWrites,
    listProposals: (...args: unknown[]) => mocks.listProposals(...args),
    applyProposal: (...args: unknown[]) => mocks.applyProposal(...args),
    rejectProposal: (...args: unknown[]) => mocks.rejectProposal(...args),
  },
}))

function renderBanner() {
  return render(
    <NotificationProvider>
      <AgentProposalsBanner />
      <NotificationContainer />
    </NotificationProvider>,
  )
}

let visibility: DocumentVisibilityState = 'visible'

function setVisibility(next: DocumentVisibilityState, dispatch = true): void {
  visibility = next
  if (dispatch) document.dispatchEvent(new Event('visibilitychange'))
}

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

async function flush(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
}

describe('AgentProposalsBanner', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
    vi.clearAllMocks()
    setAccountSession('reader')
    localStorage.clear()
    mocks.listAgentNoteWrites.mockResolvedValue({ writes: [], checked_at: '2026-12-20T10:00:00Z' })
    visibility = 'visible'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  })

  afterEach(() => {
    vi.useRealTimers()
    setAccountSession(null)
    delete (document as unknown as { visibilityState?: DocumentVisibilityState }).visibilityState
  })

  it('keeps the banner working when the write check fails', async () => {
    mocks.listAgentNoteWrites.mockRejectedValueOnce(new Error('Failed to fetch'))
    mocks.listProposals.mockResolvedValue([proposal()])
    renderBanner()

    expect(await screen.findByText('External agents have 1 change awaiting confirmation')).toBeInTheDocument()
    expect(mocks.listAgentNoteWrites).toHaveBeenCalledTimes(1)
  })

  it('shows an actionable notice while proposal checks fail', async () => {
    mocks.listProposals.mockRejectedValue(new Error('Failed to fetch'))
    await act(async () => {
      renderBanner()
    })
    mocks.listAgentNoteWrites.mockResolvedValue({
      checked_at: '2026-12-20T10:01:00Z',
      writes: [
        {
          group_id: 'g',
          task_id: 't',
          title: null,
          writer_label: null,
          created_at: '2026-12-20T10:00:30Z',
          undoable: true,
        },
      ],
    })
    window.dispatchEvent(new Event('focus'))
    expect(await screen.findByText('External agent updated “Untitled note”')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument()
  })

  it('stays hidden when there are no pending proposals', async () => {
    mocks.listProposals.mockResolvedValue([])
    const { container } = renderBanner()

    await waitFor(() => expect(mocks.listProposals).toHaveBeenCalledWith('pending'))
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the count and opens the review dialog', async () => {
    mocks.listProposals.mockResolvedValue([proposal(), proposal({ id: 'proposal-2' })])
    const user = userEvent.setup()
    renderBanner()

    expect(await screen.findByText('External agents have 2 changes awaiting confirmation')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'View' }))
    expect(screen.getByRole('dialog', { name: 'Agent proposals' })).toBeInTheDocument()
  })

  it('stays silent when a check fails and tries again on the next poll', async () => {
    vi.useFakeTimers()
    mocks.listProposals.mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValueOnce([proposal()])
    renderBanner()

    await flush()
    expect(mocks.listProposals).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PROPOSAL_POLL_INTERVAL_MS)
    })
    await flush()
    expect(mocks.listProposals).toHaveBeenCalledTimes(2)
    expect(mocks.listAgentNoteWrites).toHaveBeenCalledTimes(2)
    expect(screen.getByText('External agents have 1 change awaiting confirmation')).toBeInTheDocument()
  })

  it('polls every minute while visible and checks immediately on focus', async () => {
    vi.useFakeTimers()
    mocks.listProposals.mockResolvedValue([])
    renderBanner()
    await flush()
    expect(mocks.listProposals).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PROPOSAL_POLL_INTERVAL_MS)
    })
    expect(mocks.listProposals).toHaveBeenCalledTimes(2)

    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await flush()
    expect(mocks.listProposals).toHaveBeenCalledTimes(3)
    expect(mocks.listAgentNoteWrites).toHaveBeenCalledTimes(3)
  })

  it('stops polling while the page is hidden and checks immediately when it becomes visible', async () => {
    vi.useFakeTimers()
    setVisibility('hidden', false)
    mocks.listProposals.mockResolvedValue([])
    renderBanner()
    await flush()
    expect(mocks.listProposals).not.toHaveBeenCalled()
    expect(mocks.listAgentNoteWrites).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PROPOSAL_POLL_INTERVAL_MS * 3)
    })
    expect(mocks.listProposals).not.toHaveBeenCalled()
    expect(mocks.listAgentNoteWrites).not.toHaveBeenCalled()

    act(() => setVisibility('visible'))
    await flush()
    expect(mocks.listProposals).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PROPOSAL_POLL_INTERVAL_MS)
    })
    expect(mocks.listProposals).toHaveBeenCalledTimes(2)

    act(() => setVisibility('hidden'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PROPOSAL_POLL_INTERVAL_MS * 2)
    })
    expect(mocks.listProposals).toHaveBeenCalledTimes(2)
    expect(mocks.listAgentNoteWrites).toHaveBeenCalledTimes(2)
  })

  it('refreshes and closes the stale proposal when another tab handled it', async () => {
    mocks.listProposals.mockResolvedValueOnce([proposal()]).mockResolvedValueOnce([])
    mocks.applyProposal.mockRejectedValue({ statusCode: 409 })
    const user = userEvent.setup()
    renderBanner()

    await user.click(await screen.findByRole('button', { name: 'View' }))
    await user.click(screen.getByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.listProposals).toHaveBeenCalledTimes(2))
    expect(mocks.listAgentNoteWrites).toHaveBeenCalledTimes(2)
    expect(await screen.findByText('No pending proposals.')).toBeInTheDocument()
  })
})
