import type { OutlineDoc } from '../../services/api/types'

const KEY_PREFIX = 'skiplec.outline-review-draft:'

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`
}

export function outlineReviewFingerprint(outline: OutlineDoc): string {
  const text = stableStringify(outline)
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return `${text.length}:${hash >>> 0}`
}

function draftStorage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}

export function saveOutlineReviewDraft(taskId: string, outline: OutlineDoc, draft: OutlineDoc): void {
  const store = draftStorage()
  if (!store || !taskId) return
  try {
    store.setItem(
      KEY_PREFIX + taskId,
      JSON.stringify({ fingerprint: outlineReviewFingerprint(outline), draft }),
    )
  } catch {
    // Storage quota or disabled session storage: the editor still keeps the in-memory draft.
  }
}

export function loadOutlineReviewDraft(taskId: string, outline: OutlineDoc): OutlineDoc | undefined {
  const store = draftStorage()
  if (!store || !taskId) return undefined
  try {
    const raw = store.getItem(KEY_PREFIX + taskId)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as { fingerprint?: unknown; draft?: Partial<OutlineDoc> }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.fingerprint !== outlineReviewFingerprint(outline) ||
      !parsed.draft ||
      typeof parsed.draft !== 'object' ||
      typeof parsed.draft.lecture_title !== 'string' ||
      !Array.isArray(parsed.draft.chapters)
    ) {
      store.removeItem(KEY_PREFIX + taskId)
      return undefined
    }
    return parsed.draft as OutlineDoc
  } catch {
    try {
      store.removeItem(KEY_PREFIX + taskId)
    } catch {
      // ignore storage errors
    }
    return undefined
  }
}

export function clearOutlineReviewDraft(taskId: string): void {
  const store = draftStorage()
  if (!store || !taskId) return
  try {
    store.removeItem(KEY_PREFIX + taskId)
  } catch {
    // ignore storage errors
  }
}
