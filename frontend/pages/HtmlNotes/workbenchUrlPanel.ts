import {
  isPanelVisible,
  type LayoutAction,
  type PanelId,
  type WorkbenchLayout,
} from '../../components/Workbench/workbenchLayout'
import type { NotePanel } from './noteUrlState'

/** The panel `panel=` should name for a layout: the preferred one if visible, else the first visible one. */
export function urlPanelOf(
  layout: WorkbenchLayout,
  urlPanels: readonly string[],
  preferred?: PanelId,
): NotePanel | undefined {
  if (preferred && urlPanels.includes(preferred) && isPanelVisible(layout, preferred)) return preferred
  return urlPanels.find((panel) => isPanelVisible(layout, panel))
}

/**
 * What a user-driven layout change means for `panel=`: `{ panel }` to write it (replace),
 * `null` to leave the URL as it is. `current` is the panel the URL names now.
 */
export function urlPanelAfter(
  action: LayoutAction,
  next: WorkbenchLayout,
  current: NotePanel | undefined,
  urlPanels: readonly string[],
): { panel: NotePanel | undefined } | null {
  if (action.type === 'resize') return null
  // The default layout shows a panel; the URL names it so the URL and layout agree after a reset.
  if (action.type === 'reset') return { panel: urlPanelOf(next, urlPanels) }

  const target = 'panel' in action ? action.panel : undefined
  if (target && urlPanels.includes(target)) return { panel: urlPanelOf(next, urlPanels, target) }
  // The named panel is no longer visible (closed, or pushed out by a move).
  if (current && !isPanelVisible(next, current)) return { panel: urlPanelOf(next, urlPanels) }
  // A side that opens shows a panel; the URL names it.
  if (!current && (action.type === 'expand' || action.type === 'toggleCollapse')) {
    const shown = urlPanelOf(next, urlPanels)
    if (shown) return { panel: shown }
  }
  return null
}
