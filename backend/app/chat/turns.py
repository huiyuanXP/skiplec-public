"""Chat input assembly, completion and transactional projection to the message tree."""

import base64
from collections.abc import Callable, Sequence
from dataclasses import replace
from typing import Any

from app.agent_sessions.kinds import TurnOutcome, TurnPlan, TurnRejected, provider_rejection
from app.agent_sessions.store import Turn, transaction
from app.auth.dependencies import current_user_for_id
from app.chat import routes
from app.chat.attachments import (
    IMAGE_REJECTION_MESSAGE,
    AttachmentNotFoundError,
    AttachmentValidationError,
    LoadedAttachment,
    is_image_rejection_failure,
    load_attachment,
    model_accepts_images,
    validate_attachment_totals,
)
from app.chat.citations import apply_citation_markers
from app.chat.instructions import compose_chat_system_prompt, effective_chat_instruction
from app.chat.pi_agent.document_operations import _document_workspace
from app.chat.pi_agent.schemas import CurrentDocumentScope
from app.chat.schemas import ChatAttachmentRef, ChatSourceScope
from app.chat.scope import (
    SCOPE_CONTEXT_BUDGET_CHARS,
    ScopeAccessError,
    ScopeResolution,
    build_scope_context,
    validate_source_scope,
)
from app.chat.service import conversation_service
from app.chat.turn_prompt import document_tools, history_messages, history_prompt, system_guidance, user_prompt
from app.gateway.billing import CallAttribution, negative_balance
from app.gateway.capabilities import Capability
from app.kernel.operations import OperationCaller
from app.llm.agent_provider_registry import require_agent_model
from app.llm.model_source import agent_provider_id, agent_source
from app.llm.profile_service import session_profile
from app.persistence import chat
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler

logger = get_logger(__name__)
MAX_PRIOR_ATTACHMENTS = 20


def _load_prior_attachments(
    username: str,
    refs: Sequence[ChatAttachmentRef],
    current_ids: set[str],
    *,
    budget_chars: int = SCOPE_CONTEXT_BUDGET_CHARS,
    max_attachments: int = MAX_PRIOR_ATTACHMENTS,
) -> tuple[list[LoadedAttachment], bool]:
    """Load earlier text/PDF attachments newest-first up to the count and context budget bounds."""
    loaded: list[LoadedAttachment] = []
    seen = set(current_ids)
    used_chars = 0
    checked = 0
    truncated = False
    for ref in refs:
        if ref.id in seen:
            continue
        seen.add(ref.id)
        if checked >= max_attachments:
            truncated = True
            break
        checked += 1
        if ref.kind == "image":
            continue
        if used_chars >= budget_chars:
            truncated = True
            break
        try:
            entry = load_attachment(username, ref.id)
        except AttachmentNotFoundError:
            truncated = True
            continue
        if entry.kind == "image":
            continue
        loaded.append(entry)
        used_chars += len(entry.text or "")
    return loaded, truncated


def _image_notes(
    attachments: Sequence[LoadedAttachment],
    model: str,
    vision: bool,
    readable_image_ids: set[str],
) -> list[str]:
    images = [loaded for loaded in attachments if loaded.kind == "image"]
    if not images:
        return []
    if not vision:
        names = ", ".join(loaded.name for loaded in images)
        return [f"[Image attachments not sent because model {model} does not accept images: {names}]"]
    unread = [loaded.name for loaded in images if loaded.id not in readable_image_ids]
    if unread:
        return [f"[Image attachments could not be read: {', '.join(unread)}]"]
    return []


def _attachment_refs(message: Any) -> list[ChatAttachmentRef]:
    refs = (message.extra_metadata or {}).get("attachments") or []
    return [ChatAttachmentRef.model_validate(item) for item in refs]


def _images(current: list[LoadedAttachment], model: str, vision: bool) -> tuple[list[dict], list[str], set[str]]:
    images = []
    readable = set()
    if vision:
        for item in current:
            if item.kind == "image":
                data = UniversalFileHandler.read_bytes(item.path, strict=True)
                if data is not None:
                    images.append({"data": base64.b64encode(data).decode("ascii"), "mime_type": item.mime_type})
                    readable.add(item.id)
    return images, _image_notes(current, model, vision, readable), readable


def _prepare(turn: Turn) -> TurnPlan:
    request = turn.request
    uid = turn.clerk_user_id
    balance = negative_balance(uid)
    if balance is not None:
        raise TurnRejected(f"余额不足，当前余额 {balance} tokens", error_kind="insufficient_tokens")
    user = current_user_for_id(uid)
    if user is None or not turn.conversation_id:
        raise TurnRejected("Account unavailable")
    branch = conversation_service.get_branch_messages(turn.conversation_id, uid, request["parent_id"])
    if not branch or branch[-1].role != "user":
        raise TurnRejected("Question not found")
    question = branch.pop()
    history = history_messages(branch)
    scope = CurrentDocumentScope.model_validate(request["document_scope"]) if request.get("document_scope") else None
    resolution = ScopeResolution()
    workspaces: frozenset[str] = frozenset()
    if scope:
        workspace = _document_workspace(scope, OperationCaller.session(user))
        if not workspace:
            raise TurnRejected("Current document not found")
        workspaces = frozenset({workspace})
    elif request.get("resource_scope"):
        resolution = validate_source_scope(
            user,
            ChatSourceScope.model_validate(request["resource_scope"]),
            query=f"{question.content}\n{question.quoted_text or ''}",
        )

    current = [
        load_attachment(user.username, key) for key in dict.fromkeys(ref.id for ref in _attachment_refs(question))
    ]
    validate_attachment_totals(current)
    attachments = [item.attachment.model_dump() for item in current]
    if current and attachments != (question.extra_metadata or {}).get("attachments"):
        with transaction() as tx:
            chat.record_turn_attachments(tx, turn.conversation_id, uid, question.id, attachments)
    prior, truncated = _load_prior_attachments(
        user.username,
        [ref for msg in reversed(history) if msg.role == "user" for ref in _attachment_refs(msg)],
        {item.id for item in current},
        budget_chars=SCOPE_CONTEXT_BUDGET_CHARS,
    )
    model = request["model"]
    source = request.get("provider")
    effort = request.get("thinking") or None
    # Thinking tokens share the output limit, so stronger levels get a larger cap.
    max_tokens = 32768 if effort in {"high", "xhigh", "max"} else 16384
    provider = (
        require_agent_model(uid, source or "", model, needs=Capability.SESSION)
        if agent_provider_id(source) is not None
        else None
    )
    mode = None
    session_id = None
    resume = None
    if provider is not None:
        endpoint_id = agent_source(provider.provider_id)
        profile = session_profile(uid, "chat", source or "", model)
        if profile is not None and profile.mode and any(
            option.id == profile.mode for option in provider.modes
        ):
            mode = profile.mode
        session_id = turn.id
        parent = branch[-1] if branch else None
        parent_meta = (parent.extra_metadata or {}) if parent is not None else {}
        session = parent_meta.get("agent_session")
        if (
            parent is not None
            and parent.role == "assistant"
            and parent_meta.get("status") not in ("stopped", "failed")
            and isinstance(session, dict)
            and agent_provider_id(session.get("source")) == provider.provider_id
            and isinstance(session.get("id"), str)
        ):
            resume = session["id"]
    else:
        endpoint_id = routes.gpt_handler.get_endpoint_config(uid, source, model).endpoint_id
        profile = session_profile(uid, "chat", endpoint_id, model)
    vision = model_accepts_images(model) and (provider is None or provider.capabilities.images)
    images, notes, readable = _images(current, model, vision)
    context = build_scope_context(
        username=user.username,
        notes=resolution.notes,
        courses=resolution.courses,
        attachments=[*current, *prior],
        user_message=question.content,
        quoted_context=question.quoted_text,
        budget_chars=SCOPE_CONTEXT_BUDGET_CHARS,
        image_attachment_ids=list(readable),
        truncated_course_ids=resolution.truncated_course_ids,
        pre_truncated=truncated,
    )
    instruction = effective_chat_instruction(
        uid,
        request_instruction=request.get("custom_instruction"),
        conversation_instruction=request.get("conversation_instruction"),
    )
    profile_prompt = profile.system_prompt if profile is not None else ""
    if profile_prompt.strip():
        instruction = "\n\n".join(part for part in (instruction.strip(), profile_prompt.strip()) if part)
    tools = document_tools(scope) if scope else []
    system = compose_chat_system_prompt(
        instruction,
        guidance=system_guidance(scope),
        has_sources=bool(tools or context.used_sources or (question.quoted_text or "").strip()),
    )
    parts = [user_prompt(question.content, question.quoted_text)]
    if context.summary:
        parts.append(f"[Selected sources context]:\n{context.summary}")
    messages: list[dict[str, Any]] = [history_prompt(msg) for msg in history]
    messages.append({"role": "user", "content": "\n\n".join([*parts, *notes]), "images": images})
    return TurnPlan(
        system=system,
        messages=messages,
        endpoint_id=endpoint_id,
        model=model,
        accepts_images=vision,
        max_tokens=max_tokens,
        temperature=0.7,
        max_turns=8,
        max_tool_result_chars=20000,
        max_context_chars=360000,
        attribution=CallAttribution("chat"),
        effort=effort,
        tools=tools,
        workspaces=workspaces,
        meta={"sources": [source.model_dump() for source in context.used_sources], "truncated": context.truncated},
        mode=mode,
        session_id=session_id,
        resume=resume,
    )


class ChatTurnKind:
    name = "chat"

    def prepare(self, turn: Turn) -> TurnPlan:
        try:
            return _prepare(turn)
        except (ScopeAccessError, AttachmentValidationError) as exc:
            raise TurnRejected(exc.detail) from exc

    def failure(self, error: Exception) -> TurnRejected | None:
        rejection = provider_rejection(error)
        if rejection is not None:
            return rejection
        if is_image_rejection_failure(error):
            return TurnRejected(IMAGE_REJECTION_MESSAGE)
        return None

    def finish(self, turn: Turn, plan: TurnPlan, outcome: TurnOutcome, live: Callable[[], bool]) -> TurnOutcome:
        document = turn.request.get("document_scope")
        if not document:
            outcome = replace(outcome, content=apply_citation_markers(outcome.content))
        question = turn.request.get("first_question")
        if not question or outcome.status != "completed" or not outcome.content or not live():
            return outcome
        if document or agent_provider_id(turn.request.get("provider")) is not None:
            title = routes._truncate_title(question, 40)
        else:
            try:
                title = routes._generate_title_with_fallback(
                    routes.title_context(turn.clerk_user_id, plan.endpoint_id, plan.model, live), question
                )
            except Exception:
                # The answer is complete even when the endpoint has since become unavailable.
                logger.warning("Chat title setup failed", exc_info=True)
                title = routes._truncate_title(question)
        return replace(outcome, meta={**outcome.meta, "title": title})

    def save(self, tx: Any, turn: Turn, outcome: TurnOutcome) -> None:
        request = turn.request
        metadata = {
            "steps": outcome.steps,
            "status": None if outcome.status == "completed" else outcome.status,
            "error": outcome.error,
            "error_kind": outcome.error_kind,
            "usage": outcome.usage,
            "sources": outcome.meta.get("sources"),
            "truncated": outcome.meta.get("truncated"),
            "output_truncated": outcome.output_truncated,
            "rewrite_of": request.get("rewrite_of"),
            "agent_session": outcome.meta.get("agent_session"),
        }
        assert turn.conversation_id
        chat.save_turn_reply(
            tx,
            conversation_id=turn.conversation_id,
            clerk_user_id=turn.clerk_user_id,
            message_id=turn.id,
            parent_id=request["parent_id"],
            model=request["model"],
            provider=request.get("provider"),
            content=outcome.content,
            metadata={key: value for key, value in metadata.items() if value is not None},
            title=outcome.meta.get("title"),
        )
