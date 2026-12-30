import { afterEach, describe, expect, it, vi } from 'vitest'
import { isSettingsItemCollapsed, saveSettingsItemCollapsed } from './settingsCollapse'

const key = 'skiplec.settings.collapsed:alice'

describe('settings collapse storage', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('merges changes to different items with the latest state from other tabs', () => {
    saveSettingsItemCollapsed('alice', 'providers', true)
    saveSettingsItemCollapsed('alice', 'profiles', true)
    expect(localStorage.getItem(key)).toBe('["providers","profiles"]')

    localStorage.setItem(key, '["providers","profiles","mineru"]')
    saveSettingsItemCollapsed('alice', 'profiles', false)
    expect(localStorage.getItem(key)).toBe('["providers","mineru"]')
  })

  it('scopes preferences to the encoded username and skips anonymous storage', () => {
    saveSettingsItemCollapsed('a/b', 'profiles', true)
    expect(localStorage.getItem('skiplec.settings.collapsed:a%2Fb')).toBe('["profiles"]')
    expect(isSettingsItemCollapsed('a/b', 'profiles')).toBe(true)
    expect(isSettingsItemCollapsed('alice', 'profiles')).toBe(false)
    saveSettingsItemCollapsed(undefined, 'profiles', true)
    expect(isSettingsItemCollapsed(undefined, 'profiles')).toBe(false)
    expect(localStorage.length).toBe(1)
  })

  it.each(['{', '{}', '["profiles",42]'])('starts expanded and recovers from %s', (value) => {
    localStorage.setItem(key, value)
    expect(isSettingsItemCollapsed('alice', 'profiles')).toBe(false)
    saveSettingsItemCollapsed('alice', 'providers', true)
    expect(localStorage.getItem(key)).toBe('["providers"]')
  })

  it('starts expanded and preserves existing preferences when reads fail', () => {
    localStorage.setItem(key, '["profiles"]')
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('Storage unavailable')
    })
    expect(isSettingsItemCollapsed('alice', 'profiles')).toBe(false)
    saveSettingsItemCollapsed('alice', 'providers', true)
    read.mockRestore()
    expect(localStorage.getItem(key)).toBe('["profiles"]')
  })
})
