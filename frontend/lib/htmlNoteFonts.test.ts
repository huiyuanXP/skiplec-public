import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyHtmlNoteFonts, watchHtmlNoteFonts, withBundledInlineFonts } from './htmlNoteFonts'

// Vitest serves CSS imports empty.
vi.mock('../styles/fontFaces.css?url', () => ({ default: '/assets/fontFaces.css' }))
vi.mock('../styles/fontStacks.css?raw', () => ({ default: ':root { --font-cjk-sans: "Noto Sans SC"; }' }))

// Only a document with a browsing context parses its style elements, as the note iframe's does.
function note(head: string, body = '<p>记忆分为三个阶段。</p>', attributes = '') {
  const iframe = document.createElement('iframe')
  document.body.append(iframe)
  const doc = iframe.contentDocument!
  doc.open()
  doc.write(`<!DOCTYPE html><html${attributes}><head>${head}</head><body>${body}</body></html>`)
  doc.close()
  return doc
}

afterEach(() => document.body.replaceChildren())

/** `font-family` of the rule with this selector in the note's own style elements, at any depth. */
function familyOf(doc: Document, selector: string): string {
  const find = (rules: CSSRuleList): string | undefined => {
    for (const rule of Array.from(rules)) {
      const { selectorText, style, cssRules } = rule as CSSStyleRule & { cssRules?: CSSRuleList }
      if (selectorText === selector) return style.getPropertyValue('font-family')
      const nested = cssRules && find(cssRules)
      if (nested !== undefined) return nested
    }
    return undefined
  }
  for (const sheet of Array.from(doc.styleSheets)) {
    const found = find(sheet.cssRules)
    if (found !== undefined) return found
  }
  throw new Error(`No rule for ${selector}`)
}

const flush = () => new Promise((resolve) => setTimeout(resolve))

describe('applyHtmlNoteFonts', () => {
  it('adds the bundled faces and CJK stacks ahead of the generic family', () => {
    const doc = note(`<style>
      body { font-family: Inter, system-ui, sans-serif; }
      h1 { font-family: 'Crimson Pro', Georgia, serif !important; }
      code { font-family: ui-monospace, Menlo, monospace; }
      .tw { font-family: ui-sans-serif, system-ui, sans-serif, "Apple Color Emoji", "Noto Color Emoji"; }
      .own { font-family: Arial; }
    </style>`)

    applyHtmlNoteFonts(doc)

    expect(familyOf(doc, 'body')).toBe('"Inter Variable", Inter, var(--font-cjk-sans), system-ui, sans-serif')
    expect(familyOf(doc, 'h1')).toBe(`"Crimson Pro Variable", 'Crimson Pro', Georgia, var(--font-cjk-serif), serif`)
    expect(familyOf(doc, 'code')).toBe('ui-monospace, Menlo, monospace, var(--font-cjk-sans)')
    expect(familyOf(doc, '.tw')).toMatch(/^var\(--font-cjk-sans\), ui-sans-serif, system-ui, sans-serif, /)
    expect(familyOf(doc, '.own')).toBe('Arial')
  })

  it('rewrites rules nested in @media and inline declarations', () => {
    const doc = note(
      '<style>@media (min-width: 1px) { @media screen { h2 { font-family: serif; } } }</style>',
      '<p style="font-family: Inter, sans-serif">中文</p>',
    )

    applyHtmlNoteFonts(doc)

    expect(familyOf(doc, 'h2')).toBe('var(--font-cjk-serif), serif')
    expect(doc.querySelector('p')!.style.fontFamily).toBe('"Inter Variable", Inter, var(--font-cjk-sans), sans-serif')
  })

  it('leaves icon and math font rules as written', () => {
    const doc = note(`<style>
      .katex { font-family: KaTeX_Main, "Times New Roman", serif; }
      .mjx { font-family: MJXTEX, serif; }
      .icon { font-family: "Material Icons", sans-serif; }
      @font-face { font-family: Inter; src: url(own.woff2); }
    </style>`)

    applyHtmlNoteFonts(doc)

    expect(familyOf(doc, '.katex')).toBe('KaTeX_Main, "Times New Roman", serif')
    expect(familyOf(doc, '.mjx')).toBe('MJXTEX, serif')
    expect(familyOf(doc, '.icon')).toBe('"Material Icons", sans-serif')
    expect(doc.head.innerHTML).not.toContain('Inter Variable",')
  })

  it('loads the bundled faces, gives an unstyled note a default and tags the content language', () => {
    const doc = note('<base href="/api/html_notes/task/t/file/">')

    applyHtmlNoteFonts(doc)

    const link = doc.head.querySelector('link[rel="stylesheet"]')!
    expect(link.getAttribute('href')).toBe(`${window.location.origin}/assets/fontFaces.css`)
    expect(doc.head.firstElementChild).toBe(link)
    const stacks = doc.head.querySelector('style')!.textContent
    expect(stacks).toContain('--font-cjk-sans')
    expect(stacks).toContain(':where(html) { font-family: var(--font-sans); }')
    expect(doc.documentElement.lang).toBe('zh-CN')
  })

  it('rewrites styles added or changed after the note loaded', async () => {
    const doc = note('<style id="first"></style>')
    applyHtmlNoteFonts(doc)

    const added = doc.createElement('style')
    added.textContent = '.font-sans { font-family: Inter, sans-serif; }'
    doc.head.append(added)
    await flush()
    expect(familyOf(doc, '.font-sans')).toBe('"Inter Variable", Inter, var(--font-cjk-sans), sans-serif')

    doc.getElementById('first')!.textContent = '.font-serif { font-family: serif; }'
    await flush()
    expect(familyOf(doc, '.font-serif')).toBe('var(--font-cjk-serif), serif')
  })

  it('restores the note and stops watching on cleanup', async () => {
    const doc = note(
      '<style>body { font-family: Inter, sans-serif; }</style>',
      '<p style="font-family: serif">中文内容</p>',
      ' lang="en"',
    )
    const stop = applyHtmlNoteFonts(doc)
    stop()

    expect(familyOf(doc, 'body')).toBe('Inter, sans-serif')
    expect(doc.querySelector('p')!.style.fontFamily).toBe('serif')
    expect(doc.documentElement.lang).toBe('en')
    expect(doc.head.children).toHaveLength(1)

    const added = doc.createElement('style')
    added.textContent = '.late { font-family: serif; }'
    doc.head.append(added)
    await flush()
    expect(familyOf(doc, '.late')).toBe('serif')
  })
})

describe('withBundledInlineFonts', () => {
  it('adds the CJK stack to inline lists and leaves other markup alone', () => {
    expect(
      withBundledInlineFonts('<p style="font-family: Inter, sans-serif">中文</p><p style="font-size: 9px">x</p>'),
    ).toBe(
      '<p style="font-family: &quot;Inter Variable&quot;, Inter, var(--font-cjk-sans), sans-serif;">中文</p><p style="font-size: 9px">x</p>',
    )
  })
})

describe('watchHtmlNoteFonts', () => {
  it('applies to each document the frame loads until cleanup', () => {
    const iframe = document.createElement('iframe')
    document.body.append(iframe)
    const stop = watchHtmlNoteFonts(iframe)
    const faces = () => iframe.contentDocument!.head.querySelectorAll('link[rel="stylesheet"]')

    iframe.dispatchEvent(new Event('load'))
    iframe.dispatchEvent(new Event('load'))
    expect(faces()).toHaveLength(1)

    stop()
    expect(faces()).toHaveLength(0)
    iframe.dispatchEvent(new Event('load'))
    expect(faces()).toHaveLength(0)
  })
})
