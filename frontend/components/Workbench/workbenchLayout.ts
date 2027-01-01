/**
 * Serializable layout state of the workbench.
 *
 * Every panel is an independent module identified by a `PanelId`. A panel lives in
 * exactly one slot; a slot keeps its panels in icon order, the view it shows (nothing,
 * one panel, or two panels split along the slot's axis), a collapsed flag and the size
 * the user dragged the slot to (px width for left and right, px height for top; `null`
 * while the user has not resized it, so the slot's width follows the panel it shows).
 * Drag, collapse and split only change this state.
 */

import type { PanelLayoutMeta } from '../../platform/workbenchPanels'

export type PanelId = string

export const SLOT_IDS = ['left', 'right', 'top'] as const
export type SlotId = (typeof SLOT_IDS)[number]

/** Most panels one slot shows at the same time. */
export const MAX_SPLIT = 2

export const SLOT_SIZE_LIMITS: Record<SlotId, { min: number; max: number }> = {
  left: { min: 220, max: 1200 },
  right: { min: 250, max: 1200 },
  top: { min: 120, max: 800 },
}

/**
 * The axis the two panels of a slot lie along. The side slots are narrow columns, so
 * their panels stack and the divider between them is horizontal; the top slot spans the
 * note width, so its panels sit side by side and the divider is vertical.
 */
export type SplitAxis = 'rows' | 'columns'
export const SLOT_SPLIT_AXIS: Record<SlotId, SplitAxis> = { left: 'rows', right: 'rows', top: 'columns' }

/** Which panel of a split a drop lands on: the first or second one along the slot's axis. */
export type SplitHalf = 'first' | 'second'

/** Share of the first panel along the split axis. */
export const SPLIT_RATIO_DEFAULT = 0.5
export const SPLIT_RATIO_RANGE = { min: 0.15, max: 0.85 }

const DEFAULT_MIN_SPLIT_EXTENT = 160

const metaOf = (panels: readonly PanelLayoutMeta[], panel: PanelId): PanelLayoutMeta | undefined =>
  panels.find((entry) => entry.id === panel)
const minSplitExtentOf = (panels: readonly PanelLayoutMeta[], panel: PanelId): number =>
  metaOf(panels, panel)?.minSplitExtent ?? DEFAULT_MIN_SPLIT_EXTENT

/** What a slot shows while it is not collapsed. A split carries exactly the two panels it shows. */
export type SlotView =
  | { kind: 'none' }
  | { kind: 'one'; panel: PanelId }
  | { kind: 'split'; panels: [PanelId, PanelId]; ratio: number }

export interface SlotState {
  /** Panels whose icons sit in this slot, in display order. */
  panels: PanelId[]
  /** What the slot shows; a split's ratio is the share of its first panel. */
  view: SlotView
  /** Content hidden, icons remain. */
  collapsed: boolean
  /** Width (left, right) or height (top) in px the user resized to; `null` uses the panel's default. */
  size: number | null
}

export interface DeferredSlotState {
  /** Panels this slot held when an unknown id disappeared; includes known panels as ordering anchors. */
  panels: PanelId[]
  /** The slot's view at that time, which may name a currently unregistered panel. */
  view: SlotView
}

export interface WorkbenchLayout {
  version: 1
  slots: Record<SlotId, SlotState>
  /** Unknown panel ids and the order/view they held, restored when their panel registers again. */
  deferred?: Partial<Record<SlotId, DeferredSlotState>>
}

export type LayoutAction =
  /** Icon click: show the panel alone; clicking the only visible panel collapses its slot. */
  | { type: 'toggle'; panel: PanelId }
  /** Show the panel alone and expand its slot. */
  | { type: 'activate'; panel: PanelId }
  /** Add the panel to (or remove it from) the slot's split view. */
  | { type: 'toggleSplit'; panel: PanelId }
  /** Drop a panel on one half of another panel: both fill that panel's slot along its axis. */
  | { type: 'split'; panel: PanelId; target: PanelId; half: SplitHalf }
  /** Move to a slot (shown there) or, within the same slot, to a new position. `index` is the final position. */
  | { type: 'move'; panel: PanelId; to: SlotId; index?: number }
  | { type: 'collapse'; slot: SlotId }
  | { type: 'expand'; slot: SlotId }
  | { type: 'toggleCollapse'; slot: SlotId }
  /** `null` restores the slot's default size. */
  | { type: 'resize'; slot: SlotId; size: number | null }
  /** Share of the first panel of a split along the slot's axis. */
  | { type: 'setSplitRatio'; slot: SlotId; ratio: number }
  /** Offer undo for the saved layout until the next change. */
  | { type: 'reset'; offerUndo?: (previous: WorkbenchLayout) => () => void }
  /** Put back a layout saved before a reset (Undo). */
  | { type: 'restore'; layout: WorkbenchLayout }

export const NOTES_LAYOUT_STORAGE_KEY = 'skiplec.workbench.layout'
export const PAPER_LAYOUT_STORAGE_KEY = 'skiplec.paper-reader.layout'

const DEFAULT_SLOT_COLLAPSED: Record<SlotId, boolean> = { left: false, right: false, top: true }

/** Panels of one slot in icon order. */
export function panelsInSlot(panels: readonly PanelLayoutMeta[], slot: SlotId): PanelId[] {
  return panels
    .filter((panel) => panel.defaultSlot === slot)
    .sort((a, b) => a.order - b.order)
    .map((panel) => panel.id)
}

/** The panel a slot opens on: non-placeholders by priority (higher first), then icon order. */
function defaultView(panelsInSlot: readonly PanelLayoutMeta[], placeholders: readonly PanelId[]): SlotView {
  const ready = panelsInSlot.filter((panel) => !placeholders.includes(panel.id))
  const candidates = ready.length > 0 ? ready : panelsInSlot
  const best = [...candidates].sort(
    (a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.order - b.order,
  )[0]
  return best ? { kind: 'one', panel: best.id } : { kind: 'none' }
}

export function defaultLayout(
  panels: readonly PanelLayoutMeta[],
  placeholders?: readonly PanelId[],
): WorkbenchLayout {
  const placeholderIds = placeholders ?? panels.filter((panel) => panel.placeholder).map((panel) => panel.id)
  const built = {} as Record<SlotId, SlotState>
  for (const slot of SLOT_IDS) {
    const inSlot = panels.filter((panel) => panel.defaultSlot === slot)
    built[slot] = {
      panels: panelsInSlot(panels, slot),
      view: defaultView(inSlot, placeholderIds),
      collapsed: DEFAULT_SLOT_COLLAPSED[slot],
      size: null,
    }
  }
  return { version: 1, slots: built }
}

export const DEFAULT_SLOT_SIZE: Record<SlotId, number> = { left: 300, right: 360, top: 240 }

/** The note column keeps at least this width; the side slots give way first. */
export const NOTE_MIN_WIDTH = 560

/** Width of one icon rail (`w-11`); the left and right rails always take room. */
export const RAIL_WIDTH = 44

interface SideWant {
  slot: 'left' | 'right'
  extent: number
  min: number
  order: number
}

/**
 * Extents of every slot in px (width for left and right, height for top). A slot uses the size the
 * user dragged to, else a default that depends on the panel it shows (the PDF reader is wider than
 * the note list or Chat, and the mind map opens taller than other top panels). When the visible
 * side slots would leave the note column under `NOTE_MIN_WIDTH` inside `containerWidth`, they
 * shrink until it fits: PDF first, then Chat, then Notes, each down to its minimum. Below the sum
 * of the minimums the note column gives way.
 */
export function allocateExtents(
  layout: WorkbenchLayout,
  containerWidth: number,
  panels: readonly PanelLayoutMeta[],
): Record<SlotId, number> {
  const topHeights = visiblePanels(layout, 'top').map((panel) => metaOf(panels, panel)?.defaultHeight ?? DEFAULT_SLOT_SIZE.top)
  const extents: Record<SlotId, number> = {
    left: layout.slots.left.size ?? DEFAULT_SLOT_SIZE.left,
    right: layout.slots.right.size ?? DEFAULT_SLOT_SIZE.right,
    top: layout.slots.top.size ?? Math.max(DEFAULT_SLOT_SIZE.top, ...topHeights),
  }

  const wants: SideWant[] = []
  for (const slot of ['left', 'right'] as const) {
    const shown = visiblePanels(layout, slot)
    if (shown.length === 0) continue
    const { size } = layout.slots[slot]
    const wide = shown.map((panel) => metaOf(panels, panel)).find((panel) => panel?.widthShare !== undefined)
    const wideRange = wide?.widthRange ?? { min: SLOT_SIZE_LIMITS[slot].min, max: SLOT_SIZE_LIMITS[slot].max }
    const wideDefault = wide?.widthShare !== undefined
      ? clampTo(Math.round(containerWidth * wide.widthShare), wideRange.min, wideRange.max)
      : undefined
    const extent = size ?? wideDefault ?? DEFAULT_SLOT_SIZE[slot]
    const slotMin = SLOT_SIZE_LIMITS[slot].min
    const min = Math.min(extent, size === null && wideDefault !== undefined ? Math.max(slotMin, wideRange.min) : slotMin)
    const order = Math.min(...shown.map((panel) => metaOf(panels, panel)?.shrinkOrder ?? 1))
    wants.push({ slot, extent, min, order })
  }

  let excess = wants.reduce((sum, want) => sum + want.extent, 0) - (containerWidth - 2 * RAIL_WIDTH - NOTE_MIN_WIDTH)
  for (const want of [...wants].sort((a, b) => a.order - b.order)) {
    if (excess <= 0) break
    const cut = Math.min(excess, want.extent - want.min)
    want.extent -= cut
    excess -= cut
  }
  for (const want of wants) extents[want.slot] = want.extent
  return extents
}

const clampTo = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max)

export function clampSlotSize(slot: SlotId, size: number): number {
  const { min, max } = SLOT_SIZE_LIMITS[slot]
  return Math.min(Math.max(Math.round(size), min), max)
}

/** A stored ratio stays inside the range both panels keep; a broken number becomes the default. */
export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return SPLIT_RATIO_DEFAULT
  return clampTo(ratio, SPLIT_RATIO_RANGE.min, SPLIT_RATIO_RANGE.max)
}

export function slotOf(
  layout: WorkbenchLayout,
  panel: PanelId,
  panels: readonly PanelLayoutMeta[] = [],
): SlotId {
  return SLOT_IDS.find((slot) => layout.slots[slot].panels.includes(panel)) ?? metaOf(panels, panel)?.defaultSlot ?? 'left'
}

/** Panels a view shows, in the order they lie along the slot's axis. */
export function viewPanels(view: SlotView): PanelId[] {
  if (view.kind === 'none') return []
  return view.kind === 'one' ? [view.panel] : view.panels
}

/** Panels the slot currently shows (none while collapsed). */
export function visiblePanels(layout: WorkbenchLayout, slot: SlotId): PanelId[] {
  const state = layout.slots[slot]
  return state.collapsed ? [] : viewPanels(state.view)
}

/** The next panel in the slot's icon order after `panel`, wrapping around, that is not hidden. */
function nextShownPanel(state: SlotState, panel: PanelId, hidden: ReadonlySet<PanelId>): PanelId | null {
  const start = state.panels.indexOf(panel)
  if (start < 0) return null
  for (let step = 1; step < state.panels.length; step++) {
    const candidate = state.panels[(start + step) % state.panels.length]
    if (!hidden.has(candidate)) return candidate
  }
  return null
}

/** The view a slot shows while some panels have no content: a split keeps its remaining panel
 * alone, a single panel gives way to the next available panel in icon order, and a panel with
 * no replacement keeps its empty state. */
function shownView(state: SlotState, hidden: ReadonlySet<PanelId>): SlotView {
  const view = state.view
  if (view.kind === 'none') return view
  const panels = viewPanels(view)
  if (!panels.some((id) => hidden.has(id))) return view
  const remaining = panels.filter((id) => !hidden.has(id))
  if (remaining.length === 2) return view
  if (remaining.length === 1) return { kind: 'one', panel: remaining[0] }
  const replacement = nextShownPanel(state, panels[0], hidden)
  return replacement ? { kind: 'one', panel: replacement } : view
}

/**
 * The layout a note actually shows while `hidden` panels have no content (a note without PDF
 * or video), derived from the saved layout without changing it. The saved layout restores as
 * soon as those panels have content again.
 */
export function shownLayout(layout: WorkbenchLayout, hidden: readonly PanelId[] = []): WorkbenchLayout {
  if (hidden.length === 0) return layout
  const hiddenIds = new Set(hidden)
  let changed = false
  const slots = {} as Record<SlotId, SlotState>
  for (const slot of SLOT_IDS) {
    const state = layout.slots[slot]
    const view = shownView(state, hiddenIds)
    if (view !== state.view) {
      changed = true
      slots[slot] = { ...state, view }
    } else {
      slots[slot] = state
    }
  }
  return changed ? { ...layout, slots } : layout
}

export function isPanelVisible(
  layout: WorkbenchLayout,
  panel: PanelId,
  panels: readonly PanelLayoutMeta[] = [],
): boolean {
  return visiblePanels(layout, slotOf(layout, panel, panels)).includes(panel)
}

/**
 * Share range of the first panel of a split in a slot `extent` px long along its axis: each panel
 * keeps its `minSplitExtent`, and a slot shorter than both minimums splits in half.
 */
export function splitShareRange(
  ids: [PanelId, PanelId],
  extent: number,
  panels: readonly PanelLayoutMeta[],
): { min: number; max: number } {
  if (!(extent > 0)) return { ...SPLIT_RATIO_RANGE }
  const first = Math.min(minSplitExtentOf(panels, ids[0]), extent / 2)
  const second = Math.min(minSplitExtentOf(panels, ids[1]), extent / 2)
  return { min: first / extent, max: 1 - second / extent }
}

/**
 * Shares a split can actually take in a slot `extent` px long: where the room both panels keep and
 * the range a stored ratio keeps overlap. Half always lies inside both, so the range is never empty.
 * The on-screen share, the values the divider announces and the values a gesture produces all come
 * from here.
 */
export function splitRatioLimits(
  ids: [PanelId, PanelId],
  extent: number,
  panels: readonly PanelLayoutMeta[],
): { min: number; max: number } {
  const share = splitShareRange(ids, extent, panels)
  return { min: Math.max(share.min, SPLIT_RATIO_RANGE.min), max: Math.min(share.max, SPLIT_RATIO_RANGE.max) }
}

/** px sizes of the two panels of a split in a slot `extent` px long along its axis. */
export function splitSizes(
  ids: [PanelId, PanelId],
  extent: number,
  ratio: number,
  panels: readonly PanelLayoutMeta[],
): { first: number; second: number } {
  const length = Math.max(Math.round(extent), 0)
  const { min, max } = splitRatioLimits(ids, length, panels)
  const first = Math.round(length * clampTo(ratio, min, max))
  return { first, second: length - first }
}

/** The view that shows `ids` (icon order, at most two) with `ratio` as the split's share. */
function viewOf(state: SlotState, ids: PanelId[], ratio: number = SPLIT_RATIO_DEFAULT): SlotView {
  const panels = state.panels.filter((panel) => ids.includes(panel)).slice(0, MAX_SPLIT)
  if (panels.length === 0) return { kind: 'none' }
  if (panels.length === 1) return { kind: 'one', panel: panels[0] }
  return { kind: 'split', panels: [panels[0], panels[1]], ratio: clampSplitRatio(ratio) }
}

/**
 * Repair a slot: its view lists at most two of its own panels in icon order, and a slot with
 * icons shows one. Every layout change goes through this, so a ratio exists only in a split.
 */
function withView(state: SlotState): SlotState {
  const shown = viewPanels(state.view)
  const kept = state.panels.filter((panel) => shown.includes(panel))
  return { ...state, view: viewOf(state, kept.length > 0 ? kept : state.panels.slice(0, 1), splitRatioOf(state)) }
}

/** The share a slot's split shows, or the default while it shows no split. */
function splitRatioOf(state: SlotState): number {
  return state.view.kind === 'split' ? state.view.ratio : SPLIT_RATIO_DEFAULT
}

/**
 * The share a split keeps while its panels change order.
 *
 * The share belongs to the panel in the first position, so two panels that change places swap
 * the share instead of the rooms: each panel keeps the room it had.
 */
function ratioAfterReorder(before: PanelId[], after: PanelId[], current: number): number {
  const reversed = before.length === 2 && after.length === 2 && before[0] === after[1] && before[1] === after[0]
  return reversed ? Number((1 - current).toFixed(4)) : current
}

function updateSlot(layout: WorkbenchLayout, slot: SlotId, next: SlotState): WorkbenchLayout {
  return { ...layout, slots: { ...layout.slots, [slot]: withView(next) } }
}

function activate(layout: WorkbenchLayout, panel: PanelId, panels: readonly PanelLayoutMeta[]): WorkbenchLayout {
  const slot = slotOf(layout, panel, panels)
  return updateSlot(layout, slot, { ...layout.slots[slot], view: { kind: 'one', panel }, collapsed: false })
}

function move(
  layout: WorkbenchLayout,
  panel: PanelId,
  to: SlotId,
  index?: number,
  meta: readonly PanelLayoutMeta[] = [],
  hidden: readonly PanelId[] = [],
): WorkbenchLayout {
  const from = slotOf(layout, panel, meta)
  const target = layout.slots[to]
  const position = (panels: PanelId[]) => Math.min(Math.max(index ?? panels.length, 0), panels.length)

  if (from === to) {
    const shown = viewPanels(target.view)
    const panels = target.panels.filter((id) => id !== panel)
    panels.splice(position(panels), 0, panel)
    const next = { ...target, panels }
    const shownAfter = panels.filter((id) => shown.includes(id))
    const ratio = ratioAfterReorder(shown, shownAfter, splitRatioOf(target))
    const moved = updateSlot(layout, to, { ...next, view: viewOf(next, shown, ratio) })
    // Reordering icons while a hidden panel's replacement is on screen keeps that panel shown:
    // the reorder selects what the user saw instead of switching to another replacement.
    if (hidden.length > 0 && !target.collapsed) {
      const beforeShown = shownLayout(layout, hidden).slots[to].view
      const afterShown = shownLayout(moved, hidden).slots[to].view
      if (!sameView(beforeShown, target.view) && !sameView(beforeShown, afterShown)) {
        return updateSlot(layout, to, { ...next, view: viewOf(next, viewPanels(beforeShown)) })
      }
    }
    return moved
  }

  const source = layout.slots[from]
  const nextSource = {
    ...source,
    panels: source.panels.filter((id) => id !== panel),
    view: viewOf(source, viewPanels(source.view), splitRatioOf(source)),
  }
  const panels = [...target.panels]
  panels.splice(position(panels), 0, panel)
  const nextTarget: SlotState = { ...target, panels, view: { kind: 'one', panel }, collapsed: false }
  return { ...layout, slots: { ...layout.slots, [from]: withView(nextSource), [to]: withView(nextTarget) } }
}

/**
 * Dropping a panel on one half of another panel puts both in the target panel's slot along the
 * slot's axis, the dropped panel on that half. Icon order carries the order on screen, so the
 * dropped icon sits directly before or after the target's icon.
 */
function splitWith(layout: WorkbenchLayout, panel: PanelId, target: PanelId, half: SplitHalf, allPanels: readonly PanelLayoutMeta[], hidden: readonly PanelId[] = []): WorkbenchLayout {
  const to = slotOf(layout, target, allPanels)
  const from = slotOf(layout, panel, allPanels)
  const targetState = layout.slots[to]
  // A split the user creates starts from what is on screen: a saved split whose other panel is
  // hidden splits at the default share instead of inheriting the hidden split's ratio.
  const shownTarget = hidden.length > 0 ? shownLayout(layout, hidden).slots[to] : targetState
  const panels = targetState.panels.filter((id) => id !== panel)
  const at = panels.indexOf(target)
  if (at < 0) return layout
  panels.splice(half === 'first' ? at : at + 1, 0, panel)
  const pair = half === 'first' ? [panel, target] : [target, panel]
  const ratio = ratioAfterReorder(viewPanels(shownTarget.view), pair, splitRatioOf(shownTarget))
  const nextTarget: SlotState = {
    ...targetState,
    panels,
    view: viewOf({ ...targetState, panels }, pair, ratio),
    collapsed: false,
  }
  if (from === to) return updateSlot(layout, to, nextTarget)

  const source = layout.slots[from]
  const nextSource = {
    ...source,
    panels: source.panels.filter((id) => id !== panel),
    view: viewOf(source, viewPanels(source.view), splitRatioOf(source)),
  }
  return { ...layout, slots: { ...layout.slots, [from]: withView(nextSource), [to]: withView(nextTarget) } }
}

function sameView(a: SlotView, b: SlotView): boolean {
  if (a === b) return true
  if (a.kind !== b.kind) return false
  if (a.kind === 'none') return true
  if (a.kind === 'one') return b.kind === 'one' && a.panel === b.panel
  return (
    b.kind === 'split' &&
    a.ratio === b.ratio &&
    a.panels[0] === b.panels[0] &&
    a.panels[1] === b.panels[1]
  )
}

/** Activate `panel` without disturbing a layout in which it is already visible. */
function activateIfHidden(
  layout: WorkbenchLayout,
  panel: PanelId,
  panels: readonly PanelLayoutMeta[],
): WorkbenchLayout {
  if (isPanelVisible(layout, panel, panels)) return layout
  return activate(layout, panel, panels)
}

/** Compute a split toggle on the shown layout and write only that slot's view back to the saved layout. */
function toggleSplitShown(
  layout: WorkbenchLayout,
  panel: PanelId,
  panels: readonly PanelLayoutMeta[],
  hidden: readonly PanelId[],
): WorkbenchLayout {
  const shown = shownLayout(layout, hidden)
  const slot = slotOf(layout, panel, panels)
  const state = shown.slots[slot]
  let nextView: SlotView
  let collapsed = state.collapsed
  if (state.collapsed) {
    nextView = { kind: 'one', panel }
    collapsed = false
  } else {
    const shownPanels = viewPanels(state.view)
    if (shownPanels.includes(panel)) {
      if (shownPanels.length < MAX_SPLIT) return layout
      nextView = viewOf(
        { ...state, panels: layout.slots[slot].panels },
        shownPanels.filter((id) => id !== panel),
      )
    } else {
      // The newest panel stays; the oldest visible one makes room.
      nextView = viewOf(
        { ...state, panels: layout.slots[slot].panels },
        [...shownPanels, panel].slice(-MAX_SPLIT),
        splitRatioOf(state),
      )
    }
  }
  const saved = layout.slots[slot]
  if (saved.collapsed === collapsed && sameView(saved.view, nextView)) return layout
  return updateSlot(layout, slot, { ...saved, view: nextView, collapsed })
}

/**
 * Apply a layout action to the saved layout. `hidden` names panels with no content in the current
 * note: their missing state is derived at render time, so user actions that depend on what is on
 * screen (toggle, activate and toggleSplit) consult the shown layout and only the saved layout is
 * changed when the user actually changes it.
 */
export function layoutReducer(
  layout: WorkbenchLayout,
  action: LayoutAction,
  panels: readonly PanelLayoutMeta[] = [],
  hidden: readonly PanelId[] = [],
): WorkbenchLayout {
  switch (action.type) {
    case 'toggle': {
      const slot = slotOf(layout, action.panel, panels)
      const visible = visiblePanels(shownLayout(layout, hidden), slot)
      if (visible.length === 1 && visible[0] === action.panel) {
        return updateSlot(layout, slot, { ...layout.slots[slot], collapsed: true })
      }
      return activate(layout, action.panel, panels)
    }
    case 'activate':
      return activateIfHidden(layout, action.panel, panels)
    case 'toggleSplit':
      return toggleSplitShown(layout, action.panel, panels, hidden)
    case 'split':
      return splitWith(layout, action.panel, action.target, action.half, panels, hidden)
    case 'move':
      return move(layout, action.panel, action.to, action.index, panels, hidden)
    case 'collapse':
      return updateSlot(layout, action.slot, { ...layout.slots[action.slot], collapsed: true })
    case 'expand':
      return updateSlot(layout, action.slot, { ...layout.slots[action.slot], collapsed: false })
    case 'toggleCollapse': {
      const state = layout.slots[action.slot]
      if (state.panels.length === 0) return layout
      return layoutReducer(layout, { type: state.collapsed ? 'expand' : 'collapse', slot: action.slot }, panels)
    }
    case 'resize':
      return updateSlot(layout, action.slot, {
        ...layout.slots[action.slot],
        size: action.size === null ? null : clampSlotSize(action.slot, action.size),
      })
    case 'setSplitRatio': {
      const state = layout.slots[action.slot]
      if (state.view.kind !== 'split') return layout
      return updateSlot(layout, action.slot, {
        ...state,
        view: { ...state.view, ratio: clampSplitRatio(action.ratio) },
      })
    }
    case 'reset':
      return defaultLayout(panels)
    case 'restore':
      return action.layout
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isPanelIdIn = (panels: readonly PanelLayoutMeta[], value: unknown): value is PanelId =>
  typeof value === 'string' && panels.some((panel) => panel.id === value)

/**
 * A stored view: the `view` shape, or a flat `open` list of the slot's panels, which reads as a
 * 50/50 split. Anything unusable becomes an empty view, which `withView` repairs.
 */
function storedView(raw: Record<string, unknown>, slotPanels: PanelId[], meta: readonly PanelLayoutMeta[]): SlotView {
  const view = raw.view
  if (isRecord(view)) {
    if (view.kind === 'split') {
      const [first, second] = Array.isArray(view.panels) ? view.panels : []
      if (isPanelIdIn(meta, first) && isPanelIdIn(meta, second) && first !== second) {
        const ratio = typeof view.ratio === 'number' ? view.ratio : SPLIT_RATIO_DEFAULT
        return { kind: 'split', panels: [first, second], ratio: clampSplitRatio(ratio) }
      }
    }
    if (view.kind === 'one' && isPanelIdIn(meta, view.panel)) return { kind: 'one', panel: view.panel }
  }
  const open = (Array.isArray(raw.open) ? raw.open : []).filter((value): value is PanelId => isPanelIdIn(meta, value))
  const ids = slotPanels.filter((panel) => open.includes(panel)).slice(0, MAX_SPLIT)
  if (ids.length === 0) return { kind: 'none' }
  return ids.length === 1
    ? { kind: 'one', panel: ids[0] }
    : { kind: 'split', panels: [ids[0], ids[1]], ratio: SPLIT_RATIO_DEFAULT }
}

function rawView(raw: Record<string, unknown>): SlotView | null {
  const view = raw.view
  if (isRecord(view)) {
    if (view.kind === 'split') {
      const [first, second] = Array.isArray(view.panels) ? view.panels : []
      if (typeof first === 'string' && typeof second === 'string' && first !== second) {
        const ratio = typeof view.ratio === 'number' ? view.ratio : SPLIT_RATIO_DEFAULT
        return { kind: 'split', panels: [first, second], ratio: clampSplitRatio(ratio) }
      }
    }
    if (view.kind === 'one' && typeof view.panel === 'string') return { kind: 'one', panel: view.panel }
  }
  const open = (Array.isArray(raw.open) ? raw.open : []).filter((value): value is string => typeof value === 'string')
  const unique = [...new Set(open)].slice(0, MAX_SPLIT)
  if (unique.length === 1) return { kind: 'one', panel: unique[0] }
  if (unique.length === 2) return { kind: 'split', panels: [unique[0], unique[1]], ratio: SPLIT_RATIO_DEFAULT }
  return null
}

function viewForPanels(view: SlotView, panelIds: PanelId[]): SlotView | null {
  if (view.kind === 'one') return panelIds.includes(view.panel) ? view : null
  if (view.kind === 'split' && panelIds.includes(view.panels[0]) && panelIds.includes(view.panels[1])) return view
  return null
}

/** Put deferred ids back at their remembered places around the slot's current panel order. */
function mergeDeferredOrder(
  active: PanelId[],
  deferredOrder: PanelId[],
  insertIds: Set<PanelId>,
): PanelId[] {
  const result = [...active]
  for (const id of deferredOrder) {
    if (!insertIds.has(id) || result.includes(id)) continue
    const index = deferredOrder.indexOf(id)
    let insertAt = -1
    for (let next = index + 1; next < deferredOrder.length; next++) {
      const position = result.indexOf(deferredOrder[next])
      if (position !== -1) {
        insertAt = position
        break
      }
    }
    if (insertAt === -1) {
      for (let previous = index - 1; previous >= 0; previous--) {
        const position = result.indexOf(deferredOrder[previous])
        if (position !== -1) {
          insertAt = position + 1
          break
        }
      }
    }
    result.splice(insertAt === -1 ? result.length : insertAt, 0, id)
  }
  return result
}

function deferredOf(input: Record<string, unknown>, slot: SlotId): DeferredSlotState | null {
  if (!isRecord(input.deferred)) return null
  const raw = isRecord(input.deferred[slot]) ? (input.deferred[slot] as Record<string, unknown>) : null
  if (!raw || !Array.isArray(raw.panels)) return null
  const ids = raw.panels.filter((value): value is PanelId => typeof value === 'string')
  const view = rawView(raw)
  if (!view) return null
  return { panels: ids, view }
}

/**
 * Validate an untrusted value (a stored layout) into a usable layout: unknown or repeated
 * panel ids are hidden from rendering but kept in `deferred`, missing panels return to their
 * default slot, views and sizes are repaired. A returning panel resumes its remembered place.
 * Anything that is not a version 1 layout becomes the default layout.
 */
export function normalizeLayout(input: unknown, panels: readonly PanelLayoutMeta[]): WorkbenchLayout {
  if (!isRecord(input) || input.version !== 1 || !isRecord(input.slots)) return defaultLayout(panels)
  const rawBySlot = {} as Record<SlotId, Record<string, unknown>>
  const rawPanelsBySlot = {} as Record<SlotId, PanelId[]>
  const claimedKnown = new Set<PanelId>()
  for (const slot of SLOT_IDS) {
    const raw = isRecord(input.slots[slot]) ? (input.slots[slot] as Record<string, unknown>) : {}
    rawBySlot[slot] = raw
    const rawPanels = (Array.isArray(raw.panels) ? raw.panels : []).filter(
      (value): value is PanelId => typeof value === 'string',
    )
    rawPanelsBySlot[slot] = rawPanels
    for (const id of rawPanels) if (isPanelIdIn(panels, id)) claimedKnown.add(id)
  }

  const placed = new Set<PanelId>()
  const returned = new Set<PanelId>()
  const activeBySlot = {} as Record<SlotId, PanelId[]>
  const deferredOrderBySlot = {} as Record<SlotId, PanelId[]>
  const deferredViewBySlot = {} as Record<SlotId, SlotView | null>
  const restoreViewBySlot = {} as Record<SlotId, SlotView | null>
  const unknownBySlot = {} as Record<SlotId, Set<PanelId>>

  for (const slot of SLOT_IDS) {
    const raw = rawBySlot[slot]
    const previous = deferredOf(input, slot)
    const rawPanels = rawPanelsBySlot[slot]
    const panelIds: PanelId[] = []
    for (const id of rawPanels) {
      if (isPanelIdIn(panels, id) && !placed.has(id)) {
        placed.add(id)
        panelIds.push(id)
      }
    }
    const deferredOrder = previous?.panels ?? rawPanels
    const stillUnknown = new Set<PanelId>(
      [...rawPanels, ...deferredOrder].filter((id) => !isPanelIdIn(panels, id)),
    )
    // Ids in the deferred snapshot resume only when they are not in any saved slot.
    const returning = new Set<PanelId>(
      deferredOrder.filter(
        (id) => isPanelIdIn(panels, id) && !claimedKnown.has(id) && !returned.has(id),
      ),
    )
    for (const id of returning) returned.add(id)
    const merged = mergeDeferredOrder(panelIds, deferredOrder, new Set([...returning, ...stillUnknown]))
    const active = merged.filter((id) => isPanelIdIn(panels, id))
    for (const id of returning) if (!placed.has(id)) placed.add(id)
    activeBySlot[slot] = active
    deferredOrderBySlot[slot] = merged
    unknownBySlot[slot] = new Set(merged.filter((id) => !isPanelIdIn(panels, id)))
    const currentView = rawView(raw)
    const previousView = previous?.view ?? currentView
    const returningView = previous?.view && [...returning].some((id) => {
      if (previous.view.kind === 'one') return previous.view.panel === id
      if (previous.view.kind === 'split') return previous.view.panels.includes(id)
      return false
    })
    deferredViewBySlot[slot] = previousView
    restoreViewBySlot[slot] = returningView ? previous!.view : null
  }

  // Keep deferred entries for panels that remain unregistered; returning panels are restored above.
  const slots = {} as Record<SlotId, SlotState>
  const deferred = {} as Record<SlotId, DeferredSlotState>
  for (const slot of SLOT_IDS) {
    const raw = isRecord(input.slots[slot]) ? (input.slots[slot] as Record<string, unknown>) : {}
    const panelIds = activeBySlot[slot]
    const restoreView = restoreViewBySlot[slot]
    let view = storedView(raw, panelIds, panels)
    if (restoreView) {
      const restored = viewForPanels(restoreView, panelIds)
      if (restored) view = restored
    }
    slots[slot] = withView({
      panels: panelIds,
      view,
      collapsed: raw.collapsed === true,
      size: typeof raw.size === 'number' && Number.isFinite(raw.size) ? clampSlotSize(slot, raw.size) : null,
    })
  }

  for (const panel of panels) {
    if (!placed.has(panel.id)) slots[panel.defaultSlot].panels.push(panel.id)
  }

  for (const slot of SLOT_IDS) {
    slots[slot] = withView(slots[slot])
    const unknown = unknownBySlot[slot]
    if (unknown.size === 0) continue
    const order = deferredOrderBySlot[slot].filter(
      (id) => unknown.has(id) || slots[slot].panels.includes(id),
    )
    for (const id of slots[slot].panels) if (!order.includes(id)) order.push(id)
    for (const id of unknown) if (!order.includes(id)) order.push(id)
    const remembered = deferredViewBySlot[slot]
    deferred[slot] = {
      panels: order,
      view: remembered ?? slots[slot].view,
    }
  }

  const layout: WorkbenchLayout = { version: 1, slots }
  if (Object.keys(deferred).length > 0) layout.deferred = deferred
  return layout
}

export function serializeLayout(layout: WorkbenchLayout): string {
  return JSON.stringify(layout)
}

/** Parse a stored string; never throws. */
export function parseStoredLayout(raw: string | null, panels: readonly PanelLayoutMeta[]): WorkbenchLayout {
  if (!raw) return defaultLayout(panels)
  try {
    return normalizeLayout(JSON.parse(raw), panels)
  } catch {
    return defaultLayout(panels)
  }
}
