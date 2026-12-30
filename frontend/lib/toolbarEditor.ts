import { DEFAULT_FLOATING_ACTIONS, DEFAULT_TOP_ACTIONS, READING_ACTIONS, READING_ACTION_LIST } from './actions/registry'
import type { ReadingActionId } from './actions/types'
import { migrateToolbarPreferences, type ToolbarPreferences } from './toolbarPreferences'
import { TOOLBAR_PREFERENCES_VERSION } from './toolbarPreferencesVersion'

export type ToolbarSurface = 'top' | 'floating'

export interface ToolbarEditorRow {
  id: ReadingActionId
  checked: boolean
  fixed: boolean
  positionFixed: boolean
}

export interface ToolbarEditorState {
  top: ToolbarEditorRow[]
  floating: ToolbarEditorRow[]
  /** Hidden entries that belong to surfaces outside the toolbar editor. */
  hidden: ReadingActionId[]
}

const TOP_EDITOR_ACTIONS: ReadingActionId[] = READING_ACTION_LIST.filter(
  (action) => !action.paletteOnly && action.surfaces.includes('top'),
).map((action) => action.id)
const FLOATING_EDITOR_ACTIONS: ReadingActionId[] = READING_ACTION_LIST.filter(
  (action) => !action.paletteOnly && action.surfaces.includes('floating'),
).map((action) => action.id)
const EDITOR_ACTION_IDS = new Set<ReadingActionId>([...TOP_EDITOR_ACTIONS, ...FLOATING_EDITOR_ACTIONS])

function editorActionsFor(surface: ToolbarSurface): ReadingActionId[] {
  return surface === 'top' ? TOP_EDITOR_ACTIONS : FLOATING_EDITOR_ACTIONS
}

function defaultsFor(surface: ToolbarSurface): readonly ReadingActionId[] {
  return surface === 'top' ? DEFAULT_TOP_ACTIONS : DEFAULT_FLOATING_ACTIONS
}

function buildRows(
  surface: ToolbarSurface,
  preferred: readonly ReadingActionId[],
  hidden: ReadonlySet<ReadingActionId>,
): ToolbarEditorRow[] {
  const surfaceActions = editorActionsFor(surface)
  const surfaceSet = new Set(surfaceActions)
  const ordered: ReadingActionId[] = []
  const push = (id: ReadingActionId) => {
    if (surfaceSet.has(id) && !ordered.includes(id)) ordered.push(id)
  }
  const preferredEditor = preferred.filter((id) => surfaceSet.has(id))
  preferredEditor.forEach(push)
  defaultsFor(surface).forEach(push)
  surfaceActions.forEach(push)
  return ordered.map((id) => {
    const action = READING_ACTIONS[id]
    const fixed = action.fixed === true
    return {
      id,
      checked: fixed || (preferredEditor.includes(id) && !hidden.has(id)),
      fixed,
      positionFixed: action.positionFixed === true,
    }
  })
}

export function createToolbarEditorState(preferences: ToolbarPreferences): ToolbarEditorState {
  const normalized = migrateToolbarPreferences(preferences)
  const hiddenSet = new Set(normalized.hidden)
  return {
    top: buildRows('top', normalized.top, hiddenSet),
    floating: buildRows('floating', normalized.floating, hiddenSet),
    hidden: normalized.hidden.filter((id) => !EDITOR_ACTION_IDS.has(id)),
  }
}

export function serializeToolbarEditorState(state: ToolbarEditorState): ToolbarPreferences {
  return migrateToolbarPreferences({
    version: TOOLBAR_PREFERENCES_VERSION,
    top: state.top.filter((row) => row.checked || row.fixed).map((row) => row.id),
    floating: state.floating.filter((row) => row.checked).map((row) => row.id),
    hidden: state.hidden,
  })
}

export function toolbarDocumentsEqual(a: ToolbarPreferences, b: ToolbarPreferences): boolean {
  const sameList = (left: readonly ReadingActionId[], right: readonly ReadingActionId[]) =>
    left.length === right.length && left.every((id, index) => id === right[index])
  return (
    a.version === b.version &&
    sameList(a.top, b.top) &&
    sameList(a.floating, b.floating) &&
    sameList(a.hidden, b.hidden)
  )
}

export function setToolbarRowChecked(
  state: ToolbarEditorState,
  surface: ToolbarSurface,
  id: ReadingActionId,
  checked: boolean,
): ToolbarEditorState {
  const rows = state[surface]
  const row = rows.find((entry) => entry.id === id)
  if (!row) return state
  const nextChecked = row.fixed ? true : checked
  if (row.checked === nextChecked) return state
  return {
    ...state,
    [surface]: rows.map((entry) => (entry.id === id ? { ...entry, checked: nextChecked } : entry)),
  }
}

export function moveToolbarRow(
  state: ToolbarEditorState,
  surface: ToolbarSurface,
  activeId: ReadingActionId,
  overId: ReadingActionId | null,
): ToolbarEditorState {
  if (!overId || activeId === overId) return state
  const rows = state[surface]
  const from = rows.findIndex((row) => row.id === activeId)
  const to = rows.findIndex((row) => row.id === overId)
  if (from < 0 || to < 0) return state
  const next = [...rows]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return { ...state, [surface]: next }
}
