"""Resolve a paper's visible translations from its document and committed trash markers."""

from typing import Any

PAID_BLOCKS_KEY = "paid_blocks"
LAYER_KEY = "layer"
TRASHED_LAYERS_KEY = "trashed_layers"
INPUT_LINEAGE_KEY = "input_lineage"
_LAYER_FIELDS = ("file_name", "target_language", "model", "provider", "version", INPUT_LINEAGE_KEY)


def trash_item_id(task_id: str, layer: int) -> str:
    return f"{task_id}:{layer}" if layer else task_id


def parse_trash_item_id(item_id: str) -> tuple[str, int]:
    task_id, separator, suffix = item_id.rpartition(":")
    if separator and suffix.isdecimal() and (layer := int(suffix)) > 0:
        return task_id, layer
    return item_id, 0


def empty_translation_store(file_name: str, target_language: str = "zh-CN") -> dict[str, Any]:
    return {
        "version": 1,
        "file_name": file_name,
        "target_language": target_language,
        "blocks": {},
    }


def translation_language(entry: object, store_language: object = None) -> str:
    if isinstance(entry, dict):
        language = entry.get("target_language")
        if isinstance(language, str) and language:
            return language
    return store_language if isinstance(store_language, str) and store_language else "zh-CN"


def _snapshot(store: dict[str, Any], blocks: dict[str, Any]) -> dict[str, Any]:
    return {**{key: store[key] for key in _LAYER_FIELDS if key in store}, "blocks": blocks}


def block_content(block: Any, document: dict[str, Any]) -> tuple[Any, ...]:
    if not isinstance(block, dict):
        return (block,)
    return (
        block.get("translated_text"),
        block.get("source_hash"),
        translation_language(block, document.get("target_language")),
    )


def displaced_by(store: dict[str, Any], layer: int) -> dict[str, Any]:
    restored = store.get(TRASHED_LAYERS_KEY, {}).get(str(layer))
    if not restored:
        return {}
    return {
        key: block
        for key, block in store["blocks"].items()
        if key in restored["blocks"] and block_content(block, store) != block_content(restored["blocks"][key], restored)
    }


def _labelled_blocks(document: dict[str, Any]) -> dict[str, Any]:
    # Each block needs its own language once it shares a file with blocks from another layer.
    return {
        key: {**block, "target_language": translation_language(block, document.get("target_language"))}
        if isinstance(block, dict) else block
        for key, block in document["blocks"].items()
    }


def _merged_lineage(visible: dict[str, Any], restored: dict[str, Any]) -> dict[str, Any] | None:
    inputs: list[dict[str, Any]] = []
    for layer in (restored, visible):
        lineage = layer.get(INPUT_LINEAGE_KEY)
        refs = lineage.get("inputs") if isinstance(lineage, dict) else lineage
        if isinstance(refs, list):
            for ref in refs:
                if isinstance(ref, dict) and ref not in inputs:
                    inputs.append(ref)
    return {"inputs": inputs} if inputs else None


def resolve_layers(store: dict[str, Any], hidden: set[int], file_name: str) -> tuple[dict[str, Any], bool]:
    layer = store.get(LAYER_KEY, 0)
    trashed = dict(store.get(TRASHED_LAYERS_KEY, {}))
    if hidden and not store["blocks"] and not trashed and LAYER_KEY not in store:
        # A purge can remove the last file before its marker commits. Start above every surviving ID.
        layer = max(hidden) + 1
    visible = {**store, TRASHED_LAYERS_KEY: trashed}
    # A restore can also mark the current layer for displacement. Merge before applying deletions.
    for restored_id in sorted(set(map(int, trashed)) - hidden):
        displaced = displaced_by(visible, restored_id)
        restored = trashed.pop(str(restored_id))
        blocks = {**_labelled_blocks(visible), **_labelled_blocks(restored)}
        merged = _snapshot(restored, blocks)
        if visible["blocks"]:
            merged["file_name"] = visible.get("file_name") or file_name
            if lineage := _merged_lineage(visible, restored):
                merged[INPUT_LINEAGE_KEY] = lineage
        if displaced:
            trashed[str(layer)] = _snapshot(visible, displaced)
            layer += 1
        visible = {**merged, TRASHED_LAYERS_KEY: trashed}

    if layer in hidden:
        if visible["blocks"]:
            trashed[str(layer)] = _snapshot(visible, visible["blocks"])
        visible = empty_translation_store(file_name)
        while layer in hidden or str(layer) in trashed:
            layer += 1

    if PAID_BLOCKS_KEY in store:
        visible[PAID_BLOCKS_KEY] = store[PAID_BLOCKS_KEY]
    if layer:
        visible[LAYER_KEY] = layer
    else:
        visible.pop(LAYER_KEY, None)
    if trashed:
        visible[TRASHED_LAYERS_KEY] = trashed
    else:
        visible.pop(TRASHED_LAYERS_KEY, None)
    return visible, visible != store
