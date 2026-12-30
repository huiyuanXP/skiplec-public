import type { PanelLayoutMeta } from '../../platform/workbenchPanels'
import {
  slotOf,
  SLOT_IDS,
  type LayoutAction,
  type PanelId,
  type SlotId,
  type SplitHalf,
  type WorkbenchLayout,
} from './workbenchLayout'

/**
 * Drag and drop ids: icons and panel titles drag the same panel (one namespace each), one
 * namespace covers the two halves of a panel (dropping there splits the slot) and one covers slots.
 */
export const iconDndId = (panel: PanelId): string => `icon:${panel}`
export const panelDndId = (panel: PanelId): string => `panel:${panel}`
export const slotDndId = (slot: SlotId): string => `slot:${slot}`
export const halfDndId = (panel: PanelId, half: SplitHalf): string => `half:${panel}:${half}`

const isPanelId = (value: unknown, panels?: readonly PanelLayoutMeta[]): value is PanelId =>
  typeof value === 'string' && value.length > 0 && (!panels || panels.some((panel) => panel.id === value))

export function panelFromDndId(id: unknown, panels?: readonly PanelLayoutMeta[]): PanelId | null {
  if (typeof id !== 'string') return null
  const prefix = id.startsWith('icon:') ? 'icon:' : id.startsWith('panel:') ? 'panel:' : null
  if (!prefix) return null
  const panel = id.slice(prefix.length)
  return isPanelId(panel, panels) ? panel : null
}

/** The panel and the half of it a drop landed on. */
export function halfFromDndId(id: unknown, panels?: readonly PanelLayoutMeta[]): { panel: PanelId; half: SplitHalf } | null {
  if (typeof id !== 'string' || !id.startsWith('half:')) return null
  const [panel, half, ...rest] = id.slice(5).split(':')
  if (rest.length > 0 || (half !== 'first' && half !== 'second') || !isPanelId(panel, panels)) return null
  return { panel, half }
}

function slotFromDndId(id: unknown): SlotId | null {
  if (typeof id !== 'string' || !id.startsWith('slot:')) return null
  const slot = id.slice(5)
  return SLOT_IDS.find((candidate) => candidate === slot) ?? null
}

/** Panel halves split the slot. Both icons and gaps use the rail's insertion position. */
export function resolveDrop(
  layout: WorkbenchLayout,
  activeId: unknown,
  overId: unknown,
  panels?: readonly PanelLayoutMeta[],
  insertionIndex?: (slot: SlotId, panel: PanelId) => number | undefined,
): LayoutAction | null {
  const panel = panelFromDndId(activeId, panels)
  if (!panel) return null
  const half = halfFromDndId(overId, panels)
  if (half) return half.panel === panel ? null : { type: 'split', panel, target: half.panel, half: half.half }
  const overPanel = panelFromDndId(overId, panels)
  if (overPanel === panel) return null
  const to = overPanel ? slotOf(layout, overPanel, panels) : slotFromDndId(overId)
  if (!to) return null
  const index = insertionIndex?.(to, panel) ?? (overPanel ? layout.slots[to].panels.indexOf(overPanel) : undefined)
  return index === undefined ? { type: 'move', panel, to } : { type: 'move', panel, to, index }
}

interface ShortcutEvent {
  code: string
  altKey: boolean
  shiftKey: boolean
}

/**
 * Keyboard alternative to dragging, for a focused icon:
 * Alt+Shift+L / R / T moves the panel to the left rail, right rail or top strip;
 * Alt+Shift+Arrow Up/Left and Down/Right move it earlier or later inside its slot.
 */
export function shortcutAction(
  layout: WorkbenchLayout,
  panel: PanelId,
  event: ShortcutEvent,
  meta?: readonly PanelLayoutMeta[],
): LayoutAction | null {
  if (!event.altKey || !event.shiftKey) return null
  const slot = slotOf(layout, panel, meta)
  const panels = layout.slots[slot].panels
  const position = panels.indexOf(panel)
  switch (event.code) {
    case 'KeyL':
      return slot === 'left' ? null : { type: 'move', panel, to: 'left' }
    case 'KeyR':
      return slot === 'right' ? null : { type: 'move', panel, to: 'right' }
    case 'KeyT':
      return slot === 'top' ? null : { type: 'move', panel, to: 'top' }
    case 'ArrowUp':
    case 'ArrowLeft':
      return position > 0 ? { type: 'move', panel, to: slot, index: position - 1 } : null
    case 'ArrowDown':
    case 'ArrowRight':
      return position < panels.length - 1 ? { type: 'move', panel, to: slot, index: position + 1 } : null
    default:
      return null
  }
}
