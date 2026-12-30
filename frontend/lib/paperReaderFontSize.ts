export const PAPER_READER_FONT_SIZE_STORAGE_KEY = 'paper-reader-font-size'
export const DEFAULT_PAPER_READER_FONT_SIZE = 15
export const MIN_PAPER_READER_FONT_SIZE = 12
export const MAX_PAPER_READER_FONT_SIZE = 24
const PAPER_READER_FONT_SIZE_STEP = 1

export function clampPaperReaderFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_PAPER_READER_FONT_SIZE
  const rounded = Math.round(value)
  return Math.min(MAX_PAPER_READER_FONT_SIZE, Math.max(MIN_PAPER_READER_FONT_SIZE, rounded))
}

export function stepPaperReaderFontSize(current: number, direction: -1 | 1): number {
  return clampPaperReaderFontSize(clampPaperReaderFontSize(current) + direction * PAPER_READER_FONT_SIZE_STEP)
}

function resolveDefaultStorage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function loadPaperReaderFontSize(storage: Pick<Storage, 'getItem'> | null = resolveDefaultStorage()): number {
  if (!storage) return DEFAULT_PAPER_READER_FONT_SIZE
  try {
    const raw = storage.getItem(PAPER_READER_FONT_SIZE_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return DEFAULT_PAPER_READER_FONT_SIZE
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return DEFAULT_PAPER_READER_FONT_SIZE
    return clampPaperReaderFontSize(parsed)
  } catch {
    return DEFAULT_PAPER_READER_FONT_SIZE
  }
}

export function savePaperReaderFontSize(
  size: number,
  storage: Pick<Storage, 'setItem'> | null = resolveDefaultStorage(),
): { size: number; saved: boolean } {
  const clamped = clampPaperReaderFontSize(size)
  if (!storage) return { size: clamped, saved: false }
  try {
    storage.setItem(PAPER_READER_FONT_SIZE_STORAGE_KEY, String(clamped))
    return { size: clamped, saved: true }
  } catch {
    return { size: clamped, saved: false }
  }
}
