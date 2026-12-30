import type { ApiClient } from './client'
import type { AgentNoteWrites, CheckpointGroupUndo, Proposal, ProposalStatus } from './types'

export function registerProposalsApi(api: ApiClient) {
  return {
    listAgentNoteWrites(since?: string): Promise<AgentNoteWrites> {
      const query = since ? `?since=${encodeURIComponent(since)}` : ''
      return api.get(`/checkpoints/agent-note-writes${query}`)
    },

    undoCheckpointGroup(groupId: string): Promise<CheckpointGroupUndo> {
      return api.post(`/checkpoints/groups/${encodeURIComponent(groupId)}/undo`)
    },

    listProposals(status?: ProposalStatus): Promise<Proposal[]> {
      return api.get(status ? `/proposals?status=${encodeURIComponent(status)}` : '/proposals')
    },

    applyProposal(id: string): Promise<Proposal> {
      return api.post(`/proposals/${encodeURIComponent(id)}/apply`)
    },

    rejectProposal(id: string): Promise<Proposal> {
      return api.post(`/proposals/${encodeURIComponent(id)}/reject`)
    },
  }
}
