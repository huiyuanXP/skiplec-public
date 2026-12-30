import fontFacesUrl from '../styles/fontFaces.css?url'
import fontStacks from '../styles/fontStacks.css?raw'
import { contentLanguage } from './contentLanguage'

type FontCategory = 'sans' | 'serif' | 'mono'

const GENERIC_FAMILIES: Record<string, FontCategory | undefined> = {
  'sans-serif': 'sans',
  'ui-sans-serif': 'sans',
  'system-ui': 'sans',
  serif: 'serif',
  'ui-serif': 'serif',
  monospace: 'mono',
  'ui-monospace': 'mono',
}
const BUNDLED_LATIN: Record<string, string | undefined> = {
  inter: 'Inter Variable',
  'crimson pro': 'Crimson Pro Variable',
}
// Tailwind's default stacks name the emoji fonts after the generic family.
const EMOJI_FAMILY = /emoji|^segoe ui symbol$/
// Icon and math fonts map code points to their own glyphs.
const SPECIALIZED_FONT = /katex|mathjax|mjx|icon|font ?awesome|material symbols/i

function splitFamilies(value: string): string[] {
  const families: string[] = []
  let current = ''
  let quote = ''
  let depth = 0
  for (const char of value) {
    if (quote) {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '(') depth += 1
    else if (char === ')') depth -= 1
    else if (char === ',' && !depth) {
      families.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  families.push(current.trim())
  return families.filter(Boolean)
}

const familyName = (family: string) => family.replace(/^(["'])(.*)\1$/, '$2').toLowerCase()

/** A `font-family` list with the bundled Latin faces and the CJK stack of the content language added. */
function withBundledFonts(value: string): string {
  if (!value || value.includes('var(--font-cjk-') || SPECIALIZED_FONT.test(value)) return value
  const families = splitFamilies(value)
  const names = families.map(familyName)
  let tail = names.length - 1
  while (tail >= 0 && EMOJI_FAMILY.test(names[tail])) tail -= 1
  const category = GENERIC_FAMILIES[families[tail]?.toLowerCase()]
  // Monospace keeps the CJK stack behind the generic family, as `--font-mono` does, so Latin stays monospaced.
  const cjkAt = category === 'mono' ? tail + 1 : families.findIndex((family) => GENERIC_FAMILIES[family.toLowerCase()])
  const result: string[] = []
  let changed = false
  families.forEach((family, index) => {
    if (category && index === cjkAt) result.push(`var(--font-cjk-${category === 'serif' ? 'serif' : 'sans'})`)
    const bundled = BUNDLED_LATIN[names[index]]
    if (bundled && !names.includes(bundled.toLowerCase())) {
      result.push(`"${bundled}"`)
      changed = true
    }
    result.push(family)
  })
  if (category && cjkAt === families.length) result.push('var(--font-cjk-sans)')
  return changed || category ? result.join(', ') : value
}

/** HTML with its inline `font-family` lists extended the same way. For display only: saved content keeps its own. */
export function withBundledInlineFonts(html: string): string {
  const { body } = new DOMParser().parseFromString(html, 'text/html')
  body.querySelectorAll<HTMLElement>('[style*="font"]').forEach(({ style }) => {
    if (style.fontFamily) style.fontFamily = withBundledFonts(style.fontFamily)
  })
  return body.innerHTML
}

function proseText(doc: Document): string {
  if (!doc.body) return ''
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
  const parts: string[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement?.closest('script, style')) parts.push(node.nodeValue ?? '')
  }
  return parts.join(' ')
}

/**
 * Gives a same-origin HTML note document the app's bundled fonts and Simplified Chinese (or Japanese,
 * Korean, Traditional) glyph forms. Only the live document changes; the stored note stays as written.
 * The returned cleanup restores the document.
 */
export function applyHtmlNoteFonts(doc: Document): () => void {
  const root = doc.documentElement
  const originalLang = root.getAttribute('lang')
  const lang = contentLanguage(proseText(doc))
  if (lang) root.setAttribute('lang', lang)

  const faces = doc.createElement('link')
  faces.rel = 'stylesheet'
  // Absolute, because the note's <base> points at its own files.
  faces.href = new URL(fontFacesUrl, window.location.href).href
  const stacks = doc.createElement('style')
  stacks.textContent = `${fontStacks}\n:where(html) { font-family: var(--font-sans); }`
  // First in head, so every rule of the note comes later and wins over these defaults.
  doc.head.prepend(faces, stacks)

  const originals = new Map<CSSStyleDeclaration, { value: string; priority: string }>()
  const rewrite = (style: CSSStyleDeclaration) => {
    const value = style.getPropertyValue('font-family')
    const next = withBundledFonts(value)
    if (next === value) return
    const priority = style.getPropertyPriority('font-family')
    if (!originals.has(style)) originals.set(style, { value, priority })
    style.setProperty('font-family', next, priority)
  }
  const rewriteSheet = (sheet: CSSStyleSheet) => {
    let rules: CSSRuleList
    try {
      rules = sheet.cssRules
    } catch {
      return // A cross-origin or still loading stylesheet hides its rules.
    }
    rewriteRules(rules)
  }
  const rewriteRules = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      // Rules come from the note's realm, so they are told apart by their members.
      const { style, cssRules, styleSheet } = rule as CSSRule & Partial<CSSStyleRule & CSSImportRule>
      // @font-face names the family it defines.
      if (style && !rule.cssText.startsWith('@font-face')) rewrite(style)
      if (cssRules) rewriteRules(cssRules)
      if (styleSheet) rewriteSheet(styleSheet)
    }
  }
  const scan = () => {
    for (const sheet of Array.from(doc.styleSheets)) {
      if (sheet.ownerNode !== faces && sheet.ownerNode !== stacks) rewriteSheet(sheet)
    }
    doc.querySelectorAll<HTMLElement>('[style*="font"]').forEach((element) => rewrite(element.style))
  }

  // Older notes load the Tailwind CDN script, which writes its styles into head at run time. Rewriting
  // goes through the CSSOM, which records no mutation, so the observer never answers its own changes.
  const observer = new MutationObserver(scan)
  observer.observe(doc.head, { childList: true, subtree: true, characterData: true })
  // A linked stylesheet added later has rules only once it loads.
  const onLoad = (event: Event) => {
    if ((event.target as Element | null)?.localName === 'link') scan()
  }
  doc.addEventListener('load', onLoad, true)
  scan()

  return () => {
    observer.disconnect()
    doc.removeEventListener('load', onLoad, true)
    faces.remove()
    stacks.remove()
    originals.forEach(({ value, priority }, style) => style.setProperty('font-family', value, priority))
    if (!lang) return
    if (originalLang === null) root.removeAttribute('lang')
    else root.setAttribute('lang', originalLang)
  }
}

/** Applies the fonts to each note document `iframe` shows, until the returned cleanup runs. */
export function watchHtmlNoteFonts(iframe: HTMLIFrameElement): () => void {
  let stop: (() => void) | undefined
  const begin = () => {
    stop?.()
    stop = undefined
    // A cross-origin note document is out of reach and keeps its own fonts.
    const doc = iframe.contentDocument
    if (doc?.head) stop = applyHtmlNoteFonts(doc)
  }
  iframe.addEventListener('load', begin)
  // A document that finished loading before this call has no further load event.
  const doc = iframe.contentDocument
  if (doc && doc.URL !== 'about:blank' && doc.readyState === 'complete') begin()
  return () => {
    iframe.removeEventListener('load', begin)
    stop?.()
  }
}
