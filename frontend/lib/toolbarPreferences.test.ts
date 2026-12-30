import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_TOOLBAR_PREFERENCES,
  LEGACY_TOOLBAR_PREFERENCES_STORAGE_KEY,
  loadStoredToolbarPreferences,
  migrateToolbarPreferences,
  preferencesToServerDocument,
  toolbarPreferencesStorageKey,
  writeStoredToolbarPreferences,
} from './toolbarPreferences'

describe('toolbar preferences', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  it('returns versioned defaults for missing or invalid data', () => {
    const missing = migrateToolbarPreferences(null)
    expect(missing).toEqual(DEFAULT_TOOLBAR_PREFERENCES)
    expect(missing.version).toBe(1)
    expect(missing.top).toContain('select')
    expect(missing.floating).toContain('highlight')
    expect(missing.hidden).toEqual([])
    expect(migrateToolbarPreferences('broken')).toEqual(DEFAULT_TOOLBAR_PREFERENCES)
    expect(migrateToolbarPreferences([])).toEqual(DEFAULT_TOOLBAR_PREFERENCES)
  })

  it('migrates a version 0 document to version 1 and fills new top defaults', () => {
    const migrated = migrateToolbarPreferences({
      version: 0,
      top: ['highlight', 'select', 'unknown-action', 'highlight'],
      floating: ['save-knowledge', 'ask-vibe'],
      hidden: ['copy', 'not-real'],
    })
    expect(migrated.version).toBe(1)
    expect(migrated.top.slice(0, 2)).toEqual(['highlight', 'select'])
    expect(migrated.top).toContain('translate-selection')
    expect(migrated.floating).toEqual(['save-knowledge', 'ask-vibe'])
    expect(migrated.hidden).toEqual(['copy'])
    expect(migrateToolbarPreferences({ version: 0 }).floating).toEqual(DEFAULT_TOOLBAR_PREFERENCES.floating)
  })

  it('keeps explicit current lists while dropping unknown, duplicate and cross-surface ids', () => {
    const normalized = migrateToolbarPreferences({
      version: 1,
      top: ['translate-selection', 'save-knowledge', 'select', 'save-knowledge', 'annotate'],
      floating: ['copy', 'select', 'format', 'format', 'unknown'],
      hidden: ['ask-vibe', 'ask-vibe', 'bogus', 'close-image'],
    })
    expect(normalized).toEqual({
      version: 1,
      top: ['translate-selection', 'save-knowledge', 'select', 'annotate'],
      floating: ['copy', 'format'],
      hidden: ['ask-vibe'],
    })
    expect(migrateToolbarPreferences({ version: 1, top: [] }).top).toEqual(['select'])
  })

  it('keeps the fixed top action at its chosen position and adds it when absent', () => {
    expect(migrateToolbarPreferences({ version: 1, top: ['highlight', 'select', 'annotate'] }).top).toEqual([
      'highlight',
      'select',
      'annotate',
    ])
    expect(migrateToolbarPreferences({ version: 1, top: ['highlight', 'annotate'] }).top).toEqual([
      'select',
      'highlight',
      'annotate',
    ])
  })

  it('normalizes server documents and serializes the same shape', () => {
    const server = migrateToolbarPreferences({
      version: 1,
      top: ['select', 'highlight'],
      floating: ['highlight'],
      hidden: ['format'],
    })
    expect(server.top).toEqual(['select', 'highlight'])
    expect(preferencesToServerDocument(server)).toEqual({
      version: 1,
      top: ['select', 'highlight'],
      floating: ['highlight'],
      hidden: ['format'],
    })
  })

  it('persists and reloads scoped user preferences, tolerating corrupt values', () => {
    expect(loadStoredToolbarPreferences('alice').found).toBe(false)
    const stored = writeStoredToolbarPreferences('alice', {
      version: 1,
      top: ['select', 'highlight'],
      floating: ['format', 'highlight'],
      hidden: ['copy'],
    })
    expect(stored.version).toBe(1)
    expect(loadStoredToolbarPreferences('alice')).toEqual({ preferences: stored, found: true })
    expect(loadStoredToolbarPreferences('bob').found).toBe(false)
    window.localStorage.setItem(toolbarPreferencesStorageKey('alice'), '{not json')
    expect(loadStoredToolbarPreferences('alice')).toEqual({
      preferences: DEFAULT_TOOLBAR_PREFERENCES,
      found: false,
    })
  })

  it('deletes an unscoped legacy cache without treating it as any user copy', () => {
    window.localStorage.setItem(
      LEGACY_TOOLBAR_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ version: 0, top: ['select'], floating: ['highlight'], hidden: [] }),
    )
    expect(loadStoredToolbarPreferences('bob')).toEqual({
      preferences: DEFAULT_TOOLBAR_PREFERENCES,
      found: false,
    })
    expect(window.localStorage.getItem(LEGACY_TOOLBAR_PREFERENCES_STORAGE_KEY)).toBeNull()
  })

  it('keeps working when browser storage throws', () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    try {
      expect(loadStoredToolbarPreferences('alice').found).toBe(false)
      expect(writeStoredToolbarPreferences('alice', DEFAULT_TOOLBAR_PREFERENCES)).toEqual(
        DEFAULT_TOOLBAR_PREFERENCES,
      )
    } finally {
      getItem.mockRestore()
      setItem.mockRestore()
    }
  })
})
