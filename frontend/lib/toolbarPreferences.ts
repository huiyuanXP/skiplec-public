import {
  DEFAULT_FLOATING_ACTIONS,
  DEFAULT_TOP_ACTIONS,
  READING_ACTIONS,
  isReadingActionId,
} from './actions/registry'
import type { ReadingActionId } from './actions/types'
import { TOOLBAR_PREFERENCES_VERSION } from './toolbarPreferencesVersion'

export interface ToolbarPreferences {
  version: number
  /** Actions shown on the top toolbar, in display order; fixed top actions always belong here. */
  top: ReadingActionId[]
  /** Floating-toolbar subset pinned to the selection bar, in display order. */
  floating: ReadingActionId[]
  /** Actions hidden from every toolbar regardless of their membership in the ordered lists. */
  hidden: ReadingActionId[]
}

export const LEGACY_TOOLBAR_PREFERENCES_STORAGE_KEY = 'skiplec.toolbar.preferences'

/** User-scoped storage key so one browser account cannot seed another account's preferences. */
export function toolbarPreferencesStorageKey(userId: string): string {
  return `${LEGACY_TOOLBAR_PREFERENCES_STORAGE_KEY}:${encodeURIComponent(userId)}`
}

export const DEFAULT_TOOLBAR_PREFERENCES: ToolbarPreferences = {
  version: TOOLBAR_PREFERENCES_VERSION,
  top: [...DEFAULT_TOP_ACTIONS],
  floating: [...DEFAULT_FLOATING_ACTIONS],
  hidden: [],
}

const TOP_ACTION_IDS = new Set<ReadingActionId>(
  Object.values(READING_ACTIONS)
    .filter((action) => action.surfaces.includes('top'))
    .map((action) => action.id),
)

const FLOATING_ACTION_IDS = new Set<ReadingActionId>(DEFAULT_FLOATING_ACTIONS)
const FIXED_TOP_ACTION_IDS: ReadingActionId[] = Object.values(READING_ACTIONS)
  .filter((action) => action.fixed && action.surfaces.includes('top'))
  .map((action) => action.id)
const HIDEABLE_ACTION_IDS = new Set<ReadingActionId>(
  Object.values(READING_ACTIONS)
    .filter((action) => !action.fixed)
    .map((action) => action.id),
)

function uniqueKnown(value: unknown, allowed: ReadonlySet<ReadingActionId>): ReadingActionId[] {
  if (!Array.isArray(value)) return []
  const result: ReadingActionId[] = []
  for (const item of value) {
    if (!isReadingActionId(item) || !allowed.has(item) || result.includes(item)) continue
    result.push(item)
  }
  return result
}

function appendMissingDefaults(current: ReadingActionId[], defaults: readonly ReadingActionId[]): ReadingActionId[] {
  const next = [...current]
  for (const id of defaults) {
    if (!next.includes(id)) next.push(id)
  }
  return next
}

function ensureFixedActions(current: ReadingActionId[], fixed: readonly ReadingActionId[]): ReadingActionId[] {
  const next = [...current]
  for (const id of fixed) {
    if (!next.includes(id)) next.unshift(id)
  }
  return next
}

/**
 * Normalizes a stored or server-provided preference document into the current shape.
 * Version 0 documents use the same `top`, `floating` and `hidden` lists without defaults added;
 * version 1 adds newly introduced top actions without overwriting the user's explicit order or
 * hidden list. Unknown action ids and duplicates are dropped.
 */
export function migrateToolbarPreferences(raw: unknown): ToolbarPreferences {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return cloneDefaultPreferences()
  }
  const candidate = raw as Record<string, unknown>
  const version = Number(candidate.version)
  const versionNumber = Number.isFinite(version) ? version : 0

  const rawTop = candidate.top
  const rawFloating = candidate.floating
  const rawHidden = candidate.hidden

  const hasTop = rawTop !== undefined
  const hasFloating = rawFloating !== undefined
  const top = uniqueKnown(rawTop, TOP_ACTION_IDS)
  const floating = uniqueKnown(rawFloating, FLOATING_ACTION_IDS)
  const hidden = uniqueKnown(rawHidden, HIDEABLE_ACTION_IDS)

  const nextTop = hasTop ? top : [...DEFAULT_TOP_ACTIONS]
  const upgradedTop = ensureFixedActions(
    versionNumber < TOOLBAR_PREFERENCES_VERSION ? appendMissingDefaults(nextTop, DEFAULT_TOP_ACTIONS) : nextTop,
    FIXED_TOP_ACTION_IDS,
  )
  const nextFloating = hasFloating ? floating : [...DEFAULT_FLOATING_ACTIONS]
  const upgradedFloating =
    versionNumber < TOOLBAR_PREFERENCES_VERSION && !hasFloating
      ? [...DEFAULT_FLOATING_ACTIONS]
      : nextFloating
  return {
    version: TOOLBAR_PREFERENCES_VERSION,
    top: upgradedTop,
    floating: upgradedFloating,
    hidden,
  }
}

function cloneDefaultPreferences(): ToolbarPreferences {
  return {
    version: TOOLBAR_PREFERENCES_VERSION,
    top: [...DEFAULT_TOOLBAR_PREFERENCES.top],
    floating: [...DEFAULT_TOOLBAR_PREFERENCES.floating],
    hidden: [],
  }
}

export function loadStoredToolbarPreferences(userId: string | null): {
  preferences: ToolbarPreferences
  found: boolean
} {
  if (typeof window === 'undefined') return { preferences: cloneDefaultPreferences(), found: false }
  try {
    window.localStorage.removeItem(LEGACY_TOOLBAR_PREFERENCES_STORAGE_KEY)
  } catch {
    // Storage can be unavailable in private contexts; the unprefixed cache is ignored.
  }
  if (!userId) return { preferences: cloneDefaultPreferences(), found: false }
  try {
    const raw = window.localStorage.getItem(toolbarPreferencesStorageKey(userId))
    if (!raw) return { preferences: cloneDefaultPreferences(), found: false }
    return { preferences: migrateToolbarPreferences(JSON.parse(raw)), found: true }
  } catch {
    return { preferences: cloneDefaultPreferences(), found: false }
  }
}

export function writeStoredToolbarPreferences(
  userId: string | null,
  preferences: ToolbarPreferences,
): ToolbarPreferences {
  const normalized = migrateToolbarPreferences(preferences)
  if (!userId) return normalized
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(toolbarPreferencesStorageKey(userId), JSON.stringify(normalized))
    }
  } catch {
    // Storage can be unavailable in private contexts; the server copy remains authoritative.
  }
  return normalized
}

export function preferencesToServerDocument(preferences: ToolbarPreferences): {
  version: number
  top: string[]
  floating: string[]
  hidden: string[]
} {
  const normalized = migrateToolbarPreferences(preferences)
  return {
    version: normalized.version,
    top: normalized.top,
    floating: normalized.floating,
    hidden: normalized.hidden,
  }
}
