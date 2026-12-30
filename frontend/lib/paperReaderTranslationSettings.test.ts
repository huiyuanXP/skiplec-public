import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiService } from '../services/api'
import type { PaperReaderTranslationOptionsResponse } from '../services/api/types'
import {
  DEFAULT_PAPER_READER_TRANSLATION_SETTINGS,
  PAPER_READER_TRANSLATION_SETTINGS_CHANGED_EVENT,
  PAPER_READER_TRANSLATION_SETTINGS_MIGRATION_KEY,
  PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY,
  countEnglishWhitespaceWords,
  loadPaperReaderTranslationSettings,
  persistPaperReaderTranslationSettings,
  savePaperReaderTranslationSettings,
} from './paperReaderTranslationSettings'

vi.mock('../services/api', () => ({
  apiService: {
    getPaperReaderTranslationOptions: vi.fn(),
    savePaperReaderTranslationOptions: vi.fn(),
  },
}))

const saveOptions = vi.mocked(apiService.savePaperReaderTranslationOptions)

describe('paperReaderTranslationSettings', () => {
  beforeEach(() => {
    window.localStorage.clear()
    saveOptions.mockReset()
  })

  it('loads defaults when no paper reader translation settings are stored', () => {
    expect(loadPaperReaderTranslationSettings()).toEqual(DEFAULT_PAPER_READER_TRANSLATION_SETTINGS)
    expect(DEFAULT_PAPER_READER_TRANSLATION_SETTINGS.translateMineruNonTranslatableText).toBe(false)
  })

  it('normalizes saved numeric thresholds and broadcasts changes', () => {
    const listener = vi.fn()
    window.addEventListener(PAPER_READER_TRANSLATION_SETTINGS_CHANGED_EVENT, listener)

    const saved = savePaperReaderTranslationSettings({
      translateTables: false,
      translateMineruNonTranslatableText: false,
      tableSkipWordThreshold: 3.8,
      forceTranslateTableHeaderEdges: false,
    })

    expect(saved).toEqual({
      translateTables: false,
      translateMineruNonTranslatableText: false,
      tableSkipWordThreshold: 3,
      forceTranslateTableHeaderEdges: false,
    })
    expect(JSON.parse(window.localStorage.getItem(PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY) ?? '{}')).toEqual(
      saved,
    )
    expect(listener).toHaveBeenCalled()

    window.removeEventListener(PAPER_READER_TRANSLATION_SETTINGS_CHANGED_EVENT, listener)
  })

  it('resets a stored enabled bypass once and keeps a later opt-in', () => {
    window.localStorage.setItem(
      PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        translateTables: true,
        translateMineruNonTranslatableText: true,
        tableSkipWordThreshold: 3,
        forceTranslateTableHeaderEdges: true,
      }),
    )

    const migrated = loadPaperReaderTranslationSettings()

    expect(migrated.translateMineruNonTranslatableText).toBe(false)
    expect(JSON.parse(window.localStorage.getItem(PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY) ?? '{}')).toMatchObject(
      { translateMineruNonTranslatableText: false },
    )
    expect(window.localStorage.getItem(PAPER_READER_TRANSLATION_SETTINGS_MIGRATION_KEY)).toBe('1')

    savePaperReaderTranslationSettings({ ...migrated, translateMineruNonTranslatableText: true })
    expect(loadPaperReaderTranslationSettings().translateMineruNonTranslatableText).toBe(true)
  })

  it('sends only changed fields and updates local settings after the server confirms', async () => {
    const original = {
      ...DEFAULT_PAPER_READER_TRANSLATION_SETTINGS,
      translateMineruNonTranslatableText: true,
    }
    window.localStorage.setItem(PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY, JSON.stringify(original))
    window.localStorage.setItem(PAPER_READER_TRANSLATION_SETTINGS_MIGRATION_KEY, '1')
    const listener = vi.fn()
    window.addEventListener(PAPER_READER_TRANSLATION_SETTINGS_CHANGED_EVENT, listener)
    try {
      const failed = Promise.withResolvers<PaperReaderTranslationOptionsResponse>()
      saveOptions.mockReturnValueOnce(failed.promise)
      const firstSave = persistPaperReaderTranslationSettings({
        translateTables: false,
        tableSkipWordThreshold: 4.9,
      })
      expect(saveOptions).toHaveBeenLastCalledWith({
        translate_tables: false,
        table_skip_word_threshold: 4,
      })
      expect(loadPaperReaderTranslationSettings()).toEqual(original)
      expect(listener).not.toHaveBeenCalled()
      const rejection = expect(firstSave).rejects.toThrow('offline')
      failed.reject(new Error('offline'))
      await rejection
      expect(loadPaperReaderTranslationSettings()).toEqual(original)
      expect(listener).not.toHaveBeenCalled()

      saveOptions.mockResolvedValueOnce({
        translate_tables: false,
        translate_mineru_non_translatable_text: true,
        table_skip_word_threshold: 4,
        force_translate_table_header_edges: true,
      })
      const saved = await persistPaperReaderTranslationSettings({
        translateTables: false,
        tableSkipWordThreshold: 4.9,
      })
      expect(saved).toEqual({
        translateTables: false,
        translateMineruNonTranslatableText: true,
        tableSkipWordThreshold: 4,
        forceTranslateTableHeaderEdges: true,
      })
      expect(JSON.parse(window.localStorage.getItem(PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY) ?? '{}')).toEqual(
        saved,
      )
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener(PAPER_READER_TRANSLATION_SETTINGS_CHANGED_EVENT, listener)
    }
  })

  it('counts words using English whitespace tokenization', () => {
    expect(countEnglishWhitespaceWords('')).toBe(0)
    expect(countEnglishWhitespaceWords('  GPT-4  outperforms GPT-3.5  ')).toBe(3)
    expect(countEnglishWhitespaceWords('A/B-test')).toBe(1)
    expect(countEnglishWhitespaceWords('中文内容')).toBe(1)
  })
})
