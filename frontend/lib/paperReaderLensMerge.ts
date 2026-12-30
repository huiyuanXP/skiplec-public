import type {
  PaperReaderBoardItem,
  PaperReaderHandoffCard,
  PaperReaderLensWorkspace,
  PaperReaderSelectionAnnotation,
} from './paperReaderLensWorkspace'

const MAX_HANDOFF_TAGS = 12
const ANNOTATION_ID_BASE_LIMIT = 150

/** Structural equality: key order is irrelevant and an undefined value equals a missing key; arrays compare in order. */
export function sameLensValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => sameLensValue(item, b[index]))
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined)
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every((key) => right[key] !== undefined && sameLensValue(left[key], right[key]))
}

/** The three-way rule of one record. An edit wins over a deletion; `combine` decides when both sides edited. */
function mergeRecord<T>(
  base: T | undefined,
  local: T | undefined,
  stored: T | undefined,
  combine: (base: T | undefined, local: T, stored: T) => T[],
): T[] {
  if (sameLensValue(local, stored)) return local === undefined ? [] : [local]
  if (sameLensValue(local, base)) return stored === undefined ? [] : [stored]
  if (sameLensValue(stored, base)) return local === undefined ? [] : [local]
  if (local === undefined) return stored === undefined ? [] : [stored]
  if (stored === undefined) return [local]
  return combine(base, local, stored)
}

function optionalText(text: string): string | undefined {
  return text === '' ? undefined : text
}

function combineText(local: string, stored: string): string {
  const localTrimmed = local.trim()
  const storedTrimmed = stored.trim()
  if (!localTrimmed) return stored
  if (!storedTrimmed) return local
  if (localTrimmed === storedTrimmed) return local
  if (localTrimmed.includes(storedTrimmed)) return local
  if (storedTrimmed.includes(localTrimmed)) return stored
  return `${stored}\n\n${local}`
}

/** Merges one text three ways; when both sides wrote something else, both texts stay. */
export function mergeLensText(base: string, local: string, stored: string): string {
  const [merged] = mergeRecord(
    optionalText(base),
    optionalText(local),
    optionalText(stored),
    (_base, localText, storedText) => [combineText(localText, storedText)],
  )
  return merged ?? ''
}

function mergeNotes(
  base: Record<string, string>,
  local: Record<string, string>,
  stored: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {}
  const keys = [...Object.keys(stored), ...Object.keys(local).filter((key) => !(key in stored))]
  for (const key of keys) {
    const text = mergeLensText(base[key] ?? '', local[key] ?? '', stored[key] ?? '')
    if (text !== '') merged[key] = text
  }
  return merged
}

function newAnnotationId(id: string): string {
  return `${id.slice(0, ANNOTATION_ID_BASE_LIMIT)}-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/**
 * Colors merge three ways with no color as a valid value: an untouched side yields to the other,
 * a picked color keeps the visible choice over an erase and local wins when both picked one.
 */
function mergeAnnotationColor(
  base: PaperReaderSelectionAnnotation['color'],
  local: PaperReaderSelectionAnnotation['color'],
  stored: PaperReaderSelectionAnnotation['color'],
): PaperReaderSelectionAnnotation['color'] {
  if (sameLensValue(local, stored)) return local
  if (sameLensValue(local, base)) return stored
  if (sameLensValue(stored, base)) return local
  return local ?? stored
}

function mergeAnnotations(
  base: readonly PaperReaderSelectionAnnotation[],
  local: readonly PaperReaderSelectionAnnotation[],
  stored: readonly PaperReaderSelectionAnnotation[],
): PaperReaderSelectionAnnotation[] {
  const baseById = new Map(base.map((item) => [item.id, item]))
  const localById = new Map(local.map((item) => [item.id, item]))
  const storedById = new Map(stored.map((item) => [item.id, item]))
  const ids = [...stored.map((item) => item.id), ...local.map((item) => item.id).filter((id) => !storedById.has(id))]
  return ids.flatMap((id) =>
    mergeRecord(baseById.get(id), localById.get(id), storedById.get(id), (baseItem, localItem, storedItem) => {
      if (!sameLensValue(localItem.anchor, storedItem.anchor)) {
        return [storedItem, { ...localItem, id: newAnnotationId(localItem.id) }]
      }
      const merged = {
        ...localItem,
        noteText: mergeLensText(baseItem?.noteText ?? '', localItem.noteText, storedItem.noteText),
        color: mergeAnnotationColor(baseItem?.color, localItem.color, storedItem.color),
      }
      return [merged]
    }),
  )
}

function hasLocalReorder(base: readonly PaperReaderBoardItem[], local: readonly PaperReaderBoardItem[]): boolean {
  const localIds = new Set(local.map((item) => item.id))
  const baseIds = new Set(base.map((item) => item.id))
  const baseOrder = base.map((item) => item.id).filter((id) => localIds.has(id))
  const localOrder = local.map((item) => item.id).filter((id) => baseIds.has(id))
  return baseOrder.some((id, index) => id !== localOrder[index])
}

function mergeBoard(
  base: readonly PaperReaderBoardItem[],
  local: readonly PaperReaderBoardItem[],
  stored: readonly PaperReaderBoardItem[],
): PaperReaderBoardItem[] {
  const baseById = new Map(base.map((item) => [item.id, item]))
  const localById = new Map(local.map((item) => [item.id, item]))
  const storedById = new Map(stored.map((item) => [item.id, item]))
  const orderedIds = hasLocalReorder(base, local)
    ? [...local.map((item) => item.id), ...stored.map((item) => item.id).filter((id) => !localById.has(id))]
    : [...stored.map((item) => item.id), ...local.map((item) => item.id).filter((id) => !storedById.has(id))]
  return orderedIds.flatMap((id) => {
    const localItem = localById.get(id)
    if (localItem && !baseById.has(id) && !storedById.has(id)) {
      const duplicate = stored.some((item) => item.blockId === localItem.blockId && item.text === localItem.text)
      if (duplicate) return []
    }
    return mergeRecord(baseById.get(id), localItem, storedById.get(id), (_base, localBoardItem) => [localBoardItem])
  })
}

function sameTagSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a)
  const right = new Set(b)
  if (left.size !== right.size) return false
  return [...left].every((tag) => right.has(tag))
}

function mergeTags(base: readonly string[], local: readonly string[], stored: readonly string[]): string[] {
  if (sameTagSet(local, stored)) return [...local]
  if (sameTagSet(local, base)) return [...stored]
  if (sameTagSet(stored, base)) return [...local]
  const baseSet = new Set(base)
  const localSet = new Set(local)
  const storedSet = new Set(stored)
  const kept = stored.filter((tag) => !(baseSet.has(tag) && !localSet.has(tag)))
  const added = local.filter((tag) => !baseSet.has(tag) && !storedSet.has(tag))
  return [...kept, ...added]
}

function mergeHandoff(
  base: PaperReaderHandoffCard,
  local: PaperReaderHandoffCard,
  stored: PaperReaderHandoffCard,
): PaperReaderHandoffCard {
  const mergedTags = mergeTags(base.tags, local.tags, stored.tags)
  const overflow = mergedTags.slice(MAX_HANDOFF_TAGS)
  const tags = mergedTags.slice(0, MAX_HANDOFF_TAGS)
  let remarks = mergeLensText(base.remarks, local.remarks, stored.remarks)
  if (overflow.length > 0) {
    const line = overflow.join(', ')
    remarks = remarks ? `${remarks}\n${line}` : line
  }
  return { tags, remarks }
}

/** Merges local edits made since `base` into the workspace the server holds now, losing neither side. */
export function mergeLensEdits(
  base: PaperReaderLensWorkspace,
  local: PaperReaderLensWorkspace,
  stored: PaperReaderLensWorkspace,
): PaperReaderLensWorkspace {
  return {
    notes: mergeNotes(base.notes, local.notes, stored.notes),
    annotations: mergeAnnotations(base.annotations, local.annotations, stored.annotations),
    board: mergeBoard(base.board, local.board, stored.board),
    handoff: mergeHandoff(base.handoff, local.handoff, stored.handoff),
  }
}
