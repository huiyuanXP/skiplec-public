import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_PAPER_READER_FONT_SIZE,
  MAX_PAPER_READER_FONT_SIZE,
  MIN_PAPER_READER_FONT_SIZE,
  PAPER_READER_FONT_SIZE_STORAGE_KEY,
  clampPaperReaderFontSize,
  loadPaperReaderFontSize,
  savePaperReaderFontSize,
  stepPaperReaderFontSize,
} from './paperReaderFontSize'

describe('paperReaderFontSize', () => {
  it('clamps and rounds numeric values within supported bounds', () => {
    expect(clampPaperReaderFontSize(15)).toBe(15)
    expect(clampPaperReaderFontSize(16.6)).toBe(17)
    expect(clampPaperReaderFontSize(8)).toBe(MIN_PAPER_READER_FONT_SIZE)
    expect(clampPaperReaderFontSize(40)).toBe(MAX_PAPER_READER_FONT_SIZE)
    expect(clampPaperReaderFontSize(Number.NaN)).toBe(DEFAULT_PAPER_READER_FONT_SIZE)
    expect(clampPaperReaderFontSize(Number.POSITIVE_INFINITY)).toBe(DEFAULT_PAPER_READER_FONT_SIZE)
  })

  it('steps font size up and down without exceeding bounds', () => {
    expect(stepPaperReaderFontSize(15, 1)).toBe(16)
    expect(stepPaperReaderFontSize(15, -1)).toBe(14)
    expect(stepPaperReaderFontSize(MIN_PAPER_READER_FONT_SIZE, -1)).toBe(MIN_PAPER_READER_FONT_SIZE)
    expect(stepPaperReaderFontSize(MAX_PAPER_READER_FONT_SIZE, 1)).toBe(MAX_PAPER_READER_FONT_SIZE)
  })

  it('loads valid saved sizes and falls back on missing, invalid, or throwing storage', () => {
    const emptyStorage = { getItem: vi.fn(() => null) }
    expect(loadPaperReaderFontSize(emptyStorage)).toBe(DEFAULT_PAPER_READER_FONT_SIZE)

    const validStorage = { getItem: vi.fn(() => '19') }
    expect(loadPaperReaderFontSize(validStorage)).toBe(19)
    expect(validStorage.getItem).toHaveBeenCalledWith(PAPER_READER_FONT_SIZE_STORAGE_KEY)

    expect(loadPaperReaderFontSize({ getItem: () => '99' })).toBe(MAX_PAPER_READER_FONT_SIZE)
    expect(loadPaperReaderFontSize({ getItem: () => '4' })).toBe(MIN_PAPER_READER_FONT_SIZE)
    expect(loadPaperReaderFontSize({ getItem: () => '' })).toBe(DEFAULT_PAPER_READER_FONT_SIZE)
    expect(loadPaperReaderFontSize({ getItem: () => 'abc' })).toBe(DEFAULT_PAPER_READER_FONT_SIZE)
    expect(loadPaperReaderFontSize({ getItem: () => 'Infinity' })).toBe(DEFAULT_PAPER_READER_FONT_SIZE)
    expect(
      loadPaperReaderFontSize({
        getItem: () => {
          throw new Error('denied')
        },
      }),
    ).toBe(DEFAULT_PAPER_READER_FONT_SIZE)
    expect(loadPaperReaderFontSize(null)).toBe(DEFAULT_PAPER_READER_FONT_SIZE)
  })

  it('reports when the clamped size was saved', () => {
    const setItem = vi.fn()
    expect(savePaperReaderFontSize(28, { setItem })).toEqual({ size: MAX_PAPER_READER_FONT_SIZE, saved: true })
    expect(setItem).toHaveBeenCalledWith(PAPER_READER_FONT_SIZE_STORAGE_KEY, String(MAX_PAPER_READER_FONT_SIZE))
  })

  it('keeps the preview size when storage is missing or rejects the write', () => {
    const throwingStorage = {
      setItem: vi.fn(() => {
        throw new Error('quota')
      }),
    }
    expect.soft(savePaperReaderFontSize(8, null)).toEqual({ size: MIN_PAPER_READER_FONT_SIZE, saved: false })
    expect(savePaperReaderFontSize(18, throwingStorage)).toEqual({ size: 18, saved: false })
  })
})
