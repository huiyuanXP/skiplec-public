import { describe, expect, it } from 'vitest'
import {
  defaultLayout as rawDefaultLayout,
  layoutReducer as rawLayoutReducer,
  type LayoutAction,
} from '../../components/Workbench/workbenchLayout'
import { urlPanelAfter as rawUrlPanelAfter, urlPanelOf as rawUrlPanelOf } from './workbenchUrlPanel'
import { TEST_PANEL_METAS, TEST_URL_PANELS } from '../../test/workbenchFixture'

const defaultLayout = (placeholders?: readonly string[]) => rawDefaultLayout(TEST_PANEL_METAS, placeholders)
const layoutReducer = (layout: any, action: LayoutAction) => rawLayoutReducer(layout, action, TEST_PANEL_METAS)
const urlPanelAfter = (action: LayoutAction, next: any, current?: string) => rawUrlPanelAfter(action, next, current, TEST_URL_PANELS)
const urlPanelOf = (layout: any, preferred?: string) => rawUrlPanelOf(layout, TEST_URL_PANELS, preferred)

const run = (action: LayoutAction, current?: 'chat' | 'vibe' | 'map', from = defaultLayout([])) =>
  urlPanelAfter(action, layoutReducer(from, action), current)

describe('urlPanelOf', () => {
  it('names the visible workbench panel, preferring the one just acted on', () => {
    const split = layoutReducer(defaultLayout([]), { type: 'toggleSplit', panel: 'chat' })
    expect(urlPanelOf(split, 'vibe')).toBe('vibe')
    expect(urlPanelOf(split)).toBe('chat')
  })

  it('names nothing when no vibe, chat or map panel is visible', () => {
    const collapsed = layoutReducer(defaultLayout([]), { type: 'collapse', slot: 'right' })
    expect(urlPanelOf(collapsed)).toBeUndefined()
  })

  it('names the map when it is the only visible one', () => {
    const open = layoutReducer(layoutReducer(defaultLayout([]), { type: 'collapse', slot: 'right' }), {
      type: 'expand',
      slot: 'top',
    })
    expect(urlPanelOf(open)).toBe('map')
  })
})

describe('urlPanelAfter', () => {
  it('names a panel the user opened', () => {
    expect(run({ type: 'toggle', panel: 'chat' })).toEqual({ panel: 'chat' })
    expect(run({ type: 'activate', panel: 'vibe' })).toEqual({ panel: 'vibe' })
  })

  it('clears the name when the user closes the named panel', () => {
    expect(run({ type: 'toggle', panel: 'vibe' }, 'vibe')).toEqual({ panel: undefined })
    expect(run({ type: 'collapse', slot: 'right' }, 'vibe')).toEqual({ panel: undefined })
  })

  it('hands the name to another visible panel when the named one closes', () => {
    const withMap = layoutReducer(defaultLayout([]), { type: 'expand', slot: 'top' })
    expect(run({ type: 'collapse', slot: 'right' }, 'vibe', withMap)).toEqual({ panel: 'map' })
  })

  it('follows a panel dragged to another slot', () => {
    expect(run({ type: 'move', panel: 'chat', to: 'left' })).toEqual({ panel: 'chat' })
  })

  it('updates the name when a move hides the named panel', () => {
    expect(run({ type: 'move', panel: 'notes', to: 'right' }, 'vibe')).toEqual({ panel: undefined })
  })

  it('leaves the URL alone for the note list and the source PDF', () => {
    expect(run({ type: 'toggle', panel: 'notes' })).toBeNull()
    expect(run({ type: 'activate', panel: 'pdf' })).toBeNull()
    expect(run({ type: 'activate', panel: 'pdf' }, 'vibe')).toBeNull()
  })

  it('names the panel a side expands to, and names the panel the default layout shows on reset', () => {
    const collapsed = layoutReducer(defaultLayout([]), { type: 'collapse', slot: 'right' })
    expect(run({ type: 'toggleCollapse', slot: 'right' }, undefined, collapsed)).toEqual({ panel: 'vibe' })
    expect(run({ type: 'reset' }, 'chat')).toEqual({ panel: 'vibe' })
    expect(run({ type: 'reset' }, 'vibe')).toEqual({ panel: 'vibe' })
  })

  it('does not touch the URL for resizing', () => {
    expect(run({ type: 'resize', slot: 'right', size: 500 }, 'vibe')).toBeNull()
  })
})
