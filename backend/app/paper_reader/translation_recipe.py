"""Translate paper blocks in request order and publish each batch together."""

import asyncio
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from app.kernel.recipe_runner import Ask, Outcome, RecipeRun, RunOptions, SavedResult, SharedCall, recipe_run
from app.kernel.recipes import Budget, Goal, Recipe, Step, register_goal, register_recipe
from app.llm.translation import (
    failure_reason,
    source_hash_for_text,
    translate_step,
    translation_call,
    translation_errors,
)
from app.llm.translation_errors import EmptyTranslationError
from app.shared.logger import get_logger

from . import translation_service as storage
from .translation_layers import PAID_BLOCKS_KEY, TRASHED_LAYERS_KEY, translation_language
from .translation_schemas import PaperReaderTranslationGenerateRequest, PaperReaderTranslationRetranslateRequest
from .translation_service import PaperTranslations, TranslationNotFoundError

logger = get_logger(__name__)


@dataclass(frozen=True)
class _Block:
    key: str
    text: str
    source_hash: str


@dataclass
class _Batch:
    paper: PaperTranslations
    language: str
    blocks: list[_Block]
    retranslate: bool = False
    versions: dict[str, tuple[Any, ...]] | None = None
    switching: bool = False
    replies: dict[str, tuple[str, dict[str, Any]]] = field(default_factory=dict)
    current: dict[str, Any] = field(default_factory=dict)  # the document a retranslation last read or published
    upload: str | None = None
    upload_known: bool = False

    def changed(self, store: dict[str, Any], key: str) -> bool:
        return self.versions is not None and self.versions.get(key) != storage.block_revision(store, key)


def _record_upload(batch: _Batch) -> None:
    """Record the upload instance before the model call and reject a different upload mid-batch."""
    upload = storage.paper_upload_instance(batch.paper.username, batch.paper.task_id)
    if not batch.upload_known:
        batch.upload = upload
        batch.upload_known = True
    elif upload != batch.upload:
        raise TranslationNotFoundError("Paper not found")


def _same_upload(batch: _Batch) -> bool:
    """Whether the paper at this id still belongs to the upload recorded for this batch."""
    return not batch.upload_known or storage.same_upload(
        batch.paper.username, batch.paper.task_id, batch.upload
    )


@dataclass
class _Generation:
    batch: _Batch
    block: _Block

    def read(self) -> SavedResult:
        batch, block = self.batch, self.block
        paper = batch.paper
        with paper.locked():
            _record_upload(batch)
            store, unsaved = paper.load()
            if batch.versions is None:
                batch.versions = {key: storage.block_revision(store, key) for key in store["blocks"]}
                batch.switching = storage.switches_language(store, batch.language)
            if unsaved:
                paper.save(store)
            # Placement keeps a concurrent edit, so it already answers this batch.
            current = store["blocks"].get(block.key)
            if isinstance(current, dict) and batch.changed(store, block.key):
                return SavedResult(value=current.get("translated_text"), version=storage.block_version(current))
            return storage.stored_block(
                store, block_id=block.key, source_hash=block.source_hash, target_language=batch.language,
            )

    def save(self, outcome: Outcome) -> None:
        # A later purchase can have identical text. Its paid_at keeps it distinct during placement.
        entry = outcome.value if outcome.reused else self._save_paid_reply(outcome.value)
        self.batch.replies[self.block.key] = (self.block.text, entry)

    def _save_paid_reply(self, translated: str) -> dict[str, Any]:
        paper, language, block = self.batch.paper, self.batch.language, self.block
        staged = False
        try:
            with paper.locked():
                if not _same_upload(self.batch):
                    raise TranslationNotFoundError("Paper not found")
                try:
                    store, _ = paper.load()
                except TranslationNotFoundError:
                    trashed = storage.trashed_staging_store(paper)
                    if trashed is None:
                        raise
                    store = trashed
                    staged = True
                document = storage.with_paid_reply(store, language, block.key, block.source_hash, translated)
                paper.save(document)
                if staged:
                    raise TranslationNotFoundError("Paper not found")
                return document[PAID_BLOCKS_KEY][block.key]
        except TranslationNotFoundError:
            raise
        except Exception as exc:
            storage.hold_replies(paper, language, block.key, block.source_hash, translated)
            if staged:
                raise TranslationNotFoundError("Paper not found") from exc
            raise


@dataclass
class _Retranslation:
    batch: _Batch
    block: _Block
    replaced: tuple[str, tuple[Any, ...]] = field(init=False)

    def read(self) -> SavedResult:
        paper, block = self.batch.paper, self.block
        with paper.locked():
            _record_upload(self.batch)
            store, _ = paper.load_block(block.key)
            self.batch.current = store
            if not block.text:
                raise EmptyTranslationError("Translation block has no text")
            self.replaced = storage.block_revision(store, block.key)
            return storage.stored_block(
                store, block_id=block.key, source_hash=block.source_hash, target_language=self.batch.language,
            )

    def save(self, outcome: Outcome) -> None:
        paper, language, block = self.batch.paper, self.batch.language, self.block
        translated = outcome.value["translated_text"] if outcome.reused else outcome.value
        staged = False
        try:
            with paper.locked():
                if not _same_upload(self.batch):
                    raise TranslationNotFoundError("Paper not found")
                try:
                    store, current = paper.load_block(block.key)
                except TranslationNotFoundError:
                    trashed = storage.trashed_staging_store(paper)
                    if trashed is None:
                        raise
                    store = trashed
                    staged = True
                    current = None
                self.batch.current = store
                if not staged and storage.block_revision(store, block.key) != self.replaced:
                    return
                if staged:
                    paper.save(
                        storage.with_paid_reply(
                            store, language, block.key, block.source_hash, translated,
                            {"replaces": self.replaced[0]},
                        )
                    )
                    raise TranslationNotFoundError("Paper not found")
                updated = dict(current) if isinstance(current, dict) else {}
                updated.update(
                    source_text=block.text,
                    source_hash=block.source_hash,
                    target_language=language,
                    translated_text=translated,
                    updated_at=storage.timestamp(),
                )
                store["blocks"][block.key] = updated
                if all(translation_language(item, store.get("target_language")) == language
                       for item in store["blocks"].values()):
                    store["target_language"] = language
                storage.remove_delivered_replies(store, {block.key})
                paper.publish(store)
        except TranslationNotFoundError:
            raise
        except Exception as exc:
            storage.hold_replies(paper, language, block.key, block.source_hash, translated, {"replaces": self.replaced[0]})
            if staged:
                raise TranslationNotFoundError("Paper not found") from exc
            raise


def _translate_block(batch: _Batch, block: _Block) -> SharedCall:
    paper = batch.paper
    scope = f"paper:{paper.username}:{paper.task_id}:{block.key}"
    call = translation_call(
        block.key, block.text, batch.language, scope=scope, attempt=f"{scope}:{block.source_hash}:{batch.language}",
        checkpoint=_Retranslation(batch, block) if batch.retranslate else _Generation(batch, block),
        replace=batch.retranslate,
    )
    if not batch.retranslate:
        return call

    def work(ask: Ask) -> str:
        # Flush pending replies before paying again. A retry delivering its own reply can publish it directly.
        with paper.locked():
            store, unsaved = paper.load()
            if unsaved:
                paper.save(store)
        return call.work(ask)

    return replace(call, work=work)


def _translate(run: RecipeRun) -> list[SharedCall]:
    batch: _Batch = run.inputs
    return [_translate_block(batch, block) for block in batch.blocks]


def _write_placed(
    batch: _Batch, options: RunOptions, store: dict[str, Any], *, failed: bool = False,
) -> dict[str, Any]:
    """Only the versions present at the first read belong to this batch's language switch."""
    paper = batch.paper
    store_language = store.get("target_language")
    placed = store["blocks"]
    changed = {key for key in placed if batch.changed(store, key)}
    paid = store.get(PAID_BLOCKS_KEY) or {}
    superseded = changed.intersection(batch.replies)
    discarded = False
    for key in superseded:
        _, reply = batch.replies[key]
        if key in paid and paid[key]["paid_at"] == reply["paid_at"]:
            del paid[key]
            discarded = True

    switching = storage.switches_language(store, batch.language)
    if failed and switching:
        if discarded:
            if not paid:
                store.pop(PAID_BLOCKS_KEY, None)
            paper.save(store)
        return store

    if not failed and (batch.switching or switching):
        for key, block in list(placed.items()):
            language = translation_language(block, store_language)
            if language != batch.language:
                if batch.switching and key not in changed:
                    del placed[key]
                elif isinstance(block, dict):
                    block["target_language"] = language
    store["version"] = 1
    store["file_name"] = paper.file_name
    store["target_language"] = batch.language
    store["model"] = options.model
    store["provider"] = options.endpoint
    now = storage.timestamp()
    placed_ids: set[str] = set()
    for block_id, (text, reply) in batch.replies.items():
        if block_id in superseded:
            continue
        placed[block_id] = {
            "source_text": text, "source_hash": reply["source_hash"],
            "target_language": batch.language,
            "translated_text": reply["translated_text"], "updated_at": now,
        }
        placed_ids.add(block_id)
    storage.remove_delivered_replies(store, placed_ids)
    paper.publish(store)
    return store


def _place_replies(batch: _Batch, options: RunOptions) -> dict[str, Any]:
    """A renamed file needs a write even for a cache hit. Rejections alone leave the old file intact."""
    paper = batch.paper
    with paper.locked():
        if not _same_upload(batch):
            raise TranslationNotFoundError("Paper not found")
        stored, _ = paper.load()
        renamed = stored.get("file_name") and stored["file_name"] != paper.file_name
        if batch.replies or (renamed and any(
            storage.is_translation_cache_fresh(
                stored["blocks"].get(block.key), block.source_hash, batch.language, stored.get("target_language")
            )
            for block in batch.blocks
        )):
            return _write_placed(batch, options, stored)
        return stored


def _place(run: RecipeRun) -> dict[str, Any]:
    batch: _Batch = run.inputs
    if batch.retranslate:
        run.value("translate")
        # Reading again could fail after the paid reply is saved, and the reader would pay to retry.
        return batch.current
    return _place_replies(batch, run.options)


def _place_after_failure(batch: _Batch, options: RunOptions) -> None:
    paper = batch.paper
    try:
        with paper.locked():
            if not _same_upload(batch):
                return
            stored, _ = paper.load()
            if stored["blocks"] or not stored.get(TRASHED_LAYERS_KEY):
                _write_placed(batch, options, stored, failed=True)
    except (Exception, asyncio.CancelledError):
        logger.exception("Failed to store finished paper translations for task %s", paper.task_id)


def _execute(batch: _Batch, options: RunOptions) -> tuple[dict[str, Any], dict[str, str]]:
    paper = batch.paper
    folder = str(Path(storage.get_translation_store_path(paper.username, paper.task_id)).parent)
    with recipe_run(RECIPE.name, folder, replace(options, concurrency=1)) as run, translation_errors(run):
        try:
            store = run.execute(batch)
        except (Exception, asyncio.CancelledError):
            if batch.replies and "place" not in run.outcomes:
                _place_after_failure(batch, run.options)
            raise
        failures = {item.key: failure_reason(item.error) for item in run.outcomes["translate"] if item.rejected}
        return store, failures


def generate_and_store_translations(
    *, username: str, task_id: str, request: PaperReaderTranslationGenerateRequest, options: RunOptions,
    input_lineage: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], dict[str, str]]:
    paper = PaperTranslations(options.clerk_user_id, username, task_id, request.file_name, input_lineage)
    blocks = []
    for block in request.blocks:
        text = " ".join(block.text.split())
        if text:
            blocks.append(_Block(block.id, text, source_hash_for_text(text)))
    return _execute(_Batch(paper, request.target_language, blocks), options)


def retranslate_stored_block(
    *, username: str, task_id: str, request: PaperReaderTranslationRetranslateRequest, options: RunOptions,
    input_lineage: dict[str, Any] | None = None,
) -> dict[str, Any]:
    paper = PaperTranslations(options.clerk_user_id, username, task_id, request.file_name, input_lineage)
    text = " ".join(request.block.text.split())
    block = _Block(request.block.id, text, source_hash_for_text(text))
    store, _ = _execute(_Batch(paper, request.target_language, [block], retranslate=True), options)
    return store


RECIPE = register_recipe(
    Recipe(
        name="paper.translate",
        description="Translate paper blocks in reading order and save the accepted replies.",
        purpose="translation",
        exclusive=False,
        steps=(
            translate_step(inputs=("paper.layout",), produces="paper.translation.block", plan=_translate),
            Step(
                name="place",
                description="Publish the translated blocks together.",
                prompt=(
                    "Merge accepted translations into the paper by block ID. Preserve concurrent edits and "
                    "keep existing translations for rejected blocks. For retranslation, replace only the selected block."
                ),
                inputs=("paper.translation.block",),
                produces="paper.translation",
                compute=_place,
            ),
        ),
    )
)

for name, description, budget in (
    ("paper.translate_block", "Translate one selected paper block.", Budget(tokens=32_000, minutes=5, submissions=1)),
    ("paper.translate", "Translate the full paper.", Budget(tokens=1_000_000, minutes=60, submissions=1)),
):
    register_goal(
        Goal(
            name=name, description=description, target="paper.translation", sources=("paper.layout",),
            budget=budget, recipe=RECIPE.name,
        )
    )
