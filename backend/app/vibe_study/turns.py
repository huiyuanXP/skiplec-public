"""Run Vibe Study on the Agent session runtime and save completed answers in the learner's files."""

from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, datetime
from typing import Any

from fastapi import HTTPException
from pydantic import TypeAdapter

from app.agent_sessions.kinds import TurnOutcome, TurnPlan, TurnRejected, provider_rejection
from app.agent_sessions.store import Turn
from app.auth.dependencies import CurrentUser, current_user_for_id
from app.chat.attachments import model_accepts_images
from app.chat.pi_agent.context_tool import CurrentDocumentNotFoundError, read_current_document_context
from app.chat.pi_agent.document_operations import _document_workspace
from app.chat.pi_agent.schemas import CurrentDocumentContextRequest, CurrentDocumentScope
from app.chat.turn_prompt import document_tools, system_guidance
from app.gateway.billing import CallAttribution, negative_balance
from app.gateway.capabilities import Capability
from app.gateway.vendors import minimal_reasoning_effort
from app.kernel.operations import OperationCaller
from app.learning.knowledge_backend import get_knowledge_service
from app.learning.model_call import ModelReplyError
from app.llm import profile_service
from app.llm.agent_provider_registry import require_agent_model
from app.llm.base_service import reasoning_effort_for
from app.llm.endpoint_config_service import get_endpoint_config
from app.llm.model_source import agent_provider_id, agent_source
from app.notes.trash import ensure_live_note
from app.shared.agents_bridge import run_vibe_study
from app.shared.logger import get_logger
from app.vibe_study import retell, retell_judge
from app.vibe_study.artifacts import VibeArtifacts
from app.vibe_study.branches import note_text, open_tree, owned_point
from app.vibe_study.explanations import store_explanation
from app.vibe_study.schemas import (
    BranchInput,
    CardAnswer,
    ExplainInput,
    ExplanationBody,
    FollowInput,
    RetellInput,
    StudyInput,
    StudyTurnRequest,
)

logger = get_logger(__name__)
KIND = "vibe_study"
_INPUT: TypeAdapter[StudyInput] = TypeAdapter(StudyInput)
_FORMAT_MESSAGES = {
    "explanation": "The explanation did not match the requested format. Try again or pick another model.",
    "branch": "The reply did not match the requested answer format. Try again or pick another model.",
}
_TRUNCATED_MESSAGES = {
    "explanation": "The explanation hit the output limit before a usable result was written. Retry or pick another model.",
    "branch": "The answer hit the output limit before a usable result was written. Retry or pick another model.",
}


def request_payload(task_id: str, body: StudyTurnRequest) -> dict[str, Any]:
    return {"task_id": task_id, **body.model_dump(mode="json", exclude={"turn_id"})}


def study_input(turn: Turn) -> StudyInput:
    return _INPUT.validate_python(turn.request["input"])


def _read_note(user: CurrentUser, scope: CurrentDocumentScope) -> tuple[dict[str, Any], str | None]:
    parts = []
    offset = 0
    digest = None
    while True:
        page = read_current_document_context(
            username=user.username,
            clerk_user_id=user.clerk_user_id,
            request=CurrentDocumentContextRequest(
                resource_scope=scope, sources=["markdown"], max_chars=15_000, offset=offset
            ),
        )
        # An edit between pages must still mark the explanation stale.
        if offset == 0:
            digest = page.note_sha256
        parts.append(page.content)
        next_offset = page.next_offset if page.truncated else None
        if next_offset is None or next_offset >= 60_000:
            break
        if next_offset <= offset:
            next_offset = offset + max(len(page.content), 1)
            break
        offset = next_offset
    return {"text": "".join(parts), "complete": next_offset is None, "next_offset": next_offset}, digest


def _branch_request(user: CurrentUser, task_id: str, item: BranchInput | FollowInput) -> dict[str, Any]:
    uid = user.clerk_user_id
    point = owned_point(uid, get_knowledge_service(), item.point_id) if item.point_id else None
    term = point.term if point else retell._note_title(user.username, task_id)
    with open_tree(user.username, uid, "point" if point else "note", point.id if point else task_id) as tree:
        thread = tree.thread_for(item)
        request = {"term": term, "thread": thread, "question": item.question}
        if isinstance(item, FollowInput):
            card = next(node for node in tree.visible if node.id == item.card_id)
            return {**request, "anchor": card.anchor_text}
        return {**request, "anchor": item.anchor.text, "source": item.anchor.source, "reference": item.anchor.reference}


def _profile_mode(profile: Any, agent: Any) -> str | None:
    if agent is None or profile is None or not profile.mode:
        return None
    if profile.mode not in {option.id for option in agent.modes}:
        return None
    return profile.mode


def _system_with_profile_prompt(system: str, profile: Any) -> str:
    prefix = (profile.system_prompt if profile is not None else "").strip()
    return f"{prefix}\n\n{system}" if prefix else system


def _retell_plan(
    user: CurrentUser,
    task_id: str,
    item: RetellInput,
    model: str,
    endpoint_id: str | None,
    *,
    effort: str | None,
    mode: str | None,
) -> TurnPlan:
    artifacts = VibeArtifacts(user.username)
    subject = retell.resolve_subject(user, artifacts, get_knowledge_service(), task_id, item.target)
    if subject is None:
        raise TurnRejected("The content being retold changed or was removed")
    stem = subject.stem(item.mode, item.language)
    # Verify history is readable before paying for a judgement.
    retell._read_history(artifacts, task_id)
    system, message = retell.retell_messages(subject, stem, item)
    return TurnPlan(
        system=system["content"],
        messages=[message],
        endpoint_id=endpoint_id,
        model=model,
        accepts_images=False,
        max_tokens=retell_judge.MAX_OUTPUT_TOKENS,
        temperature=0.3,
        max_turns=1,
        max_tool_result_chars=20_000,
        max_context_chars=360_000,
        attribution=CallAttribution(KIND, plugin="vibe-study", task_id=task_id),
        effort=effort,
        mode=mode,
        context={"subject": subject, "stem": stem},
    )


def store_output(turn: Turn, output: dict[str, Any]) -> dict[str, Any]:
    """Apply the same idempotent write at completion and when retrying a persisted answer."""
    uid = turn.clerk_user_id
    user = current_user_for_id(uid)
    if user is None:
        raise HTTPException(status_code=404, detail="Account unavailable")
    task_id = turn.request["task_id"]
    item = study_input(turn)
    if isinstance(item, ExplainInput):
        store_explanation(user.username, uid, task_id, ExplanationBody.model_validate(output))
    elif isinstance(item, RetellInput):
        if output.get("recording") is not None:
            return output
        assert turn.result is not None
        draft = retell.RetellDraft.model_validate(turn.result["meta"]["draft"])
        saved = retell.store_retell(user, VibeArtifacts(user.username), get_knowledge_service(), task_id, draft)
        return saved.model_dump(mode="json")
    else:
        reply = CardAnswer(
            id=item.reply_id, model=turn.request["model"], created_at=datetime.now(UTC).isoformat(), **output
        )
        point = owned_point(uid, get_knowledge_service(), item.point_id) if item.point_id else None
        with open_tree(user.username, uid, "point" if point else "note", point.id if point else task_id) as tree:
            ensure_live_note(uid, task_id)
            if point:
                note_text(user.username, task_id)
            tree.add_reply(item, reply)
    return output


def save_failure(error: Exception) -> str | None:
    if isinstance(error, HTTPException):
        if error.status_code in (401, 403, 404, 410):
            return None
        if isinstance(error.detail, str) and error.detail:
            return error.detail
    logger.error(
        "Vibe Study result save failed",
        extra={"event_domain": KIND, "event_action": "save", "fields": {"error_type": type(error).__name__}},
    )
    return "Save failed"


class VibeStudyTurnKind:
    name = KIND

    def prepare(self, turn: Turn) -> TurnPlan:
        uid = turn.clerk_user_id
        balance = negative_balance(uid)
        if balance is not None:
            raise TurnRejected(f"余额不足，当前余额 {balance} tokens", error_kind="insufficient_tokens")
        user = current_user_for_id(uid)
        if user is None:
            raise TurnRejected("Account unavailable")
        request = turn.request
        scope = CurrentDocumentScope.model_validate(request["scope"])
        workspace = _document_workspace(scope, OperationCaller.session(user))
        if not workspace:
            raise TurnRejected("Current document not found")
        model, provider = request["model"], request.get("provider")
        agent = None
        if provider and agent_provider_id(provider) is not None:
            agent = require_agent_model(uid, provider, model, needs=Capability.SESSION)
            endpoint_id = agent_source(agent.provider_id)
            base_url = ""
        else:
            config = get_endpoint_config(uid, provider, model)
            endpoint_id = config.endpoint_id
            base_url = config.base_url
        item = study_input(turn)
        task_id = request["task_id"]
        profile = profile_service.session_profile(uid, KIND, endpoint_id, model)
        mode = _profile_mode(profile, agent)
        if isinstance(item, RetellInput):
            effort = (
                request.get("thinking") or None
                if agent is not None
                else reasoning_effort_for(model, "low")
            )
            return _retell_plan(
                user, task_id, item, model, endpoint_id, effort=effort, mode=mode
            )

        note, digest = _read_note(user, scope)
        guidance = system_guidance(scope)
        if isinstance(item, ExplainInput):
            prompt = run_vibe_study({"op": "explain_prompt", "guidance": guidance, "note": note})
        else:
            prompt = run_vibe_study(
                {
                    "op": "branch_prompt",
                    "guidance": guidance,
                    "note_text": note["text"],
                    "request": _branch_request(user, task_id, item),
                }
            )
        if agent is not None:
            effort = request.get("thinking") or None
        else:
            effort = request.get("thinking") or minimal_reasoning_effort(base_url, model)
        accepts_images = model_accepts_images(model) and (
            agent is None or agent.capabilities.images
        )
        return TurnPlan(
            system=_system_with_profile_prompt(prompt["system"], profile),
            messages=[{"role": "user", "content": prompt["message"]}],
            endpoint_id=endpoint_id,
            model=model,
            accepts_images=accepts_images,
            max_tokens=32768 if isinstance(item, ExplainInput) or effort in {"high", "xhigh", "max"} else 16384,
            temperature=0.7,
            max_turns=12,
            max_tool_result_chars=20_000,
            max_context_chars=360_000,
            attribution=CallAttribution(KIND, plugin="vibe-study"),
            effort=effort,
            mode=mode,
            tools=document_tools(scope),
            workspaces=frozenset({workspace}),
            context={"note": note, "digest": digest, "rewritten": False},
        )

    def failure(self, error: Exception) -> TurnRejected | None:
        if isinstance(error, HTTPException) and isinstance(error.detail, str):
            return TurnRejected(error.detail)
        if isinstance(error, CurrentDocumentNotFoundError):
            return TurnRejected("Current document not found")
        return provider_rejection(error)

    def finish(
        self, turn: Turn, plan: TurnPlan, outcome: TurnOutcome, live: Callable[[], bool]
    ) -> TurnOutcome | TurnPlan:
        if outcome.status != "completed":
            return outcome
        item = study_input(turn)
        meta = outcome.meta.copy()
        if isinstance(item, RetellInput):
            try:
                draft = retell.draft_retell(
                    plan.context["subject"], plan.context["stem"], item, outcome.content, entry_id=turn.id
                )
            except ModelReplyError:
                return replace(
                    outcome, status="failed", error="The model could not judge this. Try again or pick another model."
                )
            meta["draft"] = draft.model_dump(mode="json")
            output = {"entry": meta["draft"]["entry"], "recording": None}
        else:
            op = "explanation" if isinstance(item, ExplainInput) else "branch"
            payload = {"op": op, "text": outcome.content, "truncated": outcome.output_truncated}
            if op == "explanation":
                payload["model"] = plan.model
            parsed = run_vibe_study(payload)
            if "too_many_steps" in parsed and not plan.context["rewritten"]:
                prompt = run_vibe_study(
                    {
                        "op": "rewrite_prompt",
                        "previous": outcome.content,
                        "steps": parsed["too_many_steps"],
                        "note": plan.context["note"],
                    }
                )
                return replace(
                    plan,
                    messages=[{"role": "user", "content": prompt["message"]}],
                    context={**plan.context, "rewritten": True},
                )
            if "body" not in parsed:
                messages = _TRUNCATED_MESSAGES if parsed.get("failure") == "truncated" else _FORMAT_MESSAGES
                return replace(outcome, status="failed", error=messages[op])
            output = parsed["body"]
            if op == "explanation":
                output.update(note_sha256=plan.context["digest"], generation_id=turn.id)

        meta["output"] = output
        if live():
            try:
                meta["output"] = store_output(replace(turn, result={"meta": meta}), output)
            except Exception as exc:
                reason = save_failure(exc)
                if reason is None:
                    rejection = self.failure(exc)
                    return replace(outcome, status="failed", error=str(rejection or exc))
                return replace(outcome, meta=meta, save_error=reason)
            meta.pop("draft", None)
        return replace(outcome, meta=meta)

    def save(self, tx: Any, turn: Turn, outcome: TurnOutcome) -> None:
        # File writes happen in finish so their retry state is part of the settlement itself.
        pass
