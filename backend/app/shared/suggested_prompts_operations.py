"""Account-scoped Chat suggested prompts."""

from app.kernel import operations as ops
from app.shared.suggested_prompts import SaveSuggestedPrompts, SuggestedPromptsResponse, suggested_prompts


class GetSuggestedPrompts(ops.OperationInput):
    pass


@ops.operation(
    "settings.get_suggested_prompts",
    description="Read your Chat suggested prompts and the base_version for the next save.",
    input=GetSuggestedPrompts,
    output=SuggestedPromptsResponse,
    scope="settings:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=ops.own_account,
)
def get_suggested_prompts(request: GetSuggestedPrompts, call: ops.OperationCall) -> SuggestedPromptsResponse:
    return suggested_prompts(call.target.username)


@ops.operation(
    "settings.save_suggested_prompts",
    description="Replace your Chat suggested prompts using the base_version from settings.get_suggested_prompts.",
    input=SaveSuggestedPrompts,
    output=SuggestedPromptsResponse,
    scope="settings:write",
    side_effect="write",
    idempotent=False,
    undo="none",
    mode="sync",
    resolve=ops.own_account,
)
def save_suggested_prompts(request: SaveSuggestedPrompts, call: ops.OperationCall) -> SuggestedPromptsResponse:
    return suggested_prompts(call.target.username, request)
