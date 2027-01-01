"""Metered, single-reply model calls for plugin purposes."""

import json
from typing import Any, Literal

import jsonschema
from pydantic import BaseModel, Field
from referencing import Registry
from referencing.exceptions import Unresolvable

from app.document_parsing.task_service import task_manager
from app.gateway.errors import UpstreamError, find_upstream_rejection
from app.kernel import operations as ops
from app.kernel import plugin_registry
from app.learning.model_call import MODEL_TIMEOUT_SECONDS, ModelReplyError, complete, parse_json_object, purpose_model
from app.llm.purpose_registry import PurposeDefinition, get_purpose


class Message(ops.OperationInput):
    role: Literal["system", "user", "assistant"]
    content: str


class ModelRequest(ops.OperationInput):
    purpose: str
    messages: list[Message] = Field(min_length=1, max_length=200)
    model: str | None = Field(default=None, min_length=1)
    provider: str | None = None


class InvokeModel(ModelRequest):
    max_tokens: int = Field(default=8192, gt=0, le=65536)
    output_schema: dict[str, Any] | None = None
    timeout_seconds: float = Field(default=MODEL_TIMEOUT_SECONDS, gt=0, le=900)
    task_id: str | None = Field(default=None, min_length=1)


class ModelReply(BaseModel):
    text: str
    data: dict[str, Any] | None
    model: str
    provider: str
    prompt_tokens: int
    completion_tokens: int


def plugin_purpose(request: ModelRequest, caller: ops.OperationCaller) -> PurposeDefinition:
    definition = get_purpose(request.purpose)
    if definition is None or definition.plugin != caller.plugin_id:
        raise ops.OperationError("forbidden", 403, "The purpose must belong to the calling plugin")
    # Approved proposals re-enter here with the user's scopes and no live plugin grant.
    if "*" in caller.scopes and not plugin_registry.enabled(caller.user.clerk_user_id, definition.plugin):
        raise ops.OperationError("plugin_disabled", 403, "Plugin is disabled")
    return definition


@ops.operation(
    "model.invoke",
    description="Generate one reply for a plugin purpose and optionally validate its JSON object.",
    input=InvokeModel,
    output=ModelReply,
    scope="models:invoke",
    side_effect="write",
    idempotent=False,
    undo="none",
    mode="sync",
    plugin_only=True,
    resolve=plugin_purpose,
)
def invoke_model(request: InvokeModel, call: ops.OperationCall) -> ModelReply:
    user = call.caller.user
    if request.task_id is not None:
        task = task_manager.get_task(request.task_id, strict=True)
        if task is None or task.clerk_user_id != user.clerk_user_id:
            raise ops.not_found("Task not found")

    messages = [message.model_dump() for message in request.messages]
    schema = request.output_schema
    if schema is not None:
        try:
            jsonschema.Draft202012Validator.check_schema(schema)
        except jsonschema.SchemaError as exc:
            raise ops.OperationError("invalid_input", 422, f"Invalid output schema: {exc.message}") from exc
        instruction = "Return only a JSON object matching this JSON Schema:\n" + json.dumps(schema, ensure_ascii=False)
        messages.insert(0, {"role": "system", "content": instruction})

    choice = purpose_model(user, request.purpose, request.model, request.provider)
    try:
        text, usage = complete(
            choice,
            messages,
            purpose=request.purpose,
            plugin=call.target.plugin,
            task_id=request.task_id,
            max_tokens=request.max_tokens,
            timeout=request.timeout_seconds,
        )
        data = None
        if schema is not None:
            data = parse_json_object(text)
            # Schema references must resolve locally, without fetching external resources.
            jsonschema.Draft202012Validator(schema, registry=Registry()).validate(data)
    except UpstreamError as exc:
        rejection = find_upstream_rejection(exc)
        if rejection and rejection.upstream_error_kind:
            raise ops.OperationError(rejection.upstream_error_kind, rejection.status_code, rejection.message) from exc
        raise
    except ModelReplyError as exc:
        raise ops.OperationError("model_reply_invalid", 502, str(exc)) from exc
    except jsonschema.ValidationError as exc:
        raise ops.OperationError("model_reply_invalid", 502, f"{exc.json_path}: {exc.message}") from exc
    except Unresolvable as exc:
        raise ops.OperationError("invalid_input", 422, f"Unknown output schema reference: {exc}") from exc
    return ModelReply(
        text=text,
        data=data,
        model=choice.model,
        provider=choice.provider_id,
        prompt_tokens=usage.prompt_tokens,
        completion_tokens=usage.output_tokens,
    )
