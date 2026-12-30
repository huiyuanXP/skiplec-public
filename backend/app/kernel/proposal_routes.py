"""Only a signed-in user can decide a proposal, so apply and reject stay outside the Agent Operation registry."""

from fastapi import APIRouter, Depends

from app.auth.dependencies import CurrentUser, get_current_user
from app.kernel.proposals import Proposal, ProposalStatus, apply_proposal, list_proposals, reject_proposal

router = APIRouter()


@router.get("")
def proposals(status: ProposalStatus | None = None, current_user: CurrentUser = Depends(get_current_user)) -> list[Proposal]:
    return list_proposals(current_user, status)


@router.post("/{proposal_id}/apply")
def apply(proposal_id: str, current_user: CurrentUser = Depends(get_current_user)) -> Proposal:
    return apply_proposal(current_user, proposal_id)


@router.post("/{proposal_id}/reject")
def reject(proposal_id: str, current_user: CurrentUser = Depends(get_current_user)) -> Proposal:
    return reject_proposal(current_user, proposal_id)
