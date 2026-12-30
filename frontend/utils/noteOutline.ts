const EDGE_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th'])
const FORMAT_TAGS = new Set(['strong', 'b', 'em', 'i', 's', 'strike', 'del', 'u', 'a'])
const VOID_TAGS = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '))
// Control characters delimit tags, attributes and values so the key needs no HTML escaping and never enters a note.
const BR = '\u0001br\u0004'

// Marked encodes every link this way on load, so both spellings of 中文 match while %2B and + stay different targets.
const encodeHref = (value: string): string => {
  try {
    return encodeURI(value).replace(/%25/g, '%')
  } catch {
    return value
  }
}

const isFormula = (el: Element): boolean =>
  el.hasAttribute('data-latex') || el.getAttribute('data-type') === 'inlineMath'

export type Outline = { pair: string; check: string }
export type Keyed = Outline & { el: Element }

// The table of contents assigns heading ids on load. Formula nodes render their own children from data-latex.
function tagKey(el: Element) {
  const heading = /^h[1-6]$/.test(el.localName)
  let pair = '\u0001' + el.localName
  let check = pair
  for (const attr of Array.from(el.attributes)) {
    if (heading && (attr.name === 'id' || attr.name === 'data-toc-id')) continue
    const prefix = `\u0002${attr.name}\u0003`
    const value = attr.name === 'href' ? encodeHref(attr.value) : attr.value
    pair += prefix + value
    // flattenFormulaLines joins lines for formulas sharing a paragraph with text.
    check += prefix + (attr.name === 'data-latex' ? value.replace(/\s*\n\s*/g, ' ') : value)
  }
  const close = VOID_TAGS.has(el.localName) ? '' : `\u0005${el.localName}`
  return { pair: pair + '\u0004', check: check + '\u0004', close }
}

// Trailing newlines in code blocks are a Markdown fence artifact, not reader-visible content.
function preTrailingNewlines(root: Element): Set<Node> {
  const trim = new Set<Node>()
  const add = (pre: Element) => {
    const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT)
    let last: Node | null = null
    while (walker.nextNode()) last = walker.currentNode
    if (last) trim.add(last)
  }
  if (root.localName === 'pre') add(root)
  for (const pre of Array.from(root.querySelectorAll('pre'))) add(pre)
  return trim
}

const isFormulaNode = (node: Node | null): boolean => node?.nodeType === Node.ELEMENT_NODE && isFormula(node as Element)

function serializeOutline(node: Node, raw: boolean, trim: Set<Node>): Outline {
  if (node.nodeType === Node.TEXT_NODE) {
    const pair = (node as Text).data
    const check = trim.has(node) ? pair.replace(/\r?\n$/, '') : pair
    return { pair, check: raw ? check : check.replace(/\s+/g, ' ') }
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return { pair: '', check: '' }
  const el = node as Element
  // Escaping a literal dollar during write-back adds this wrapper on reload.
  if (el.hasAttribute('data-escaped-dollar')) return serializeChildren(el, raw, trim)
  const tag = tagKey(el)
  if (isFormula(el) || !tag.close) return { pair: tag.pair + tag.close, check: tag.check + tag.close }
  const children = serializeChildren(el, raw || el.localName === 'pre' || el.localName === 'code', trim)
  const pair = tag.pair + children.pair + tag.close
  let inner = children.check
  if (EDGE_TAGS.has(el.localName)) {
    for (;;) {
      let next = inner.trim()
      if (next.startsWith(BR)) next = next.slice(BR.length)
      if (next.endsWith(BR)) next = next.slice(0, -BR.length)
      if (next === inner) break
      inner = next
    }
    if (el.localName === 'p' && !inner) return { pair, check: '' }
  }
  if (FORMAT_TAGS.has(el.localName) && !raw) {
    const lead = inner.startsWith(' ') ? ' ' : ''
    const trail = inner.endsWith(' ') ? ' ' : ''
    const core = inner.trim()
    const check = core ? lead + tag.check + core + tag.close + trail : lead || trail ? ' ' : ''
    return { pair, check }
  }
  return { pair, check: tag.check + inner + tag.close }
}

function serializeChildren(el: Element, raw: boolean, trim: Set<Node>): Outline {
  let pair = ''
  let check = ''
  let previousFormula = false
  for (let child = el.firstChild; child; child = child.nextSibling) {
    const part = serializeOutline(child, raw, trim)
    pair += part.pair
    if (!part.check) continue
    // Write-back separates touching formulas with a space so they do not read as one formula.
    if (previousFormula && isFormulaNode(child.nextSibling) && child instanceof Text && !child.data.trim()) continue
    check += check.endsWith(' ') && part.check.startsWith(' ') ? part.check.slice(1) : part.check
    previousFormula = isFormulaNode(child)
  }
  return { pair, check }
}

export function outline(el: Element): Outline {
  // Tiptap fills an empty document and appends a paragraph after terminal blocks.
  if (el.localName === 'p' && !el.firstChild) return { pair: '', check: '' }
  return serializeOutline(el, false, preTrailingNewlines(el))
}

export const keyed = (list: Element[], keys = outline): Keyed[] =>
  list.map((el) => ({ el, ...keys(el) })).filter((entry) => entry.pair)

// Only the latest editor snapshot can supply unchanged blocks for the next save.
export function createEditorKeyer() {
  let previous = new Map<string, Outline>()
  return (list: Element[]) => {
    const next = new Map<string, Outline>()
    const result = keyed(list, (el) => {
      const html = el.outerHTML
      const keys = previous.get(html) ?? next.get(html) ?? outline(el)
      next.set(html, keys)
      return keys
    })
    previous = next
    return result
  }
}
