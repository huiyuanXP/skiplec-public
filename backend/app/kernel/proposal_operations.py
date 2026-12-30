"""Read an agent's own proposals, or all proposals for the user's session."""

from functools import partial

from pydantic import BaseModel, Field

from app.kernel import operations as ops
from app.kernel.proposals import Proposal, ProposalStatus, get_proposal, list_proposals

_proposal_read = partial(
    ops.operation, scope="proposals:read", side_effect="read", idempotent=True, undo="none", mode="sync",
    resolve=ops.own_account,
)


class ListProposals(ops.OperationInput):
    status: ProposalStatus | None = None
    limit: int = Field(default=50, ge=1, le=200)


class ProposalList(BaseModel):
    proposals: list[Proposal]


class GetProposal(ops.OperationInput):
    proposal_id: str


def _visible(item: Proposal, caller: ops.OperationCaller) -> bool:
    return item.by_writer(caller) or caller == ops.OperationCaller.session(caller.user)


@_proposal_read(
    "proposal.list", input=ListProposals, output=ProposalList,
    description="List your proposals newest first, optionally filtered by status.",
)
def list_visible(request: ListProposals, call: ops.OperationCall) -> ProposalList:
    items = list_proposals(call.target, request.status)
    return ProposalList(proposals=[item for item in items if _visible(item, call.caller)][: request.limit])


@_proposal_read(
    "proposal.get", input=GetProposal, output=Proposal,
    description="Check the user decision and execution result of your proposal by proposal_id.",
)
def get_visible(request: GetProposal, call: ops.OperationCall) -> Proposal:
    item = get_proposal(call.target, request.proposal_id)
    if not _visible(item, call.caller):
        raise ops.not_found("Proposal not found")
    return item
