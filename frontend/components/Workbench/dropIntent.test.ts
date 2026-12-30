import { describe, expect, it } from 'vitest'
import {
  halfDndId,
  halfFromDndId as rawHalfFromDndId,
  iconDndId,
  panelDndId,
  panelFromDndId as rawPanelFromDndId,
  resolveDrop as rawResolveDrop,
  shortcutAction as rawShortcutAction,
  slotDndId,
} from './dropIntent'
import { defaultLayout as rawDefaultLayout } from './workbenchLayout'
import { TEST_PANEL_METAS } from '../../test/workbenchFixture'

const layout = rawDefaultLayout(TEST_PANEL_METAS)
const halfFromDndId = (id: unknown) => rawHalfFromDndId(id, TEST_PANEL_METAS)
const panelFromDndId = (id: unknown) => rawPanelFromDndId(id, TEST_PANEL_METAS)
const resolveDrop = (layout: any, active: unknown, over: unknown) => rawResolveDrop(layout, active, over, TEST_PANEL_METAS)
const shortcutAction = (layout: any, panel: string, event: any) => rawShortcutAction(layout, panel, event, TEST_PANEL_METAS)

describe('drop ids', () => {
  it('round-trips the panel and the half a drop landed on', () => {
    expect(halfFromDndId(halfDndId('pdf', 'first'))).toEqual({ panel: 'pdf', half: 'first' })
    expect(halfFromDndId(halfDndId('chat', 'second'))).toEqual({ panel: 'chat', half: 'second' })
  })

  it('ignores ids that do not name a half', () => {
    expect(halfFromDndId('half:pdf')).toBeNull()
    expect(halfFromDndId('half:pdf:third')).toBeNull()
    expect(halfFromDndId('icon:pdf')).toBeNull()
    expect(halfFromDndId(undefined)).toBeNull()
  })

  it('reads a panel title drag the same as an icon drag', () => {
    expect(panelFromDndId(panelDndId('pdf'))).toBe('pdf')
    expect(panelFromDndId(panelDndId('ghost'))).toBeNull()
    expect(resolveDrop(layout, panelDndId('chat'), halfDndId('vibe', 'second'))).toEqual({
      type: 'split',
      panel: 'chat',
      target: 'vibe',
      half: 'second',
    })
    expect(resolveDrop(layout, panelDndId('chat'), slotDndId('left'))).toEqual({
      type: 'move',
      panel: 'chat',
      to: 'left',
    })
  })

  it('ignores ids that name no panel of the workbench', () => {
    expect(panelFromDndId('icon:ghost')).toBeNull()
    expect(halfFromDndId('half:ghost:first')).toBeNull()
    expect(resolveDrop(layout, iconDndId('chat'), 'icon:ghost')).toBeNull()
    expect(resolveDrop(layout, iconDndId('chat'), 'half:ghost:first')).toBeNull()
  })
})

describe('resolveDrop', () => {
  it('splits the target slot when dropped on a half of a panel', () => {
    expect(resolveDrop(layout, iconDndId('notes'), halfDndId('chat', 'second'))).toEqual({
      type: 'split',
      panel: 'notes',
      target: 'chat',
      half: 'second',
    })
    expect(resolveDrop(layout, iconDndId('pdf'), halfDndId('notes', 'first'))).toEqual({
      type: 'split',
      panel: 'pdf',
      target: 'notes',
      half: 'first',
    })
  })

  it('ignores a drop on a half of the panel being dragged', () => {
    expect(resolveDrop(layout, iconDndId('chat'), halfDndId('chat', 'first'))).toBeNull()
    expect(resolveDrop(layout, iconDndId('chat'), halfDndId('chat', 'second'))).toBeNull()
  })

  it('appends to a slot when dropped on its rail', () => {
    expect(resolveDrop(layout, iconDndId('chat'), slotDndId('top'))).toEqual({ type: 'move', panel: 'chat', to: 'top' })
  })

  it("appends to the end of its own slot when dropped on that slot's rail", () => {
    expect(resolveDrop(layout, iconDndId('vibe'), slotDndId('right'))).toEqual({
      type: 'move',
      panel: 'vibe',
      to: 'right',
    })
  })

  it('takes the position of the icon it is dropped on', () => {
    expect(resolveDrop(layout, iconDndId('chat'), iconDndId('pdf'))).toEqual({
      type: 'move',
      panel: 'chat',
      to: 'left',
      index: 1,
    })
  })

  it('uses the measured position for both a rail gap and an icon', () => {
    for (const over of [slotDndId('left'), iconDndId('pdf')]) {
      const action = rawResolveDrop(layout, panelDndId('chat'), over, TEST_PANEL_METAS, () => 2)
      expect(action).toEqual({ type: 'move', panel: 'chat', to: 'left', index: 2 })
    }
  })

  it('ignores a drop on itself, outside any target, or from an unknown source', () => {
    expect(resolveDrop(layout, iconDndId('chat'), iconDndId('chat'))).toBeNull()
    expect(resolveDrop(layout, iconDndId('chat'), undefined)).toBeNull()
    expect(resolveDrop(layout, iconDndId('chat'), 'slot:bottom')).toBeNull()
    expect(resolveDrop(layout, 'something', slotDndId('left'))).toBeNull()
  })
})

describe('shortcutAction', () => {
  const press = (code: string, mods = { altKey: true, shiftKey: true }) => ({ code, ...mods })

  it('moves to a rail only when the panel is somewhere else', () => {
    expect(shortcutAction(layout, 'chat', press('KeyL'))).toEqual({ type: 'move', panel: 'chat', to: 'left' })
    expect(shortcutAction(layout, 'chat', press('KeyR'))).toBeNull()
    expect(shortcutAction(layout, 'chat', press('KeyT'))).toEqual({ type: 'move', panel: 'chat', to: 'top' })
  })

  it('reorders one step and stops at the ends', () => {
    expect(shortcutAction(layout, 'pdf', press('ArrowUp'))).toEqual({
      type: 'move',
      panel: 'pdf',
      to: 'left',
      index: 0,
    })
    expect(shortcutAction(layout, 'notes', press('ArrowUp'))).toBeNull()
    expect(shortcutAction(layout, 'notes', press('ArrowDown'))).toEqual({
      type: 'move',
      panel: 'notes',
      to: 'left',
      index: 1,
    })
    expect(shortcutAction(layout, 'pdf', press('ArrowDown'))).toEqual({
      type: 'move',
      panel: 'pdf',
      to: 'left',
      index: 2,
    })
    expect(shortcutAction(layout, 'video', press('ArrowDown'))).toBeNull()
  })

  it('needs both Alt and Shift', () => {
    expect(shortcutAction(layout, 'chat', press('KeyL', { altKey: true, shiftKey: false }))).toBeNull()
    expect(shortcutAction(layout, 'chat', press('KeyL', { altKey: false, shiftKey: true }))).toBeNull()
  })
})
