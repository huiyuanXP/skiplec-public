import { describe, expect, it } from 'vitest'
import {
  allocateExtents as rawAllocateExtents,
  defaultLayout as rawDefaultLayout,
  isPanelVisible as rawIsPanelVisible,
  NOTE_MIN_WIDTH,
  RAIL_WIDTH,
  SLOT_SPLIT_AXIS,
  SPLIT_RATIO_DEFAULT,
  SPLIT_RATIO_RANGE,
  layoutReducer as rawLayoutReducer,
  parseStoredLayout as rawParseStoredLayout,
  serializeLayout,
  shownLayout as rawShownLayout,
  slotOf as rawSlotOf,
  splitRatioLimits as rawSplitRatioLimits,
  splitShareRange as rawSplitShareRange,
  splitSizes as rawSplitSizes,
  viewPanels,
  visiblePanels,
  type LayoutAction,
  type PanelId,
  type SlotId,
  type WorkbenchLayout,
} from './workbenchLayout'
import { TEST_PANEL_METAS, TEST_PLACEHOLDERS } from '../../test/workbenchFixture'

const defaultLayout = (placeholders?: readonly PanelId[]) => rawDefaultLayout(TEST_PANEL_METAS, placeholders)
const layoutReducer = (layout: WorkbenchLayout, action: LayoutAction, hidden: readonly PanelId[] = []) =>
  rawLayoutReducer(layout, action, TEST_PANEL_METAS, hidden)
const shownLayout = (layout: WorkbenchLayout, hidden: readonly PanelId[]) => rawShownLayout(layout, hidden)
const parseStoredLayout = (raw: string | null) => rawParseStoredLayout(raw, TEST_PANEL_METAS)
const allocateExtents = (layout: WorkbenchLayout, width: number) => rawAllocateExtents(layout, width, TEST_PANEL_METAS)
const slotOf = (layout: WorkbenchLayout, panel: PanelId) => rawSlotOf(layout, panel, TEST_PANEL_METAS)
const isPanelVisible = (layout: WorkbenchLayout, panel: PanelId) => rawIsPanelVisible(layout, panel, TEST_PANEL_METAS)
const splitShareRange = (ids: [PanelId, PanelId], extent: number) => rawSplitShareRange(ids, extent, TEST_PANEL_METAS)
const splitRatioLimits = (ids: [PanelId, PanelId], extent: number) => rawSplitRatioLimits(ids, extent, TEST_PANEL_METAS)
const splitSizes = (ids: [PanelId, PanelId], extent: number, ratio: number) => rawSplitSizes(ids, extent, ratio, TEST_PANEL_METAS)
const PLACEHOLDER_PANELS = TEST_PANEL_METAS.filter((panel) => panel.placeholder).map((panel) => panel.id)
const MIN_SPLIT_EXTENT = Object.fromEntries(TEST_PANEL_METAS.map((panel) => [panel.id, panel.minSplitExtent ?? 160]))
void TEST_PLACEHOLDERS

// The reducer tests run on a layout whose panels all have content.
const base = (): WorkbenchLayout => defaultLayout([])
const shown = (layout: WorkbenchLayout, slot: SlotId) => viewPanels(layout.slots[slot].view)
const ratioOf = (layout: WorkbenchLayout, slot: SlotId): number | null =>
  layout.slots[slot].view.kind === 'split' ? layout.slots[slot].view.ratio : null

describe('defaultLayout', () => {
  it('opens Vibe Study by default with the Chat icon beside it', () => {
    const layout = defaultLayout()
    expect(layout.slots.left).toMatchObject({
      panels: ['notes', 'pdf', 'video'],
      view: { kind: 'one', panel: 'notes' },
      collapsed: false,
    })
    expect(layout.slots.right).toMatchObject({
      panels: ['vibe', 'chat'],
      view: { kind: 'one', panel: 'vibe' },
      collapsed: false,
    })
    expect(layout.slots.top).toMatchObject({
      panels: ['map'],
      view: { kind: 'one', panel: 'map' },
      collapsed: true,
    })
  })

  it('has real content for every panel', () => {
    expect(PLACEHOLDER_PANELS).toEqual([])
    expect(defaultLayout().slots.top).toMatchObject({ panels: ['map'], view: { kind: 'one', panel: 'map' } })
  })

  it('opens Vibe Study first once it is no longer a placeholder', () => {
    const layout = defaultLayout(['map'])
    expect(layout.slots.right).toMatchObject({ panels: ['vibe', 'chat'], view: { kind: 'one', panel: 'vibe' } })
  })

  it('opens Chat first while Vibe Study is a placeholder', () => {
    const layout = defaultLayout(['vibe', 'map'])
    expect(layout.slots.right).toMatchObject({ panels: ['vibe', 'chat'], view: { kind: 'one', panel: 'chat' } })
  })

  it('keeps the first panel of a slot whose panels are all placeholders', () => {
    expect(shown(defaultLayout(['vibe', 'chat', 'map']), 'right')).toEqual(['vibe'])
  })

  it('places Video with PDF in the left slot by default', () => {
    const layout = defaultLayout()
    expect(slotOf(layout, 'video')).toBe('left')
    expect(layout.slots.left.panels).toEqual(['notes', 'pdf', 'video'])
    expect(isPanelVisible(layout, 'video')).toBe(false)
  })

  it('splits PDF and Video in the left slot and keeps them together through collapse', () => {
    let layout = layoutReducer(base(), { type: 'activate', panel: 'pdf' })
    layout = layoutReducer(layout, { type: 'toggleSplit', panel: 'video' })
    expect(layout.slots.left.view).toEqual({ kind: 'split', panels: ['pdf', 'video'], ratio: SPLIT_RATIO_DEFAULT })
    const collapsed = layoutReducer(layout, { type: 'collapse', slot: 'left' })
    expect(visiblePanels(collapsed, 'left')).toEqual([])
    expect(shown(layoutReducer(collapsed, { type: 'expand', slot: 'left' }), 'left')).toEqual(['pdf', 'video'])
  })

  it('returns an independent copy each time', () => {
    const a = defaultLayout()
    a.slots.left.panels.push('chat')
    expect(defaultLayout().slots.left.panels).toEqual(['notes', 'pdf', 'video'])
  })
})

describe('layoutReducer', () => {
  it('toggle shows a panel alone in its slot', () => {
    const next = layoutReducer(base(), { type: 'toggle', panel: 'chat' })
    expect(shown(next, 'right')).toEqual(['chat'])
    expect(isPanelVisible(next, 'chat')).toBe(true)
    expect(isPanelVisible(next, 'vibe')).toBe(false)
  })

  it('toggle on the only visible panel collapses its slot and keeps the icons', () => {
    const next = layoutReducer(base(), { type: 'toggle', panel: 'vibe' })
    expect(next.slots.right.collapsed).toBe(true)
    expect(next.slots.right.panels).toEqual(['vibe', 'chat'])
    expect(visiblePanels(next, 'right')).toEqual([])
  })

  it('toggle on an icon of a collapsed slot expands it with that panel', () => {
    const collapsed = layoutReducer(base(), { type: 'collapse', slot: 'right' })
    const next = layoutReducer(collapsed, { type: 'toggle', panel: 'chat' })
    expect(next.slots.right).toMatchObject({ collapsed: false, view: { kind: 'one', panel: 'chat' } })
  })

  it('toggleSplit shows two panels of one slot at once and removes one again', () => {
    const split = layoutReducer(base(), { type: 'toggleSplit', panel: 'chat' })
    expect(shown(split, 'right')).toEqual(['vibe', 'chat'])
    expect(split.slots.right.view).toMatchObject({ kind: 'split', ratio: 0.5 })
    const single = layoutReducer(split, { type: 'toggleSplit', panel: 'vibe' })
    expect(shown(single, 'right')).toEqual(['chat'])
  })

  it('toggleSplit never removes the last visible panel', () => {
    const next = layoutReducer(base(), { type: 'toggleSplit', panel: 'vibe' })
    expect(shown(next, 'right')).toEqual(['vibe'])
  })

  it('toggleSplit on a collapsed slot expands it with that single panel', () => {
    const collapsed = layoutReducer(base(), { type: 'collapse', slot: 'right' })
    const next = layoutReducer(collapsed, { type: 'toggleSplit', panel: 'chat' })
    expect(next.slots.right).toMatchObject({ collapsed: false, view: { kind: 'one', panel: 'chat' } })
  })

  it('splits at most two panels and keeps the newly added one visible', () => {
    let layout = layoutReducer(base(), { type: 'move', panel: 'notes', to: 'right' })
    expect(layout.slots.right.panels).toEqual(['vibe', 'chat', 'notes'])
    layout = layoutReducer(layout, { type: 'toggleSplit', panel: 'chat' })
    layout = layoutReducer(layout, { type: 'toggleSplit', panel: 'vibe' })
    expect(shown(layout, 'right')).toHaveLength(2)
    expect(shown(layout, 'right')).toContain('vibe')
  })

  it('moves a panel to another slot, shows it there and repairs the source', () => {
    const next = layoutReducer(base(), { type: 'move', panel: 'chat', to: 'left' })
    expect(next.slots.left.panels).toEqual(['notes', 'pdf', 'video', 'chat'])
    expect(shown(next, 'left')).toEqual(['chat'])
    expect(next.slots.right.panels).toEqual(['vibe'])
    expect(slotOf(next, 'chat')).toBe('left')
  })

  it('moving the visible panel out falls back to the first remaining panel', () => {
    const next = layoutReducer(base(), { type: 'move', panel: 'vibe', to: 'top' })
    expect(next.slots.right.panels).toEqual(['chat'])
    expect(shown(next, 'right')).toEqual(['chat'])
    expect(next.slots.top).toMatchObject({
      panels: ['map', 'vibe'],
      view: { kind: 'one', panel: 'vibe' },
      collapsed: false,
    })
  })

  it('moving the last panel out leaves an empty slot', () => {
    let layout = layoutReducer(base(), { type: 'move', panel: 'vibe', to: 'left' })
    layout = layoutReducer(layout, { type: 'move', panel: 'chat', to: 'left' })
    expect(layout.slots.right.panels).toEqual([])
    expect(layout.slots.right.view).toEqual({ kind: 'none' })
    expect(visiblePanels(layout, 'right')).toEqual([])
  })

  it('moves to a given position', () => {
    const next = layoutReducer(base(), { type: 'move', panel: 'chat', to: 'left', index: 1 })
    expect(next.slots.left.panels).toEqual(['notes', 'chat', 'pdf', 'video'])
  })

  it('reorders inside a slot without changing what is open or collapsed', () => {
    const next = layoutReducer(base(), { type: 'move', panel: 'chat', to: 'right', index: 0 })
    expect(next.slots.right.panels).toEqual(['chat', 'vibe'])
    expect(shown(next, 'right')).toEqual(['vibe'])
    const collapsed = layoutReducer(base(), { type: 'collapse', slot: 'right' })
    const reordered = layoutReducer(collapsed, { type: 'move', panel: 'chat', to: 'right', index: 0 })
    expect(reordered.slots.right.collapsed).toBe(true)
  })

  it('keeps open panels in icon order after a reorder', () => {
    let layout = layoutReducer(base(), { type: 'toggleSplit', panel: 'chat' })
    layout = layoutReducer(layout, { type: 'move', panel: 'chat', to: 'right', index: 0 })
    expect(shown(layout, 'right')).toEqual(['chat', 'vibe'])
  })

  it('collapse and expand only touch the named slot', () => {
    const collapsed = layoutReducer(base(), { type: 'collapse', slot: 'left' })
    expect(collapsed.slots.left.collapsed).toBe(true)
    expect(collapsed.slots.right.collapsed).toBe(false)
    const expanded = layoutReducer(collapsed, { type: 'expand', slot: 'left' })
    expect(expanded.slots.left.collapsed).toBe(false)
  })

  it('collapsing a split slot keeps both panels so expanding shows both again', () => {
    const split = layoutReducer(base(), { type: 'toggleSplit', panel: 'chat' })
    const collapsed = layoutReducer(split, { type: 'collapse', slot: 'right' })
    expect(visiblePanels(collapsed, 'right')).toEqual([])
    expect(shown(collapsed, 'right')).toEqual(['vibe', 'chat'])
    expect(visiblePanels(layoutReducer(collapsed, { type: 'expand', slot: 'right' }), 'right')).toEqual([
      'vibe',
      'chat',
    ])
  })

  it('moving a panel to the end of its own slot reorders it there', () => {
    const next = layoutReducer(base(), { type: 'move', panel: 'vibe', to: 'right' })
    expect(next.slots.right.panels).toEqual(['chat', 'vibe'])
  })

  it('toggleCollapse flips the slot and ignores empty slots', () => {
    const next = layoutReducer(base(), { type: 'toggleCollapse', slot: 'top' })
    expect(next.slots.top.collapsed).toBe(false)
    let layout = layoutReducer(base(), { type: 'move', panel: 'map', to: 'left' })
    layout = layoutReducer(layout, { type: 'toggleCollapse', slot: 'top' })
    expect(layout.slots.top.collapsed).toBe(true)
    expect(layout.slots.top.panels).toEqual([])
  })

  it('starts every slot without a user size, so the width follows the visible panel', () => {
    expect(base().slots.left.size).toBeNull()
    expect(base().slots.right.size).toBeNull()
    expect(base().slots.top.size).toBeNull()
  })

  it('resizes within the slot limits', () => {
    expect(layoutReducer(base(), { type: 'resize', slot: 'right', size: 480 }).slots.right.size).toBe(480)
    expect(layoutReducer(base(), { type: 'resize', slot: 'right', size: 5 }).slots.right.size).toBeGreaterThanOrEqual(
      200,
    )
    expect(layoutReducer(base(), { type: 'resize', slot: 'right', size: 99999 }).slots.right.size).toBeLessThanOrEqual(
      1200,
    )
  })

  it('does not mutate its input', () => {
    const layout = base()
    const frozen = JSON.stringify(layout)
    layoutReducer(layout, { type: 'move', panel: 'chat', to: 'top' })
    layoutReducer(layout, { type: 'toggleSplit', panel: 'chat' })
    expect(JSON.stringify(layout)).toBe(frozen)
  })

  it('restores the default size when a resize carries null', () => {
    const resized = layoutReducer(base(), { type: 'resize', slot: 'right', size: 480 })
    expect(layoutReducer(resized, { type: 'resize', slot: 'right', size: null }).slots.right.size).toBeNull()
  })

  it('reset restores the default layout', () => {
    let layout = layoutReducer(base(), { type: 'move', panel: 'chat', to: 'top' })
    layout = layoutReducer(layout, { type: 'collapse', slot: 'left' })
    expect(layoutReducer(layout, { type: 'reset' })).toEqual(defaultLayout())
  })

  it('restore puts back a layout captured before a reset', () => {
    let layout = layoutReducer(base(), { type: 'move', panel: 'chat', to: 'top' })
    layout = layoutReducer(layout, { type: 'resize', slot: 'left', size: 341 })
    expect(layoutReducer(defaultLayout(), { type: 'restore', layout })).toEqual(layout)
  })
})

describe('split action', () => {
  it('drops a panel into another slot on the second half, after the target icon', () => {
    const next = layoutReducer(base(), { type: 'split', panel: 'notes', target: 'chat', half: 'second' })
    expect(next.slots.right.panels).toEqual(['vibe', 'chat', 'notes'])
    expect(next.slots.right.view).toEqual({ kind: 'split', panels: ['chat', 'notes'], ratio: SPLIT_RATIO_DEFAULT })
    expect(next.slots.right.collapsed).toBe(false)
    expect(next.slots.left).toMatchObject({ panels: ['pdf', 'video'], view: { kind: 'one', panel: 'pdf' } })
  })

  it('drops a panel into another slot on the first half, before the target icon', () => {
    const next = layoutReducer(base(), { type: 'split', panel: 'chat', target: 'notes', half: 'first' })
    expect(next.slots.left.panels).toEqual(['chat', 'notes', 'pdf', 'video'])
    expect(next.slots.left.view).toEqual({ kind: 'split', panels: ['chat', 'notes'], ratio: SPLIT_RATIO_DEFAULT })
    expect(next.slots.right).toMatchObject({ panels: ['vibe'], view: { kind: 'one', panel: 'vibe' } })
  })

  it('keeps the ratio the target slot already had', () => {
    let layout = layoutReducer(base(), { type: 'toggleSplit', panel: 'chat' })
    layout = layoutReducer(layout, { type: 'setSplitRatio', slot: 'right', ratio: 0.3 })
    const next = layoutReducer(layout, { type: 'split', panel: 'notes', target: 'chat', half: 'second' })
    expect(next.slots.right.view).toEqual({ kind: 'split', panels: ['chat', 'notes'], ratio: 0.3 })
  })

  it('repairs the source slot when its only visible panel leaves', () => {
    const shownPdf = layoutReducer(base(), { type: 'activate', panel: 'pdf' })
    const next = layoutReducer(shownPdf, { type: 'split', panel: 'pdf', target: 'vibe', half: 'second' })
    expect(next.slots.left).toMatchObject({ panels: ['notes', 'video'], view: { kind: 'one', panel: 'notes' } })
    expect(next.slots.right.panels).toEqual(['vibe', 'pdf', 'chat'])
    expect(next.slots.right.view).toEqual({ kind: 'split', panels: ['vibe', 'pdf'], ratio: SPLIT_RATIO_DEFAULT })
  })

  it('reorders inside its own slot and opens both panels', () => {
    const after = layoutReducer(base(), { type: 'split', panel: 'chat', target: 'vibe', half: 'second' })
    expect(after.slots.right.panels).toEqual(['vibe', 'chat'])
    expect(after.slots.right.view).toEqual({ kind: 'split', panels: ['vibe', 'chat'], ratio: SPLIT_RATIO_DEFAULT })
    const before = layoutReducer(base(), { type: 'split', panel: 'chat', target: 'vibe', half: 'first' })
    expect(before.slots.right.panels).toEqual(['chat', 'vibe'])
    expect(before.slots.right.view).toEqual({ kind: 'split', panels: ['chat', 'vibe'], ratio: SPLIT_RATIO_DEFAULT })
  })

  it('gives each panel its own room back when a drop reverses the two panels of a split', () => {
    let layout = layoutReducer(base(), { type: 'toggleSplit', panel: 'chat' })
    layout = layoutReducer(layout, { type: 'setSplitRatio', slot: 'right', ratio: 0.7 })
    const next = layoutReducer(layout, { type: 'split', panel: 'vibe', target: 'chat', half: 'second' })
    expect(next.slots.right.panels).toEqual(['chat', 'vibe'])
    expect(next.slots.right.view).toEqual({ kind: 'split', panels: ['chat', 'vibe'], ratio: 0.3 })
  })

  it('keeps the split ratio when a drop leaves the two panels in place', () => {
    let layout = layoutReducer(base(), { type: 'toggleSplit', panel: 'chat' })
    layout = layoutReducer(layout, { type: 'setSplitRatio', slot: 'right', ratio: 0.7 })
    const next = layoutReducer(layout, { type: 'split', panel: 'chat', target: 'vibe', half: 'second' })
    expect(next.slots.right.view).toEqual({ kind: 'split', panels: ['vibe', 'chat'], ratio: 0.7 })
  })

  it('opens a collapsed slot when a panel lands on one of its halves', () => {
    const collapsed = layoutReducer(base(), { type: 'collapse', slot: 'right' })
    const next = layoutReducer(collapsed, { type: 'split', panel: 'chat', target: 'vibe', half: 'second' })
    expect(next.slots.right).toMatchObject({ collapsed: false, view: { kind: 'split', panels: ['vibe', 'chat'] } })
  })

  it('leaves the layout alone when a panel lands on its own half', () => {
    const layout = base()
    expect(layoutReducer(layout, { type: 'split', panel: 'chat', target: 'chat', half: 'first' })).toEqual(layout)
  })
})

describe('setSplitRatio', () => {
  const splitRight = (ratio: number): WorkbenchLayout =>
    layoutReducer(layoutReducer(base(), { type: 'toggleSplit', panel: 'chat' }), {
      type: 'setSplitRatio',
      slot: 'right',
      ratio,
    })

  it('clamps the ratio into the range both panels keep', () => {
    expect(ratioOf(splitRight(0.05), 'right')).toBe(SPLIT_RATIO_RANGE.min)
    expect(ratioOf(splitRight(0.99), 'right')).toBe(SPLIT_RATIO_RANGE.max)
    expect(ratioOf(splitRight(Number.NaN), 'right')).toBe(SPLIT_RATIO_DEFAULT)
  })

  it('keeps the ratio across collapse and expand', () => {
    const collapsed = layoutReducer(splitRight(0.3), { type: 'collapse', slot: 'right' })
    expect(ratioOf(layoutReducer(collapsed, { type: 'expand', slot: 'right' }), 'right')).toBe(0.3)
  })

  it('gives each panel its own room back when the two panels of a split swap places', () => {
    let layout = layoutReducer(base(), { type: 'toggleSplit', panel: 'chat' })
    layout = layoutReducer(layout, { type: 'setSplitRatio', slot: 'right', ratio: 0.7 })
    layout = layoutReducer(layout, { type: 'move', panel: 'chat', to: 'right', index: 0 })
    expect(layout.slots.right.panels).toEqual(['chat', 'vibe'])
    // Vibe Study keeps the 70% it had; Chat takes the place above it with the other 30%.
    expect(layout.slots.right.view).toEqual({ kind: 'split', panels: ['chat', 'vibe'], ratio: 0.3 })
  })

  it('leaves the ratio alone when a reorder keeps the visible panels in place', () => {
    let layout = layoutReducer(base(), { type: 'move', panel: 'notes', to: 'right' })
    layout = layoutReducer(layout, { type: 'toggleSplit', panel: 'vibe' })
    layout = layoutReducer(layout, { type: 'setSplitRatio', slot: 'right', ratio: 0.7 })
    // Vibe Study and Notes stay the two visible panels; Chat moves in front of them.
    layout = layoutReducer(layout, { type: 'move', panel: 'chat', to: 'right', index: 0 })
    expect(layout.slots.right.panels).toEqual(['chat', 'vibe', 'notes'])
    expect(layout.slots.right.view).toEqual({ kind: 'split', panels: ['vibe', 'notes'], ratio: 0.7 })
  })

  it('keeps the ratio when toggleSplit brings in another panel', () => {
    let layout = layoutReducer(base(), { type: 'move', panel: 'notes', to: 'right' })
    layout = layoutReducer(layout, { type: 'toggleSplit', panel: 'vibe' })
    layout = layoutReducer(layout, { type: 'setSplitRatio', slot: 'right', ratio: 0.3 })
    expect(layout.slots.right.view).toEqual({ kind: 'split', panels: ['vibe', 'notes'], ratio: 0.3 })
    layout = layoutReducer(layout, { type: 'toggleSplit', panel: 'chat' })
    expect(layout.slots.right.view).toEqual({ kind: 'split', panels: ['chat', 'notes'], ratio: 0.3 })
  })

  it('ignores a ratio for a slot that is not split', () => {
    const layout = base()
    expect(layoutReducer(layout, { type: 'setSplitRatio', slot: 'left', ratio: 0.3 })).toEqual(layout)
  })
})

describe('ratio across slot changes', () => {
  // Left slot: a Notes+PDF split at 0.7 with the map hidden behind them.
  const splitLeftWithHiddenMap = (): WorkbenchLayout => {
    let layout = layoutReducer(base(), { type: 'move', panel: 'map', to: 'left' })
    layout = layoutReducer(layout, { type: 'activate', panel: 'notes' })
    layout = layoutReducer(layout, { type: 'toggleSplit', panel: 'pdf' })
    return layoutReducer(layout, { type: 'setSplitRatio', slot: 'left', ratio: 0.7 })
  }

  it('keeps the ratio when a hidden panel moves to another slot', () => {
    const layout = layoutReducer(splitLeftWithHiddenMap(), { type: 'move', panel: 'map', to: 'top' })
    expect(layout.slots.left.panels).toEqual(['notes', 'pdf', 'video'])
    expect(layout.slots.left.view).toEqual({ kind: 'split', panels: ['notes', 'pdf'], ratio: 0.7 })
  })

  it('keeps the ratio when a hidden panel is dropped on another slot', () => {
    const layout = layoutReducer(splitLeftWithHiddenMap(), {
      type: 'split',
      panel: 'map',
      target: 'vibe',
      half: 'second',
    })
    expect(layout.slots.left.view).toEqual({ kind: 'split', panels: ['notes', 'pdf'], ratio: 0.7 })
  })
})

describe('split invariant', () => {
  const splitRight = (): WorkbenchLayout => layoutReducer(base(), { type: 'toggleSplit', panel: 'chat' })

  it('drops to a single view whenever one panel of a split leaves', () => {
    const cases: [LayoutAction, SlotId][] = [
      [{ type: 'toggle', panel: 'chat' }, 'right'],
      [{ type: 'move', panel: 'chat', to: 'left' }, 'right'],
      [{ type: 'split', panel: 'vibe', target: 'notes', half: 'second' }, 'right'],
    ]
    for (const [action, slot] of cases) {
      expect(layoutReducer(splitRight(), action).slots[slot].view.kind).toBe('one')
    }
  })

  it('never shows more than two panels in a slot', () => {
    const actions: LayoutAction[] = [
      { type: 'toggleSplit', panel: 'chat' },
      { type: 'move', panel: 'notes', to: 'right' },
      { type: 'toggleSplit', panel: 'notes' },
      { type: 'move', panel: 'map', to: 'right' },
      { type: 'split', panel: 'pdf', target: 'vibe', half: 'first' },
    ]
    let layout = base()
    for (const action of actions) {
      layout = layoutReducer(layout, action)
      for (const slot of ['left', 'right', 'top'] as const) {
        expect(shown(layout, slot).length).toBeLessThanOrEqual(2)
      }
    }
  })
})

describe('hidden panels', () => {
  const savedSplit = (): WorkbenchLayout => {
    let layout = layoutReducer(base(), { type: 'activate', panel: 'notes' })
    layout = layoutReducer(layout, { type: 'toggleSplit', panel: 'pdf' })
    layout = layoutReducer(layout, { type: 'setSplitRatio', slot: 'left', ratio: 0.3 })
    return layoutReducer(layout, { type: 'resize', slot: 'left', size: 512 })
  }

  it('shows the remaining panel of a split alone and restores the split when the hidden panel returns', () => {
    const saved = savedSplit()
    const shown = shownLayout(saved, ['pdf'])
    expect(shown.slots.left.view).toEqual({ kind: 'one', panel: 'notes' })
    expect(shown.slots.left.size).toBe(512)
    expect(saved.slots.left.view).toEqual({ kind: 'split', panels: ['notes', 'pdf'], ratio: 0.3 })
    expect(shownLayout(saved, []).slots.left).toBe(saved.slots.left)
  })

  it('replaces a hidden single panel with the next panel in icon order, wrapping to the start', () => {
    const pdfOnly = layoutReducer(base(), { type: 'activate', panel: 'pdf' })
    expect(shownLayout(pdfOnly, ['pdf']).slots.left.view).toEqual({ kind: 'one', panel: 'video' })
    const videoOnly = layoutReducer(base(), { type: 'activate', panel: 'video' })
    expect(shownLayout(videoOnly, ['video']).slots.left.view).toEqual({ kind: 'one', panel: 'notes' })
    const pdfAndVideoHidden = shownLayout(pdfOnly, ['pdf', 'video'])
    expect(pdfAndVideoHidden.slots.left.view).toEqual({ kind: 'one', panel: 'notes' })
  })

  it('keeps the empty panel in place when every panel of the slot has no content', () => {
    let onlyPdf = layoutReducer(base(), { type: 'move', panel: 'notes', to: 'right' })
    onlyPdf = layoutReducer(onlyPdf, { type: 'move', panel: 'video', to: 'right' })
    onlyPdf = layoutReducer(onlyPdf, { type: 'activate', panel: 'pdf' })
    const shown = shownLayout(onlyPdf, ['pdf'])
    expect(shown.slots.left.view).toEqual({ kind: 'one', panel: 'pdf' })
  })

  it('replaces a split whose panels are both hidden when the slot has another available panel', () => {
    let saved = savedSplit()
    saved = layoutReducer(saved, { type: 'move', panel: 'video', to: 'left' })
    // Left icons: notes, pdf, video; bring the split to PDF + Video.
    saved = layoutReducer(saved, { type: 'move', panel: 'video', to: 'left', index: 1 })
    saved = layoutReducer(saved, { type: 'move', panel: 'pdf', to: 'left', index: 2 })
    saved = layoutReducer(saved, { type: 'activate', panel: 'pdf' })
    saved = layoutReducer(saved, { type: 'toggleSplit', panel: 'video' })
    const shown = shownLayout(saved, ['pdf', 'video'])
    expect(shown.slots.left.view).toEqual({ kind: 'one', panel: 'notes' })
  })

  it('keeps both empty states when a split loses both panels and the slot has nothing else', () => {
    let saved = layoutReducer(base(), { type: 'move', panel: 'notes', to: 'right' })
    saved = layoutReducer(saved, { type: 'move', panel: 'video', to: 'right' })
    saved = layoutReducer(saved, { type: 'activate', panel: 'pdf' })
    saved = layoutReducer(saved, { type: 'move', panel: 'video', to: 'left' })
    saved = layoutReducer(saved, { type: 'activate', panel: 'pdf' })
    saved = layoutReducer(saved, { type: 'toggleSplit', panel: 'video' })
    expect(saved.slots.left.view).toEqual({
      kind: 'split',
      panels: ['pdf', 'video'],
      ratio: SPLIT_RATIO_DEFAULT,
    })
    expect(shownLayout(saved, ['pdf', 'video']).slots.left.view).toEqual(saved.slots.left.view)
  })

  it('keeps the alternative slot positions unchanged while their panel is hidden', () => {
    let saved = layoutReducer(base(), { type: 'move', panel: 'pdf', to: 'right' })
    saved = layoutReducer(saved, { type: 'activate', panel: 'pdf' })
    saved = layoutReducer(saved, { type: 'move', panel: 'notes', to: 'top' })
    saved = layoutReducer(saved, { type: 'activate', panel: 'notes' })
    expect(shownLayout(saved, ['pdf']).slots.right.view).toEqual({ kind: 'one', panel: 'vibe' })
    expect(shownLayout(saved, ['notes']).slots.top.view).toEqual({ kind: 'one', panel: 'map' })
  })

  it('toggle treats the shown replacement as the visible panel and collapses the saved slot', () => {
    const pdfOnly = layoutReducer(base(), { type: 'activate', panel: 'pdf' })
    // The replacement for the hidden PDF in the left slot is the next icon, Video.
    const next = layoutReducer(pdfOnly, { type: 'toggle', panel: 'video' }, ['pdf'])
    expect(next.slots.left.collapsed).toBe(true)
    expect(next.slots.left.view).toEqual({ kind: 'one', panel: 'pdf' })
    expect(shownLayout(next, ['pdf']).slots.left.collapsed).toBe(true)
  })

  it('activate keeps a visible split and shows a not-yet-visible panel alone', () => {
    const split = layoutReducer(base(), { type: 'toggleSplit', panel: 'chat' })
    expect(layoutReducer(split, { type: 'activate', panel: 'vibe' })).toBe(split)
    const pdfOnly = layoutReducer(base(), { type: 'activate', panel: 'pdf' })
    const next = layoutReducer(pdfOnly, { type: 'activate', panel: 'video' }, ['pdf'])
    expect(next.slots.left.view).toEqual({ kind: 'one', panel: 'video' })
  })

  it('toggleSplit works on the shown layout and writes the user choice to the saved layout', () => {
    const split = savedSplit()
    // The hidden PDF leaves Notes alone on screen; Shift+clicking the only visible panel changes nothing.
    expect(layoutReducer(split, { type: 'toggleSplit', panel: 'notes' }, ['pdf'])).toBe(split)
    const splitWithVideo = layoutReducer(split, { type: 'toggleSplit', panel: 'video' }, ['pdf'])
    expect(splitWithVideo.slots.left.view).toEqual({
      kind: 'split',
      panels: ['notes', 'video'],
      ratio: SPLIT_RATIO_DEFAULT,
    })
    const pdfOnly = layoutReducer(base(), { type: 'activate', panel: 'pdf' })
    const splitFromReplacement = layoutReducer(pdfOnly, { type: 'toggleSplit', panel: 'notes' }, ['pdf'])
    expect(splitFromReplacement.slots.left.view).toEqual({
      kind: 'split',
      panels: ['notes', 'video'],
      ratio: SPLIT_RATIO_DEFAULT,
    })
  })

  it('keeps the shown replacement panel when reordering its icon would pick another one', () => {
    const pdfOnly = layoutReducer(
      layoutReducer(base(), { type: 'move', panel: 'pdf', to: 'right', index: 0 }),
      { type: 'activate', panel: 'pdf' },
    )
    expect(pdfOnly.slots.right.panels).toEqual(['pdf', 'vibe', 'chat'])
    expect(shown(pdfOnly, 'right')).toEqual(['pdf'])
    expect(viewPanels(shownLayout(pdfOnly, ['pdf']).slots.right.view)).toEqual(['vibe'])

    const movedVibe = layoutReducer(pdfOnly, { type: 'move', panel: 'vibe', to: 'right', index: 2 }, ['pdf'])
    expect(movedVibe.slots.right.panels).toEqual(['pdf', 'chat', 'vibe'])
    expect(viewPanels(shownLayout(movedVibe, ['pdf']).slots.right.view)).toEqual(['vibe'])
    expect(movedVibe.slots.right.view).toEqual({ kind: 'one', panel: 'vibe' })

    const movedChat = layoutReducer(pdfOnly, { type: 'move', panel: 'chat', to: 'right', index: 1 }, ['pdf'])
    expect(movedChat.slots.right.panels).toEqual(['pdf', 'chat', 'vibe'])
    expect(viewPanels(shownLayout(movedChat, ['pdf']).slots.right.view)).toEqual(['vibe'])
    expect(movedChat.slots.right.view).toEqual({ kind: 'one', panel: 'vibe' })
  })

  it('splits with the shown panel at the default share when the saved split partner is hidden', () => {
    let saved = layoutReducer(base(), { type: 'activate', panel: 'notes' })
    saved = layoutReducer(saved, { type: 'toggleSplit', panel: 'pdf' })
    saved = layoutReducer(saved, { type: 'setSplitRatio', slot: 'left', ratio: 0.3 })
    expect(saved.slots.left.view).toEqual({ kind: 'split', panels: ['notes', 'pdf'], ratio: 0.3 })
    const split = layoutReducer(
      saved,
      { type: 'split', panel: 'map', target: 'notes', half: 'second' },
      ['pdf'],
    )
    expect(split.slots.left.view).toEqual({
      kind: 'split',
      panels: ['notes', 'map'],
      ratio: SPLIT_RATIO_DEFAULT,
    })
  })

  it('leaves the saved layout untouched through collapse, resize and move inside a hidden-panel note', () => {
    const saved = savedSplit()
    const collapsed = layoutReducer(saved, { type: 'collapse', slot: 'left' })
    expect(shownLayout(collapsed, ['pdf']).slots.left.collapsed).toBe(true)
    expect(collapsed.slots.left.view).toEqual(saved.slots.left.view)
    const expanded = layoutReducer(collapsed, { type: 'expand', slot: 'left' })
    const resized = layoutReducer(expanded, { type: 'resize', slot: 'left', size: 480 })
    expect(shownLayout(resized, ['pdf']).slots.left.size).toBe(480)
    expect(shownLayout(resized, ['pdf']).slots.left.view).toEqual({ kind: 'one', panel: 'notes' })
  })
})

describe('split geometry', () => {
  it('stacks the side slots and places the top slot panels side by side', () => {
    expect(SLOT_SPLIT_AXIS).toEqual({ left: 'rows', right: 'rows', top: 'columns' })
  })

  it('keeps the minimum room each panel needs along the axis', () => {
    expect(splitSizes(['notes', 'pdf'], 900, 0.05)).toEqual({ first: MIN_SPLIT_EXTENT.notes, second: 740 })
    expect(splitSizes(['notes', 'pdf'], 900, 0.8)).toEqual({ first: 660, second: MIN_SPLIT_EXTENT.pdf })
    expect(splitSizes(['notes', 'pdf'], 900, 0.2)).toEqual({ first: 180, second: 720 })
  })

  it('splits a slot shorter than both minimums in half', () => {
    expect(splitSizes(['pdf', 'chat'], 300, SPLIT_RATIO_DEFAULT)).toEqual({ first: 150, second: 150 })
    expect(splitSizes(['pdf', 'chat'], 300, 0.1)).toEqual({ first: 150, second: 150 })
  })

  it('fills the slot exactly', () => {
    for (const extent of [400, 601, 900]) {
      for (const ratio of [0, 0.15, 0.5, 0.85, 1]) {
        const { first, second } = splitSizes(['map', 'chat'], extent, ratio)
        expect(first + second).toBe(extent)
        expect(first).toBeGreaterThan(0)
        expect(second).toBeGreaterThan(0)
      }
    }
  })

  it('enforces the share range it reports', () => {
    const panels: [PanelId, PanelId] = ['pdf', 'chat']
    expect(splitShareRange(panels, 800)).toEqual({ min: 0.3, max: 0.75 })
    expect(splitSizes(panels, 800, 0.1)).toEqual({ first: 240, second: 560 })
    expect(splitSizes(panels, 800, 0.9)).toEqual({ first: 600, second: 200 })
    expect(splitSizes(panels, 800, 0.5)).toEqual({ first: 400, second: 400 })
  })

  it('falls back to the stored range for an empty extent', () => {
    expect(splitShareRange(['notes', 'pdf'], 0)).toEqual({ ...SPLIT_RATIO_RANGE })
    expect(splitSizes(['notes', 'pdf'], 0, 0.5)).toEqual({ first: 0, second: 0 })
  })

  it('limits a share to both the room the panels keep and the stored range', () => {
    const panels: [PanelId, PanelId] = ['pdf', 'chat']
    // A tall slot: the panels' 240px and 200px are narrower than the 15% and 85% range.
    expect(splitRatioLimits(panels, 2000)).toEqual({ ...SPLIT_RATIO_RANGE })
    expect(splitSizes(panels, 2000, 0.02)).toEqual({ first: 300, second: 1700 })
    expect(splitSizes(panels, 2000, 0.99)).toEqual({ first: 1700, second: 300 })
    // A 700px slot: the panels' room is the tighter limit.
    expect(splitRatioLimits(panels, 700)).toEqual({ min: 240 / 700, max: 1 - 200 / 700 })
    expect(splitSizes(panels, 700, 0.05)).toEqual({ first: 240, second: 460 })
  })
})

describe('stored layouts', () => {
  it('round-trips through serialization', () => {
    let layout = layoutReducer(base(), { type: 'move', panel: 'chat', to: 'top' })
    layout = layoutReducer(layout, { type: 'toggleSplit', panel: 'map' })
    layout = layoutReducer(layout, { type: 'resize', slot: 'left', size: 333 })
    expect(parseStoredLayout(serializeLayout(layout))).toEqual(layout)
  })

  it.each([null, '', 'not json', '42', 'null', '[]', '{"version":1}', '{"version":1,"slots":7}'])(
    'falls back to the default layout for %j',
    (raw) => {
      expect(parseStoredLayout(raw)).toEqual(defaultLayout())
    },
  )

  it('respects what the user stored, even where it differs from the default', () => {
    const stored = layoutReducer(defaultLayout(), { type: 'toggle', panel: 'vibe' })
    expect(shown(parseStoredLayout(serializeLayout(stored)), 'right')).toEqual(['vibe'])
  })

  it('ignores a malformed deferred view without throwing', () => {
    const stored = JSON.parse(serializeLayout(base()))
    stored.deferred = { right: { panels: ['ghost'], view: { kind: 'split' } } }
    const layout = parseStoredLayout(JSON.stringify(stored))
    expect(layout.slots).toEqual(base().slots)
  })

  it('restores a disabled panel in its old place, view and split state after one save', () => {
    const withoutVibe = TEST_PANEL_METAS.filter((panel) => panel.id !== 'vibe')
    const started = layoutReducer(defaultLayout(), { type: 'toggleSplit', panel: 'vibe' })
    const stored = layoutReducer(started, { type: 'move', panel: 'vibe', to: 'right' })
    const disabled = rawParseStoredLayout(serializeLayout(stored), withoutVibe)
    expect(disabled.slots.right.panels).not.toContain('vibe')
    const restored = rawParseStoredLayout(serializeLayout(disabled), TEST_PANEL_METAS)
    expect(restored).toEqual(stored)
    expect(shown(restored, 'right')).toContain('vibe')
  })

  it.each([
    ['right to top', { type: 'move', panel: 'chat', to: 'top' } as LayoutAction, 'chat', 'top'],
    ['left to right', { type: 'move', panel: 'notes', to: 'right' } as LayoutAction, 'notes', 'right'],
    ['left to top', { type: 'move', panel: 'notes', to: 'top' } as LayoutAction, 'notes', 'top'],
  ])('keeps a panel moved while Vibe is disabled across reload (%s)', (_name, action, panel, target) => {
    const withoutVibe = TEST_PANEL_METAS.filter((item) => item.id !== 'vibe')
    const started = layoutReducer(defaultLayout(), { type: 'toggle', panel: 'vibe' })
    const disabled = rawParseStoredLayout(serializeLayout(started), withoutVibe)
    const moved = rawLayoutReducer(disabled, action as LayoutAction, withoutVibe)
    const reloadedDisabled = rawParseStoredLayout(serializeLayout(moved), withoutVibe)
    expect(rawSlotOf(reloadedDisabled, panel, withoutVibe)).toBe(target)
    const restored = rawParseStoredLayout(serializeLayout(reloadedDisabled), TEST_PANEL_METAS)
    expect(rawSlotOf(restored, panel, TEST_PANEL_METAS)).toBe(target)
    expect(restored.slots.right.panels).toContain('vibe')
  })

  it('keeps a disabled panel hidden across repeated saves until it returns', () => {
    const withoutVibe = TEST_PANEL_METAS.filter((panel) => panel.id !== 'vibe')
    const started = layoutReducer(defaultLayout(), { type: 'toggle', panel: 'vibe' })
    let raw = serializeLayout(started)
    for (let index = 0; index < 3; index++) {
      raw = serializeLayout(rawParseStoredLayout(raw, withoutVibe))
    }
    expect(JSON.parse(raw).slots.right.panels).not.toContain('vibe')
    const restored = rawParseStoredLayout(raw, TEST_PANEL_METAS)
    expect(restored).toEqual(started)
  })

  it('falls back to the default layout for an unknown version', () => {
    const stored = { ...JSON.parse(serializeLayout(base())), version: 99 }
    expect(parseStoredLayout(JSON.stringify(stored))).toEqual(defaultLayout())
  })

  it('falls back to the default layout when a stored layout names only unknown panels', () => {
    const raw = JSON.stringify({
      version: 1,
      slots: {
        left: { panels: ['ghost', 'phantom'], view: { kind: 'one', panel: 'ghost' }, collapsed: false, size: 280 },
        right: { panels: ['specter'], view: { kind: 'one', panel: 'specter' }, collapsed: true, size: 500 },
        top: { panels: [], view: { kind: 'split', panels: ['ghost', 'specter'], ratio: 0.4 }, collapsed: false, size: 200 },
      },
    })
    const layout = parseStoredLayout(raw)
    const fallback = defaultLayout()
    expect(layout.slots.left.panels).toEqual(fallback.slots.left.panels)
    expect(layout.slots.right.panels).toEqual(fallback.slots.right.panels)
    expect(layout.slots.top.panels).toEqual(fallback.slots.top.panels)
    expect(shown(layout, 'left')).toEqual(['notes'])
    expect(shown(layout, 'right')).toEqual(['vibe'])
    expect(shown(layout, 'top')).toEqual(['map'])
  })

  it('drops unknown panel ids and repairs open panels', () => {
    const stored = JSON.parse(serializeLayout(base()))
    stored.slots.right.panels = ['ghost', 'chat', 'chat']
    stored.slots.right.view = { kind: 'one', panel: 'ghost' }
    const layout = parseStoredLayout(JSON.stringify(stored))
    expect(layout.slots.right.panels).toEqual(['chat', 'vibe'])
    expect(shown(layout, 'right')).toEqual(['chat'])
  })

  it('restores missing panels to their default slot', () => {
    const stored = JSON.parse(serializeLayout(base()))
    stored.slots.left.panels = ['notes', 'pdf']
    stored.slots.right.panels = ['chat']
    stored.slots.right.view = { kind: 'one', panel: 'chat' }
    stored.slots.top.panels = []
    stored.slots.top.view = { kind: 'none' }
    const layout = parseStoredLayout(JSON.stringify(stored))
    expect(slotOf(layout, 'video')).toBe('left')
    expect(layout.slots.left.panels).toEqual(['notes', 'pdf', 'video'])
    expect(slotOf(layout, 'vibe')).toBe('right')
    expect(slotOf(layout, 'map')).toBe('top')
    expect(shown(layout, 'right')).toEqual(['chat'])
  })

  it('keeps a panel that appears in two slots only in the first one', () => {
    const stored = JSON.parse(serializeLayout(base()))
    stored.slots.right.panels = ['notes', 'vibe', 'chat']
    const layout = parseStoredLayout(JSON.stringify(stored))
    expect(slotOf(layout, 'notes')).toBe('left')
    expect(layout.slots.right.panels).toEqual(['vibe', 'chat'])
  })

  it('repairs bad sizes, flags and oversized open lists', () => {
    const stored = JSON.parse(serializeLayout(base()))
    stored.slots.left.size = 'wide'
    stored.slots.right.size = -4
    stored.slots.right.collapsed = 'yes'
    stored.slots.right.view = { kind: 'split', panels: ['vibe', 'chat', 'notes'], ratio: 0.5 }
    const layout = parseStoredLayout(JSON.stringify(stored))
    expect(layout.slots.left.size).toBeNull()
    expect(layout.slots.right.size).toBeGreaterThan(0)
    expect(layout.slots.right.collapsed).toBe(false)
    expect(shown(layout, 'right')).toEqual(['vibe', 'chat'])
  })
})

describe('stored splits', () => {
  it('round-trips a custom ratio and a side-by-side split', () => {
    let layout = layoutReducer(base(), { type: 'toggleSplit', panel: 'pdf' })
    layout = layoutReducer(layout, { type: 'setSplitRatio', slot: 'left', ratio: 0.3 })
    layout = layoutReducer(layout, { type: 'move', panel: 'chat', to: 'top' })
    layout = layoutReducer(layout, { type: 'toggleSplit', panel: 'map' })
    const restored = parseStoredLayout(serializeLayout(layout))
    expect(restored.slots.left.view).toEqual({ kind: 'split', panels: ['notes', 'pdf'], ratio: 0.3 })
    expect(restored.slots.top.view).toEqual({ kind: 'split', panels: ['map', 'chat'], ratio: SPLIT_RATIO_DEFAULT })
    expect(restored).toEqual(layout)
  })

  it('restores a dev-branch layout with a flat open list as a 50/50 split', () => {
    const raw = JSON.stringify({
      version: 1,
      slots: {
        left: { panels: ['notes', 'pdf'], open: ['notes', 'pdf'], collapsed: false, size: null },
        right: { panels: ['vibe', 'chat'], open: ['vibe'], collapsed: false, size: null },
        top: { panels: ['map'], open: ['map'], collapsed: true, size: null },
      },
    })
    const layout = parseStoredLayout(raw)
    expect(layout.slots.left.view).toEqual({ kind: 'split', panels: ['notes', 'pdf'], ratio: SPLIT_RATIO_DEFAULT })
    expect(layout.slots.right.view).toEqual({ kind: 'one', panel: 'vibe' })
    expect(layout.slots.top).toMatchObject({ view: { kind: 'one', panel: 'map' }, collapsed: true })
  })

  it('repairs a view whose kind or panels do not fit the slot', () => {
    const restored = (view: unknown) => {
      const stored = JSON.parse(serializeLayout(base()))
      stored.slots.left.view = view
      return parseStoredLayout(JSON.stringify(stored)).slots.left.view
    }
    expect(restored({ kind: 'split', panels: ['vibe', 'chat'], ratio: 0.4 })).toEqual({ kind: 'one', panel: 'notes' })
    expect(restored({ kind: 'hover' })).toEqual({ kind: 'one', panel: 'notes' })
  })

  it('pulls a stored ratio into the range both panels keep', () => {
    const restored = (ratio: number | undefined) => {
      const stored = JSON.parse(serializeLayout(base()))
      stored.slots.left.view = { kind: 'split', panels: ['notes', 'pdf'], ratio }
      return parseStoredLayout(JSON.stringify(stored)).slots.left.view
    }
    expect(restored(0.02)).toEqual({ kind: 'split', panels: ['notes', 'pdf'], ratio: SPLIT_RATIO_RANGE.min })
    expect(restored(0.99)).toEqual({ kind: 'split', panels: ['notes', 'pdf'], ratio: SPLIT_RATIO_RANGE.max })
    expect(restored(undefined)).toEqual({ kind: 'split', panels: ['notes', 'pdf'], ratio: SPLIT_RATIO_DEFAULT })
  })
})

describe('allocateExtents', () => {
  const pdfAndChat = (): WorkbenchLayout =>
    layoutReducer(layoutReducer(base(), { type: 'activate', panel: 'pdf' }), { type: 'activate', panel: 'chat' })
  const notesAndChat = (): WorkbenchLayout => layoutReducer(base(), { type: 'activate', panel: 'chat' })
  const noteWidth = (width: number, extents: { left: number; right: number }, layout: WorkbenchLayout) =>
    width -
    2 * RAIL_WIDTH -
    (visiblePanels(layout, 'left').length > 0 ? extents.left : 0) -
    (visiblePanels(layout, 'right').length > 0 ? extents.right : 0)

  it('keeps the note at its minimum while the PDF takes the rest of the room at 1440px', () => {
    const layout = pdfAndChat()
    const extents = allocateExtents(layout, 1440)
    expect(extents).toMatchObject({ left: 432, right: 360, top: 240 })
    expect(noteWidth(1440, extents, layout)).toBe(NOTE_MIN_WIDTH)
  })

  it('gives the PDF its full 45% when the right side is collapsed', () => {
    const layout = layoutReducer(pdfAndChat(), { type: 'collapse', slot: 'right' })
    const extents = allocateExtents(layout, 1440)
    expect(extents.left).toBe(648)
    expect(noteWidth(1440, extents, layout)).toBeGreaterThanOrEqual(NOTE_MIN_WIDTH)
  })

  it('opens the mind map tall enough to read and keeps a height the user dragged to', () => {
    const layout = layoutReducer(base(), { type: 'activate', panel: 'map' })
    expect(allocateExtents(layout, 1440).top).toBe(500)
    layout.slots.top.size = 200
    expect(allocateExtents(layout, 1440).top).toBe(200)
  })

  it('keeps default widths for the note list and Chat when they fit', () => {
    expect(allocateExtents(notesAndChat(), 1440)).toMatchObject({ left: 300, right: 360 })
  })

  it('keeps the note at 560px with the default Notes and Vibe Study layout at 1280px', () => {
    const layout = base()
    const extents = allocateExtents(layout, 1280)
    expect(extents).toMatchObject({ left: 300, right: 332 })
    expect(noteWidth(1280, extents, layout)).toBe(NOTE_MIN_WIDTH)
    expect(extents.left).toBeGreaterThanOrEqual(220)
    expect(extents.right).toBeGreaterThanOrEqual(250)
  })

  it('shrinks the PDF to its minimum first, then Chat, before the note gives up room at 1280px', () => {
    const layout = pdfAndChat()
    const extents = allocateExtents(layout, 1280)
    expect(extents).toMatchObject({ left: 360, right: 272 })
    expect(noteWidth(1280, extents, layout)).toBe(NOTE_MIN_WIDTH)
  })

  it('shrinks Chat before the note list when both fit only by shrinking at 1280px', () => {
    expect(allocateExtents(notesAndChat(), 1280)).toMatchObject({ left: 300, right: 332 })
  })

  it('stops at the slot minimums at 1024px, where the note column has to give way', () => {
    expect(allocateExtents(notesAndChat(), 1024)).toMatchObject({ left: 220, right: 250 })
    expect(allocateExtents(pdfAndChat(), 1024)).toMatchObject({ left: 360, right: 250 })
  })

  it('clamps a size the user dragged to so the note keeps its minimum', () => {
    const layout = layoutReducer(notesAndChat(), { type: 'resize', slot: 'right', size: 900 })
    const extents = allocateExtents(layout, 1440)
    expect(extents).toMatchObject({ left: 300, right: 492 })
    expect(noteWidth(1440, extents, layout)).toBe(NOTE_MIN_WIDTH)
  })

  it('keeps a dragged size that fits, whichever panel the slot shows', () => {
    let layout = layoutReducer(base(), { type: 'resize', slot: 'left', size: 333 })
    layout = layoutReducer(layout, { type: 'activate', panel: 'pdf' })
    expect(allocateExtents(layout, 1920).left).toBe(333)
  })
})
