import { describe, expect, it } from 'vitest'
import {
  createToolbarEditorState,
  moveToolbarRow,
  serializeToolbarEditorState,
  setToolbarRowChecked,
  toolbarDocumentsEqual,
} from './toolbarEditor'
import { DEFAULT_TOOLBAR_PREFERENCES, migrateToolbarPreferences } from './toolbarPreferences'
import { DEFAULT_FLOATING_ACTIONS, DEFAULT_TOP_ACTIONS } from './actions/registry'

describe('toolbarEditor', () => {
  it('creates top and floating rows in preference order with every default action checked', () => {
    const state = createToolbarEditorState(DEFAULT_TOOLBAR_PREFERENCES)
    expect(state.top.map((row) => row.id)).toEqual([...DEFAULT_TOP_ACTIONS])
    expect(state.floating.map((row) => row.id)).toEqual([...DEFAULT_FLOATING_ACTIONS])
    expect(state.top.every((row) => row.checked)).toBe(true)
    expect(state.floating.every((row) => row.checked)).toBe(true)
    expect(state.top.find((row) => row.id === 'select')).toMatchObject({ checked: true, fixed: true })
    expect(state.top.find((row) => row.id === 'full-text-translation')).toMatchObject({
      checked: true,
      fixed: false,
      positionFixed: true,
    })
    expect(state.hidden).toEqual([])
  })

  it('toggles each surface independently and keeps the fixed top action enabled', () => {
    const initial = createToolbarEditorState(DEFAULT_TOOLBAR_PREFERENCES)
    const hiddenTop = setToolbarRowChecked(initial, 'top', 'highlight', false)
    expect(hiddenTop.top.find((row) => row.id === 'highlight')?.checked).toBe(false)
    expect(hiddenTop.floating.find((row) => row.id === 'highlight')?.checked).toBe(true)
    expect(setToolbarRowChecked(initial, 'top', 'select', false)).toBe(initial)

    const serialized = serializeToolbarEditorState(hiddenTop)
    expect(serialized.top).not.toContain('highlight')
    expect(serialized.floating).toContain('highlight')
    const normalized = createToolbarEditorState(serialized)
    const reopened = createToolbarEditorState(serialized)
    expect(reopened.top.map((row) => row.id)).toEqual(normalized.top.map((row) => row.id))
    expect(reopened.top.find((row) => row.id === 'highlight')?.checked).toBe(false)
    expect(reopened.top.at(-1)?.id).toBe('highlight')
  })

  it('moves unchecked rows to the end and matches the reloaded order', () => {
    const initial = createToolbarEditorState(DEFAULT_TOOLBAR_PREFERENCES)
    const withoutTranslate = setToolbarRowChecked(initial, 'top', 'translate-selection', false)
    const withoutBoth = setToolbarRowChecked(withoutTranslate, 'top', 'highlight', false)
    const normalized = createToolbarEditorState(serializeToolbarEditorState(withoutBoth))
    const reopened = createToolbarEditorState(serializeToolbarEditorState(normalized))
    expect(normalized.top.map((row) => row.id)).toEqual(reopened.top.map((row) => row.id))
    expect(normalized.top.slice(-2).map((row) => row.id)).toEqual(['translate-selection', 'highlight'])
    expect(normalized.top.find((row) => row.id === 'highlight')?.checked).toBe(false)
    expect(normalized.top.find((row) => row.id === 'translate-selection')?.checked).toBe(false)
  })

  it('keeps non-editor hidden actions and converts editor hidden entries into unchecked rows', () => {
    const state = createToolbarEditorState(
      migrateToolbarPreferences({
        version: 1,
        top: ['select', 'highlight'],
        floating: ['copy', 'format'],
        hidden: ['erase-highlight', 'copy'],
      }),
    )
    expect(state.hidden).toEqual(['erase-highlight'])
    expect(state.floating.find((row) => row.id === 'copy')?.checked).toBe(false)
    expect(serializeToolbarEditorState(state).hidden).toEqual(['erase-highlight'])

    const enabled = setToolbarRowChecked(state, 'floating', 'copy', true)
    expect(serializeToolbarEditorState(enabled).floating).toContain('copy')
    expect(serializeToolbarEditorState(enabled).hidden).toEqual(['erase-highlight'])
  })

  it('moves rows within one surface and ignores missing or unchanged targets', () => {
    const state = createToolbarEditorState(DEFAULT_TOOLBAR_PREFERENCES)
    const moved = moveToolbarRow(state, 'floating', 'copy', 'highlight')
    expect(moved.floating.map((row) => row.id).slice(0, 2)).toEqual(['copy', 'highlight'])
    expect(moved.top).toBe(state.top)
    expect(moveToolbarRow(state, 'floating', 'copy', 'copy')).toBe(state)
    expect(moveToolbarRow(state, 'floating', 'copy', null)).toBe(state)
    expect(toolbarDocumentsEqual(serializeToolbarEditorState(state), DEFAULT_TOOLBAR_PREFERENCES)).toBe(true)
  })

  it('serializes only checked rows and keeps the fixed select action first when absent from input', () => {
    const state = createToolbarEditorState(
      migrateToolbarPreferences({ version: 1, top: ['highlight'], floating: ['format'], hidden: [] }),
    )
    expect(state.top.map((row) => row.id).slice(0, 2)).toEqual(['select', 'highlight'])
    const serialized = serializeToolbarEditorState(state)
    expect(serialized.top).toEqual(['select', 'highlight'])
    expect(serialized.floating).toEqual(['format'])
  })
})
