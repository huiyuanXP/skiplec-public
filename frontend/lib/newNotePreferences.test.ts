import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  OUTPUT_LANGUAGES,
  defaultOutputLanguage,
  getNewNoteLanguage,
  getNewNoteTermsAccepted,
  setNewNoteLanguage,
  setNewNoteTermsAccepted,
} from './newNotePreferences'

beforeEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('defaultOutputLanguage', () => {
  it('uses Chinese for Chinese interface languages', () => {
    expect(defaultOutputLanguage('zh')).toBe('中文')
    expect(defaultOutputLanguage('zh-CN')).toBe('中文')
  })

  it('uses English for other or unknown interface languages', () => {
    expect(defaultOutputLanguage('en')).toBe('English')
    expect(defaultOutputLanguage(undefined)).toBe('English')
  })
})

describe('new note language preference', () => {
  it('returns null until the user chooses a language', () => {
    expect(getNewNoteLanguage()).toBeNull()
  })

  it('remembers a supported language', () => {
    setNewNoteLanguage('Deutsch')
    expect(getNewNoteLanguage()).toBe('Deutsch')
  })

  it('treats a stored value outside the language list as unchosen', () => {
    localStorage.setItem('skiplec.newNoteLanguage', 'Klingon')
    expect(getNewNoteLanguage()).toBeNull()
    expect(OUTPUT_LANGUAGES.map(({ value }) => value)).toContain('中文')
  })

  it('falls back to the default when storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    expect(getNewNoteLanguage()).toBeNull()
    expect(() => setNewNoteLanguage('English')).not.toThrow()
  })
})

describe('new note terms preference', () => {
  it('starts unaccepted and stays accepted after confirmation', () => {
    expect(getNewNoteTermsAccepted()).toBe(false)
    setNewNoteTermsAccepted()
    expect(getNewNoteTermsAccepted()).toBe(true)
  })

  it('falls back to unanswered when storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    expect(getNewNoteTermsAccepted()).toBe(false)
    expect(() => setNewNoteTermsAccepted()).not.toThrow()
  })
})
