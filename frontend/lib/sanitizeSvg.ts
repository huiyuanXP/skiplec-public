import DOMPurify from 'dompurify'
import { SVG_ATTRIBUTES, SVG_REFERENCE_ATTRIBUTES, SVG_STYLE_PROPERTIES, SVG_TAGS } from './richHtmlPolicy'

/**
 * The one place model-drawn SVG becomes safe to mount. Applies the strict SVG profile from
 * `richHtmlPolicy.ts`: only drawing elements and presentation attributes survive; links,
 * images, scripts, styles, `foreignObject`, animation and event handlers are removed, and the
 * only URL that stays is a same-document `url(#id)` paint reference.
 *
 * A private DOMPurify instance carries this profile's hook, so the app-wide `sanitizeRichHtml`
 * configuration is untouched.
 */
const purifier = DOMPurify(window)

/** Ids and `url(#id)` references of one diagram get this prefix, so two diagrams on a page never share a marker. */
let idPrefix = ''

const SAFE_ID = /^[A-Za-z][\w-]{0,63}$/
const ANY_URL = /url\s*\(/i
const INTERNAL_URL = /^\s*url\(\s*#([A-Za-z][\w-]{0,63})\s*\)\s*$/i
const STYLE_VALUE_FORBIDDEN = /[\\<>@]|\/\*|expression|javascript|data:|-moz-binding|behavior/i
const STYLE_PROPERTIES: ReadonlySet<string> = new Set(SVG_STYLE_PROPERTIES)
const REFERENCE_ATTRIBUTES: ReadonlySet<string> = new Set(SVG_REFERENCE_ATTRIBUTES)

function scopeReference(value: string): string | null {
  const match = INTERNAL_URL.exec(value)
  return match ? `url(#${idPrefix}-${match[1]})` : null
}

/** Keeps allow-listed declarations whose values load nothing; `fill`/`stroke` may point at a same-document id. */
function filterStyle(style: string): string {
  const kept: string[] = []
  for (const declaration of style.split(';')) {
    const colon = declaration.indexOf(':')
    if (colon < 0) continue
    const property = declaration.slice(0, colon).trim().toLowerCase()
    const value = declaration.slice(colon + 1).trim()
    if (!STYLE_PROPERTIES.has(property) || !value || STYLE_VALUE_FORBIDDEN.test(value)) continue
    if (ANY_URL.test(value)) {
      const scoped = property === 'fill' || property === 'stroke' ? scopeReference(value) : null
      if (scoped) kept.push(`${property}:${scoped}`)
      continue
    }
    kept.push(`${property}:${value}`)
  }
  return kept.join(';')
}

purifier.addHook('uponSanitizeAttribute', (_node, data) => {
  const name = data.attrName.toLowerCase()
  if (name === 'id') {
    data.attrValue = SAFE_ID.test(data.attrValue) ? `${idPrefix}-${data.attrValue}` : ''
    data.keepAttr = data.attrValue !== ''
    return
  }
  if (name === 'style') {
    data.attrValue = filterStyle(data.attrValue)
    data.keepAttr = data.attrValue !== ''
    return
  }
  if (ANY_URL.test(data.attrValue) || /javascript:/i.test(data.attrValue)) {
    const scoped = REFERENCE_ATTRIBUTES.has(name) ? scopeReference(data.attrValue) : null
    data.attrValue = scoped ?? ''
    data.keepAttr = scoped !== null
  }
})

/**
 * Sanitizes one `<svg>` element given as text. Returns an empty string when the input is not a
 * single svg. `prefix` namespaces ids so several diagrams can share a page.
 */
export function sanitizeSvg(svg: string, prefix: string): string {
  idPrefix = prefix
  const clean = purifier
    .sanitize(svg, {
      // DOMPurify names text nodes '#text'; leaving it out of an explicit list drops every label's words.
      ALLOWED_TAGS: [...SVG_TAGS, '#text'],
      ALLOWED_ATTR: [...SVG_ATTRIBUTES],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      KEEP_CONTENT: false,
    })
    .trim()
  return /^<svg[\s>]/i.test(clean) && /<\/svg>$/i.test(clean) ? clean : ''
}
