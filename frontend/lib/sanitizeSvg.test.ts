import { describe, expect, it } from 'vitest'
import { sanitizeSvg } from './sanitizeSvg'

/** Mounts sanitized markup in a live document and reports whether anything could run or load. */
function inspect(svg: string, prefix = 'd1') {
  const host = document.createElement('div')
  host.innerHTML = sanitizeSvg(svg, prefix)
  const all = Array.from(host.querySelectorAll('*'))
  return {
    html: host.innerHTML,
    tags: all.map((element) => element.tagName.toLowerCase()),
    attrs: all.flatMap((element) => Array.from(element.attributes).map((attribute) => attribute.name.toLowerCase())),
  }
}

describe('sanitizeSvg', () => {
  it('keeps a themed diagram: shapes, text, markers, CSS-variable styles and step attributes', () => {
    const svg = `<svg viewBox="0 0 720 300">
      <defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="3"><path d="M0,0 L8,3 L0,6"/></marker></defs>
      <g data-step="2"><rect x="10" y="10" width="120" height="40" rx="6" style="fill:var(--accent-soft);stroke:var(--accent)"/>
      <text x="20" y="35" font-size="15" text-anchor="middle"><tspan font-weight="bold">TLB</tspan> caches</text></g>
      <g data-say="2"><line x1="0" y1="0" x2="50" y2="50" marker-end="url(#arrow)" stroke="#333"/></g>
    </svg>`

    const { html, tags } = inspect(svg)

    expect(tags).toEqual(
      expect.arrayContaining(['svg', 'defs', 'marker', 'path', 'g', 'rect', 'text', 'tspan', 'line']),
    )
    expect(html).toContain('viewBox="0 0 720 300"')
    expect(html).toContain('fill:var(--accent-soft)')
    expect(html).toContain('data-step="2"')
    expect(html).toContain('data-say="2"')
    expect(html).toContain('marker-end="url(#d1-arrow)"')
    expect(html).toContain('id="d1-arrow"')
  })

  it('drops font-family so labels take the page fonts', () => {
    const { html } = inspect('<svg><text font-family="Arial" style="font-family:serif;font-size:12px">直</text></svg>')
    expect(html).toBe('<svg><text style="font-size:12px">直</text></svg>')
  })

  it('keeps the app layout marker on a concept-map root', () => {
    const { html } = inspect('<svg viewBox="0 0 10 10" data-layout="concept-map"><rect width="5" height="5"/></svg>')

    expect(html).toContain('data-layout="concept-map"')
  })

  it('removes class so page utility classes cannot restyle the app from inside a drawing', () => {
    const { html, attrs } = inspect(
      '<svg class="fixed inset-0 z-50 h-screen w-screen" viewBox="0 0 10 10"><rect class="absolute" width="5" height="5"/></svg>',
    )

    expect(attrs).not.toContain('class')
    expect(html).not.toContain('fixed')
  })

  it('keeps the words of labels, including text split across tspans', () => {
    const host = document.createElement('div')
    host.innerHTML = sanitizeSvg(
      '<svg viewBox="0 0 10 10"><text x="1" y="5">交互树 (tree)</text><text x="1" y="8"><tspan>TLB</tspan> caches</text></svg>',
      'd1',
    )

    expect(Array.from(host.querySelectorAll('text')).map((element) => element.textContent)).toEqual([
      '交互树 (tree)',
      'TLB caches',
    ])
  })

  it('removes script elements and their content', () => {
    const { html, tags } = inspect(
      '<svg viewBox="0 0 10 10"><script>alert(1)</script><rect width="5" height="5"/></svg>',
    )

    expect(tags).not.toContain('script')
    expect(html).not.toContain('alert(1)')
    expect(tags).toContain('rect')
  })

  it('removes event handler attributes everywhere', () => {
    const { attrs, html } = inspect(
      '<svg onload="alert(1)" viewBox="0 0 10 10"><rect onclick="alert(2)" onmouseover="alert(3)" width="5" height="5"/><text onfocus="alert(4)">x</text></svg>',
    )

    expect(attrs.filter((name) => name.startsWith('on'))).toEqual([])
    expect(html).not.toContain('alert(')
  })

  it('removes foreignObject with the HTML it carries', () => {
    const { tags, html } = inspect(
      '<svg viewBox="0 0 10 10"><foreignObject width="10" height="10"><div onclick="alert(1)"><iframe src="https://evil.example"></iframe><img src=x onerror="alert(2)"></div></foreignObject></svg>',
    )

    expect(tags).not.toContain('foreignobject')
    expect(tags).not.toContain('iframe')
    expect(tags).not.toContain('img')
    expect(tags).not.toContain('div')
    expect(html).not.toContain('evil.example')
  })

  it('removes links, including xlink:href and href with javascript: URLs', () => {
    const { tags, attrs, html } = inspect(
      '<svg xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10"><a xlink:href="javascript:alert(1)"><text>click</text></a><a href="javascript:alert(2)"><rect width="5" height="5"/></a><use href="data:image/svg+xml,&lt;svg onload=alert(3)&gt;"/><use xlink:href="https://evil.example/x.svg#a"/></svg>',
    )

    expect(tags).not.toContain('a')
    expect(tags).not.toContain('use')
    expect(attrs).not.toContain('href')
    expect(attrs).not.toContain('xlink:href')
    expect(html.toLowerCase()).not.toContain('javascript:')
    expect(html).not.toContain('evil.example')
  })

  it('removes external images', () => {
    const { tags, html } = inspect(
      '<svg viewBox="0 0 10 10"><image href="https://evil.example/track.png" width="5" height="5"/><image xlink:href="http://evil.example/p.png"/><rect width="5" height="5"/></svg>',
    )

    expect(tags).not.toContain('image')
    expect(html).not.toContain('evil.example')
  })

  it('removes style elements and external CSS references', () => {
    const { tags, html } = inspect(
      '<svg viewBox="0 0 10 10"><style>@import url(https://evil.example/x.css); rect{fill:url(https://evil.example/f)}</style><rect style="fill:url(https://evil.example/f);stroke:red" width="5" height="5"/></svg>',
    )

    expect(tags).not.toContain('style')
    expect(html).not.toContain('evil.example')
    expect(html).not.toContain('@import')
    expect(html).toContain('stroke:red')
  })

  it('drops style declarations outside the presentation allow-list', () => {
    const { html } = inspect(
      '<svg viewBox="0 0 10 10"><rect style="fill:red;behavior:url(x.htc);-moz-binding:url(x);background:url(javascript:alert(1));position:fixed;width:expression(alert(1))" width="5" height="5"/></svg>',
    )

    expect(html).toContain('fill:red')
    expect(html).not.toContain('behavior')
    expect(html).not.toContain('binding')
    expect(html).not.toContain('javascript')
    expect(html).not.toContain('position')
    expect(html).not.toContain('expression')
  })

  it('removes SVG animation elements that can set an href at runtime', () => {
    const { tags, html } = inspect(
      '<svg viewBox="0 0 10 10"><a><animate attributeName="href" values="javascript:alert(1)"/></a><set attributeName="onmouseover" to="alert(1)"/><animateTransform/><rect width="5" height="5"/></svg>',
    )

    expect(tags).not.toEqual(expect.arrayContaining(['animate']))
    expect(tags).not.toContain('set')
    expect(tags).not.toContain('animatetransform')
    expect(html).not.toContain('alert(')
  })

  it('keeps only same-document url() references on paint attributes', () => {
    const { html } = inspect(
      '<svg viewBox="0 0 10 10"><defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient></defs><rect fill="url(#g)" stroke="url(https://evil.example/s)" marker-end="url(//evil.example/m)" clip-path="url(http://evil.example/c)" width="5" height="5"/></svg>',
    )

    expect(html).toContain('fill="url(#d1-g)"')
    expect(html).not.toContain('evil.example')
  })

  it('survives mutation-XSS payloads', () => {
    const payloads = [
      '<svg><style><img src=x onerror=alert(1)></style></svg>',
      '<svg></p><style><a id="</style><img src=1 onerror=alert(1)>"></svg>',
      '<svg><desc><![CDATA[</desc><script>alert(1)</script>]]></desc></svg>',
      '<svg><title><style><img src=x onerror=alert(1)></style></title></svg>',
      '<svg><math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
    ]
    for (const payload of payloads) {
      const { tags, attrs } = inspect(payload)
      expect(tags).not.toContain('script')
      expect(tags).not.toContain('img')
      expect(attrs.filter((name) => name.startsWith('on'))).toEqual([])
    }
  })

  it('returns nothing unless the input is an svg', () => {
    expect(sanitizeSvg('<div onclick="alert(1)">not svg</div>', 'd1')).toBe('')
    expect(sanitizeSvg('', 'd1')).toBe('')
    expect(sanitizeSvg('<img src=x onerror=alert(1)>', 'd1')).toBe('')
  })

  it('keeps ids of two diagrams apart with the prefix', () => {
    const svg = '<svg viewBox="0 0 10 10"><defs><marker id="m"/></defs><line marker-end="url(#m)"/></svg>'

    expect(sanitizeSvg(svg, 'a')).toContain('id="a-m"')
    expect(sanitizeSvg(svg, 'b')).toContain('id="b-m"')
    expect(sanitizeSvg(svg, 'b')).not.toContain('a-m')
  })

  it('does not reuse the default policy: the shared rich-HTML sanitizer keeps its own tag list', async () => {
    const { sanitizeRichHtml } = await import('../utils/markdownConverter')

    expect(sanitizeRichHtml('<p>kept</p><script>alert(1)</script>')).toBe('<p>kept</p>')
  })
})
