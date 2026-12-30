/**
 * Page-by-page reveal of a whiteboard drawing. The app's concept-map layout writes `data-step`:
 * `data-step="2"` appears from page 2 on, `data-step="2-3"` only on pages 2 to 3. Saved diagrams
 * may also carry `data-step="2-3"` and `data-say="n"`, revealed by the same rules; the narration
 * `data-say="n"` is shown on page n and faded afterwards.
 */

export interface StepRange {
  from: number
  /** Last page the element shows on; Infinity when it stays. */
  to: number
}

export function parseStepRange(value: string): StepRange | null {
  const match = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(value)
  if (!match) return null
  const from = Number(match[1])
  return { from, to: match[2] ? Number(match[2]) : Infinity }
}

/** Opacity of the narration of page `say` while page `page` is shown. */
export function sayOpacity(say: number, page: number): number {
  if (page < say) return 0
  return page === say ? 1 : 0.28
}

export function applyStepVisibility(root: Element, page: number): void {
  for (const element of root.querySelectorAll<SVGElement>('[data-step], [data-say]')) {
    const range = parseStepRange(element.getAttribute('data-step') ?? '')
    const visible = !range || (page >= range.from && page <= range.to)
    const say = Number(element.getAttribute('data-say') ?? NaN)
    const opacity = visible ? (Number.isFinite(say) ? sayOpacity(say, page) : 1) : 0
    element.style.opacity = String(opacity)
    // Opacity alone leaves future labels clickable and accessible.
    element.style.visibility = opacity ? '' : 'hidden'
    if (opacity) element.removeAttribute('aria-hidden')
    else element.setAttribute('aria-hidden', 'true')
  }
}

/** Whether the drawing narrates its own pages (`data-say`), so the panel need not repeat them. */
export function drawingNarrates(svg: string): boolean {
  return /data-say\s*=/.test(svg)
}
