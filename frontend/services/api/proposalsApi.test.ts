import { describe, expect, it, vi } from 'vitest'
import { registerProposalsApi } from './proposalsApi'

function fakeClient() {
  return {
    get: vi.fn().mockResolvedValue([]),
    post: vi.fn().mockResolvedValue({}),
  }
}

describe('proposals API', () => {
  it('lists every proposal or filters pending ones', async () => {
    const client = fakeClient()
    const api = registerProposalsApi(client as never)

    await api.listProposals()
    await api.listProposals('pending')

    expect(client.get).toHaveBeenNthCalledWith(1, '/proposals')
    expect(client.get).toHaveBeenNthCalledWith(2, '/proposals?status=pending')
  })

  it('checks writes with the server cursor and undoes an encoded group', async () => {
    const client = fakeClient()
    const api = registerProposalsApi(client as never)

    await api.listAgentNoteWrites()
    await api.listAgentNoteWrites('2026-12-20T10:00:00+08:00')
    await api.undoCheckpointGroup('a/b')

    expect(client.get).toHaveBeenNthCalledWith(1, '/checkpoints/agent-note-writes')
    expect(client.get).toHaveBeenNthCalledWith(
      2,
      '/checkpoints/agent-note-writes?since=2026-12-20T10%3A00%3A00%2B08%3A00',
    )
    expect(client.post).toHaveBeenCalledWith('/checkpoints/groups/a%2Fb/undo')
  })

  it('applies and rejects proposals by encoded id', async () => {
    const client = fakeClient()
    const api = registerProposalsApi(client as never)

    await api.applyProposal('a/b')
    await api.rejectProposal('c/d')

    expect(client.post).toHaveBeenNthCalledWith(1, '/proposals/a%2Fb/apply')
    expect(client.post).toHaveBeenNthCalledWith(2, '/proposals/c%2Fd/reject')
  })
})
