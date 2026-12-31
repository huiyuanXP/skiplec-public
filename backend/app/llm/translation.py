"""Translate a piece of text with the user's model; callers store the result."""

import hashlib
import re
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from functools import partial

from fastapi import HTTPException

from app.gateway.errors import (
    AgentProviderError,
    EndpointNotConfiguredError,
    ModelNotPricedError,
    find_upstream_rejection,
)
from app.kernel.recipe_runner import (
    EMPTY,
    INTERRUPTED,
    Ask,
    CallFailed,
    NoReply,
    RecipeRun,
    ReplyRejected,
    SharedCall,
    SharedCheckpoint,
    StepFailed,
)
from app.kernel.recipes import Step
from app.llm.endpoint_config_service import BuiltinEndpointNotConfiguredError
from app.llm.formula_guard import FORMULA_PLACEHOLDER, protect
from app.llm.reply import MODEL_ERROR, REFUSED, TRUNCATED
from app.llm.translation_errors import RejectedReplyError, TranslationError
from app.shared.logger import get_logger

logger = get_logger(__name__)

# Source text may not carry <text> tags into the prompt; they travel as &lt;text> and are restored in the reply.
SOURCE_TEXT_TAG = re.compile(r"<(/?text)\b", re.IGNORECASE)
ESCAPED_TEXT_TAG = re.compile(r"&lt;(/?text)\b", re.IGNORECASE)
WRAPPING_TEXT_TAGS = re.compile(r"\A\s*<text>((?:(?!</?text>).)*)</text>\s*\Z", re.IGNORECASE | re.DOTALL)
TEXT_TAGS = re.compile(r"</?text>", re.IGNORECASE)
LEADING_TEXT_TAG = re.compile(r"\A\s*<text>", re.IGNORECASE)
TRAILING_TEXT_TAG = re.compile(r"</text>\s*\Z", re.IGNORECASE)

MAX_TRANSLATION_CHUNK_CHARS = 12000
# A fragment this short (a table cell, a heading, a name) never translates into a long passage;
# a much longer reply means the model answered the fragment instead of translating it.
SHORT_FRAGMENT_MAX_CHARS = 40
SHORT_FRAGMENT_REPLY_BASE_CHARS = 100
SHORT_FRAGMENT_REPLY_CHARS_PER_SOURCE_CHAR = 3

# Translation prompts are taken verbatim from bilingual_book_maker (commit
# d5bc8e8fe1df5e6ae4135891ff4c11ca611d7e72, MIT; see backend/THIRD_PARTY_NOTICES.md).
# Upstream supplies the system text and the Markdown rules below; the last
# system rule keeping formula placeholders unchanged is added by this project.
SYSTEM_PROMPT = (
    "You are a professional book translator. Translate given paragraphs into {language} and be faithful and fluent. "
    "Return translated {language} paragraphs only.\n"
    "- Never change the Markdown markup structure. Don't add or remove links. Do not change any URL.\n"
    "- Never touch or change the contents of code blocks even if they appear to have a bug.\n"
    "- Always preserve the original line breaks. Do not add or remove blank lines.\n"
    "- Placeholders such as ⟦F1⟧ stand for formulas. Keep every placeholder unchanged and use each exactly once; "
    "it may move with the word order."
)
USER_PROMPT = "Translate the following paragraphs into {language}. Text:"
# Language names follow upstream: zh-CN and en map to their English names, other values pass through.
LANGUAGE_NAMES = {"zh-CN": "Simplified Chinese", "en": "English"}


def _wrapped_source_text(text: str) -> str:
    return f"<text>\n{SOURCE_TEXT_TAG.sub(r'&lt;\1', text)}\n</text>"


def translation_messages(target_language: str, text: str) -> list[dict]:
    """Messages for one block of text."""
    language = LANGUAGE_NAMES.get(target_language, target_language)
    return [
        {"role": "system", "content": SYSTEM_PROMPT.format(language=language)},
        {
            "role": "user",
            "content": f"{USER_PROMPT.format(language=language)}\n\n{_wrapped_source_text(text)}",
        },
    ]


def source_hash_for_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def translate_step(
    *, inputs: tuple[str, ...], produces: str, plan: Callable[[RecipeRun], Sequence[SharedCall]]
) -> Step:
    return Step(
        name="translate",
        description="Translate each block while preserving Markdown and formulas.",
        prompt=f"{SYSTEM_PROMPT}\n\n{USER_PROMPT}",
        inputs=inputs,
        produces=produces,
        per="block",
        attempts=1,
        max_tokens=None,
        temperature=0.1,
        plan=plan,
    )


def translation_call(
    key: str,
    text: str,
    target_language: str,
    *,
    scope: str,
    attempt: str,
    checkpoint: SharedCheckpoint,
    replace: bool = False,
) -> SharedCall:
    def work(ask: Ask) -> str:
        try:
            guarded = protect(text)
            if not guarded.text.strip():
                raise ReplyRejected(EMPTY)
            if not any(char.isalpha() for char in FORMULA_PLACEHOLDER.sub("", guarded.text)):
                return text
            chunks = (
                ask(translation_messages(target_language, chunk), partial(_read_reply, chunk))
                for chunk in split_text_for_translation(guarded.text)
            )
            return guarded.restore("\n\n".join(chunks))
        except RejectedReplyError as exc:
            raise ReplyRejected(str(exc)) from exc
        except CallFailed as exc:
            if isinstance(exc.__cause__, NoReply):
                # The other blocks of a batch can still be translated.
                raise ReplyRejected(EMPTY) from exc
            raise

    return SharedCall(key, key, scope, attempt, work, checkpoint, replace=replace)


_FAILURE_REASONS = {
    TRUNCATED: "Translation model truncated the reply",
    REFUSED: "Translation model refused to translate",
    EMPTY: "Translation model returned empty content",
    MODEL_ERROR: "Translation model returned an error",
    INTERRUPTED: "The earlier translation request ended without a result. Please try again",
}


def failure_reason(error: str | None) -> str:
    return _FAILURE_REASONS.get(error or "", error or "")


@contextmanager
def translation_errors(run: RecipeRun) -> Iterator[None]:
    try:
        yield
    except CallFailed as exc:
        cause = exc.__cause__
        if isinstance(
            cause,
            (
                HTTPException,
                AgentProviderError,
                BuiltinEndpointNotConfiguredError,
                EndpointNotConfiguredError,
                ModelNotPricedError,
            ),
        ):
            raise cause from None
        rejection = find_upstream_rejection(exc)
        raise TranslationError(
            failure_reason(str(exc)),
            paid=exc.paid,
            rejection=rejection.upstream_error_kind if rejection is not None else None,
        ) from exc
    except StepFailed as exc:
        for outcome in run.outcomes.get("translate", ()):
            if outcome.rejected:
                raise RejectedReplyError(failure_reason(outcome.error)) from exc
        raise


def split_text_for_translation(text: str, max_chars: int = MAX_TRANSLATION_CHUNK_CHARS) -> list[str]:
    text = text.strip()
    if not text:
        return []
    if len(text) <= max_chars:
        return [text]

    chunks: list[str] = []
    remaining = text
    while len(remaining) > max_chars:
        split_at = find_translation_split_index(remaining, max_chars)
        chunk = remaining[:split_at].strip()
        if chunk:
            chunks.append(chunk)
        remaining = remaining[split_at:].strip()

    if remaining:
        chunks.append(remaining)
    return chunks


def find_translation_split_index(text: str, max_chars: int) -> int:
    min_useful_split = max(1, max_chars // 2)
    for separator in ("\n\n", ". ", "。", "! ", "? ", "; ", ", ", " "):
        index = text.rfind(separator, 0, max_chars + 1)
        if index >= min_useful_split:
            return _avoid_formula_placeholder_split(text, index + len(separator))
    return _avoid_formula_placeholder_split(text, max_chars)


def _avoid_formula_placeholder_split(text: str, index: int) -> int:
    for match in FORMULA_PLACEHOLDER.finditer(text):
        if match.start() >= index:
            break
        if index < match.end():
            return match.start() if match.start() > 0 else match.end()
    return index


def is_overlong_reply(source: str, reply: str) -> bool:
    """True when a short fragment received a passage-length reply."""
    if len(source) > SHORT_FRAGMENT_MAX_CHARS:
        return False
    return len(reply) > SHORT_FRAGMENT_REPLY_BASE_CHARS + SHORT_FRAGMENT_REPLY_CHARS_PER_SOURCE_CHAR * len(source)


def _read_reply(source: str, content: str) -> str:
    wrapped = WRAPPING_TEXT_TAGS.match(content)
    if wrapped:
        content = wrapped.group(1)
    elif len(TEXT_TAGS.findall(content)) == 1:
        leading = LEADING_TEXT_TAG.match(content)
        trailing = TRAILING_TEXT_TAG.search(content)
        if leading:
            content = content[leading.end() :]
        elif trailing:
            content = content[: trailing.start()]
    content = ESCAPED_TEXT_TAG.sub(r"<\1", content).strip().strip('"').strip()
    if not content:
        raise ReplyRejected(EMPTY)
    if is_overlong_reply(source, content):
        logger.warning("Translation model answered a %d-char fragment; failing the translation", len(source))
        raise ReplyRejected("Translation model answered instead of translating")
    return content
