/** Highlight colors and labels shared by every annotation surface. */
export const HIGHLIGHT_COLORS = [
  { color: 'yellow', label: 'Yellow highlight' },
  { color: 'green', label: 'Green highlight' },
  { color: 'blue', label: 'Blue highlight' },
  { color: 'pink', label: 'Pink highlight' },
  { color: 'purple', label: 'Purple highlight' },
] as const

export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number]['color']

/** CSS Custom Highlight names used to paint note highlights without touching the document. */
export const NOTE_HIGHLIGHT_NAME_PREFIX = 'note-highlight-'

export function noteHighlightName(color: HighlightColor): string {
  return `${NOTE_HIGHLIGHT_NAME_PREFIX}${color}`
}

const COLORS = new Set<string>(HIGHLIGHT_COLORS.map(({ color }) => color))

export function isHighlightColor(value: unknown): value is HighlightColor {
  return typeof value === 'string' && COLORS.has(value)
}
