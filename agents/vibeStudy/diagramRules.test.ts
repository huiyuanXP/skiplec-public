import { describe, expect, it } from 'vitest'
import { diagramIssue } from './diagramRules.ts'

const MARKER =
  '<defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0 0 L8 4 L0 8 z" style="fill:var(--vs-ink)"/></marker></defs>'

const BOX_A = '<rect x="20" y="20" width="260" height="60" style="stroke:var(--vs-ink)"/>'
const BOX_B = '<rect x="320" y="20" width="260" height="60" style="stroke:var(--vs-ink)"/>'
const ARROW =
  '<path d="M280 50 L320 50" style="fill:none;stroke:var(--vs-ink);stroke-width:2" marker-end="url(#arrow)"/>'

function svg(body: string): string {
  return `<svg viewBox="0 0 600 200">${MARKER}${body}</svg>`
}

describe('diagramIssue', () => {
  it('accepts boxes joined by an arrow and boxes without any arrow', () => {
    expect(diagramIssue(svg(BOX_A + BOX_B + ARROW))).toBeNull()
    expect(diagramIssue(svg(BOX_A + BOX_B))).toBeNull()
  })

  it('reads single-quoted attributes and does not mistake rx, x1 or data-x for x', () => {
    const markup =
      '<svg viewBox="0 0 600 200">' +
      "<defs><marker id='arrow' markerWidth='8' markerHeight='8'></marker></defs>" +
      "<rect rx='5' data-x='999' x='20' y='20' width='260' height='60'/>" +
      "<rect x1='999' x='320' y='20' width='260' height='60'/>" +
      "<path d='M280 50 L320 50' marker-end='url(#arrow)'/>" +
      '</svg>'
    expect(diagramIssue(markup)).toBeNull()
  })

  it('rejects circles, ellipses and polygons', () => {
    expect(diagramIssue(svg(`${BOX_A}<circle cx="10" cy="10" r="4"/>`))).toBe('Diagram draws a <circle>')
    expect(diagramIssue(svg(`${BOX_A}<ellipse cx="10" cy="10" rx="4" ry="2"/>`))).toBe('Diagram draws a <ellipse>')
    expect(diagramIssue(svg(`${BOX_A}<polygon points="0,0 10,0 5,10"/>`))).toBe('Diagram draws a <polygon>')
  })

  it('requires every connector to point at a defined marker through marker-end or marker-start', () => {
    expect(diagramIssue(svg(`${BOX_A}${BOX_B}<path d="M280 50 L320 50"/>`))).toBe(
      'Diagram has a <path> without an arrowhead',
    )
    expect(diagramIssue(svg(`${BOX_A}${BOX_B}<line x1="280" y1="50" x2="320" y2="50"/>`))).toBe(
      'Diagram has a <line> without an arrowhead',
    )
    expect(
      diagramIssue(svg(`${BOX_A}${BOX_B}<polyline points="280,50 320,50"/>`)),
    ).toBe('Diagram has a <polyline> without an arrowhead')
    expect(
      diagramIssue(
        svg(`${BOX_A}${BOX_B}<path d="M280 50 L320 50" marker-end="url(#missing)"/>`),
      ),
    ).toBe('Diagram has a <path> without an arrowhead')
    expect(
      diagramIssue(svg(`${BOX_A}${BOX_B}<path d="M320 50 L280 50" marker-start="url(#arrow)"/>`)),
    ).toBeNull()
  })

  it('applies the same arrowhead, box and transform rules to lines and polylines', () => {
    expect(diagramIssue(svg(`${BOX_A}${BOX_B}<line x1="280" y1="50" x2="320" y2="50" marker-end="url(#arrow)"/>`))).toBeNull()
    expect(
      diagramIssue(
        svg(`${BOX_A}${BOX_B}<polyline points="280,50 320,50" marker-end="url(#arrow)"/>`),
      ),
    ).toBeNull()
    expect(
      diagramIssue(svg(`${BOX_A}${BOX_B}<line x1="280" y1="50" x2="320" y2="50" marker-end="url(#missing)"/>`)),
    ).toBe('Diagram has a <line> without an arrowhead')
    expect(
      diagramIssue(svg(`${BOX_A}${BOX_B}<polyline points="280,50 320,50" marker-end="url(#missing)"/>`)),
    ).toBe('Diagram has a <polyline> without an arrowhead')
    expect(
      diagramIssue(svg(`${BOX_A}${BOX_B}<line x1="280" y1="50" x2="400" y2="150" marker-end="url(#arrow)"/>`)),
    ).toBe('Diagram has an arrow that connects no box')
    expect(
      diagramIssue(svg(`${BOX_A}${BOX_B}<polyline points="280,50 400,150" marker-end="url(#arrow)"/>`)),
    ).toBe('Diagram has an arrow that connects no box')
    expect(
      diagramIssue(
        svg(`${BOX_A}${BOX_B}<polyline points="280,50 320,50" marker-end="url(#arrow)" transform="scale(1)"/>`),
      ),
    ).toBe('Diagram uses a transform')
  })

  it('rejects the panel with two diagonal lines that have no arrowheads', () => {
    const markup = svg(
      BOX_A +
        BOX_B +
        '<line x1="120" y1="110" x2="480" y2="190" style="stroke:var(--vs-ink)"/>' +
        '<line x1="120" y1="190" x2="480" y2="110" style="stroke:var(--vs-ink)"/>',
    )
    expect(diagramIssue(markup)).toBe('Diagram has a <line> without an arrowhead')
  })

  it('rejects transform attributes on g, rect, line, path and polyline', () => {
    expect(diagramIssue(svg(`<g transform="translate(10 10)">${BOX_A}${BOX_B}${ARROW}</g>`))).toBe(
      'Diagram uses a transform',
    )
    expect(diagramIssue(svg(`${BOX_A}<rect x="20" y="120" width="10" height="10" transform="scale(1)"/>`))).toBe(
      'Diagram uses a transform',
    )
    expect(
      diagramIssue(svg(`${BOX_A}${BOX_B}<path d="M280 50 L320 50" marker-end="url(#arrow)" transform="translate(1)"/>`)),
    ).toBe('Diagram uses a transform')
    expect(
      diagramIssue(svg(`${BOX_A}${BOX_B}<line x1="280" y1="50" x2="320" y2="50" marker-end="url(#arrow)" transform="rotate(0)"/>`)),
    ).toBe('Diagram uses a transform')
  })

  it('rejects an arrow whose end leaves every box or joins the same box on both sides', () => {
    expect(
      diagramIssue(svg(`${BOX_A}${BOX_B}<path d="M200 100 L400 100" marker-end="url(#arrow)"/>`)),
    ).toBe('Diagram has an arrow that connects no box')
    expect(
      diagramIssue(svg(`${BOX_A}${BOX_B}<path d="M100 20 L200 20" marker-end="url(#arrow)"/>`)),
    ).toBe('Diagram has an arrow that connects no box')
    expect(
      diagramIssue(svg(`${BOX_A}${BOX_B}<path d="M280 50 L500 150" marker-end="url(#arrow)"/>`)),
    ).toBe('Diagram has an arrow that connects no box')
  })

  it('rejects the panel with three head-to-tail vectors floating between the boxes', () => {
    const vectors =
      '<path d="M260 120 L340 150" marker-end="url(#arrow)"/>' +
      '<path d="M340 150 L260 180" marker-end="url(#arrow)"/>' +
      '<path d="M260 180 L340 120" marker-end="url(#arrow)"/>'
    expect(diagramIssue(svg(BOX_A + BOX_B + vectors))).toBe('Diagram has an arrow that connects no box')
  })

  it('reads relative path commands', () => {
    const markup =
      '<svg viewBox="0 0 100 200">' +
      MARKER +
      '<rect x="0" y="80" width="20" height="20"/>' +
      '<rect x="0" y="110" width="20" height="20"/>' +
      '<path d="m10 90 v28" marker-end="url(#arrow)"/>' +
      '</svg>'
    expect(diagramIssue(markup)).toBeNull()
  })

  it('accepts a bent path that touches two boxes at its ends', () => {
    const markup = svg(
      '<rect x="20" y="320" width="270" height="70"/>' +
        '<rect x="310" y="20" width="270" height="70"/>' +
        '<path d="M290 355 L300 355 L300 55 L308 55" marker-end="url(#arrow)"/>',
    )
    expect(diagramIssue(markup)).toBeNull()
  })

  it('accepts a polyline that touches two boxes at its ends', () => {
    const markup = svg(
      '<rect x="20" y="320" width="270" height="70"/>' +
        '<rect x="310" y="20" width="270" height="70"/>' +
        '<polyline points="290,355 300,355 300,55 308,55" marker-end="url(#arrow)"/>',
    )
    expect(diagramIssue(markup)).toBeNull()
  })

  it('rejects a path whose commands cannot be parsed', () => {
    expect(
      diagramIssue(svg(`${BOX_A}${BOX_B}<path d="M10 10 L20" marker-end="url(#arrow)"/>`)),
    ).toBe('Diagram has an arrow that connects no box')
    expect(
      diagramIssue(svg(`${BOX_A}${BOX_B}<path d="10 10" marker-end="url(#arrow)"/>`)),
    ).toBe('Diagram has an arrow that connects no box')
  })

  it('ignores paths and circles held by a marker inside defs', () => {
    const markup =
      '<svg viewBox="0 0 600 200">' +
      '<defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">' +
      '<circle cx="4" cy="4" r="4"/><path d="M0 0 L8 4 L0 8 z"/><path d="M0 0 L8 8"/>' +
      '</marker></defs>' +
      BOX_A +
      BOX_B +
      ARROW +
      '</svg>'
    expect(diagramIssue(markup)).toBeNull()
  })

  it('ignores comments and supports every path command in absolute and relative form', () => {
    const absolute = svg(
      BOX_A +
        BOX_B +
        '<!-- <circle r="1"/> -->' +
        '<path d="M280 50 L290 50 H292 V55 C295 55 300 58 305 55 S312 52 315 52 Q317 52 318 51 T319 50 A1 1 0 0 1 320 50" marker-end="url(#arrow)"/>',
    )
    expect(diagramIssue(absolute)).toBeNull()
    const relative = svg(
      BOX_A +
        BOX_B +
        '<path d="m280 50 l10 0 h5 v5 c2 0 5 2 8 2 s5 -2 8 -2 q2 0 3 -1 t2 -1 a1 1 0 0 1 4 0" marker-end="url(#arrow)"/>',
    )
    expect(diagramIssue(relative)).toBeNull()
    const closed = svg(
      '<rect x="20" y="100" width="260" height="60"/>' +
        '<rect x="290" y="100" width="260" height="60"/>' +
        '<path d="M285 130 L300 130 Z" marker-end="url(#arrow)"/>',
    )
    expect(diagramIssue(closed)).toBeNull()
  })
})
