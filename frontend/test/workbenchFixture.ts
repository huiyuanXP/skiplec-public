import type { PanelLayoutMeta } from '../platform/workbenchPanels'

/** Built-in panel metadata used by layout and URL unit tests. */
export const TEST_PANEL_METAS: PanelLayoutMeta[] = [
  { id: 'notes', defaultSlot: 'left', order: 0, minSplitExtent: 160, shrinkOrder: 2 },
  { id: 'pdf', defaultSlot: 'left', order: 1, minSplitExtent: 240, shrinkOrder: 0, widthShare: 0.45, widthRange: { min: 360, max: 720 } },
  { id: 'video', defaultSlot: 'left', order: 2, minSplitExtent: 240, shrinkOrder: 0 },
  { id: 'map', defaultSlot: 'top', defaultHeight: 500, order: 0, priority: 0, minSplitExtent: 160, shrinkOrder: 1, urlPanel: true, urlOrder: 2 },
  { id: 'vibe', defaultSlot: 'right', order: 0, priority: 10, minSplitExtent: 200, shrinkOrder: 1, urlPanel: true, urlOrder: 1 },
  { id: 'chat', defaultSlot: 'right', order: 1, priority: 0, minSplitExtent: 200, shrinkOrder: 1, urlPanel: true, urlOrder: 0 },
]

export const TEST_URL_PANELS = ['chat', 'vibe', 'map']
export const TEST_PLACEHOLDERS: string[] = []
