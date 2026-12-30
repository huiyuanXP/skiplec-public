import { describe, expect, it } from 'vitest'
import { contentLanguage } from './contentLanguage'
import { tagBlockLanguages } from './tagBlockLanguages'

const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html').body
const lang = (element: Element | null | undefined) => element?.getAttribute('lang') ?? null
const runtime = (element: Element | null | undefined) => Boolean(element?.hasAttribute('data-runtime-lang'))

const chinese = '这是中文段落：直骨关海。'
const japanese = 'これは日本語の段落です。直と骨と海の字形をたしかめます。かたちのちがいをひとつずつ見くらべます。'

describe('tagBlockLanguages', () => {
  it('tags the shorter Chinese paragraph in a Japanese passage', () => {
    const html = `<p>${chinese}</p><p>${japanese}</p>`
    const language = contentLanguage([chinese, japanese].join('\n'))
    expect(language).toBe('ja')

    const body = parse(tagBlockLanguages(html, language))
    const [zh, ja] = body.querySelectorAll('p')
    expect(lang(zh)).toBe('zh-CN')
    expect(lang(ja)).toBeNull()
  })

  it('tags the Japanese paragraph in a Simplified Chinese passage', () => {
    const body = parse(tagBlockLanguages(`<p>${chinese}</p><p>${japanese}</p>`, 'zh-CN'))
    const [zh, ja] = body.querySelectorAll('p')
    expect(lang(zh)).toBeNull()
    expect(lang(ja)).toBe('ja')
  })

  it('weighs each list item by its own text across nested lists', () => {
    const body = parse(tagBlockLanguages(`<ul><li>中文项<ul><li>${japanese}</li></ul></li></ul>`, 'zh-CN'))
    const [outer, inner] = body.querySelectorAll('li')
    expect(lang(outer)).toBeNull()
    expect(lang(inner)).toBe('ja')
  })

  it('keeps a block with its own lang and lets nested blocks inherit it', () => {
    const body = parse(
      tagBlockLanguages(
        `<p lang="ja">${japanese}</p><blockquote lang="ja"><p>${chinese}</p></blockquote><p lang="ja">${chinese}</p>`,
        'zh-CN',
      ),
    )
    const [japaneseTagged, chineseTagged, fixed] = body.querySelectorAll('p')
    expect(lang(japaneseTagged)).toBe('ja')
    expect(runtime(japaneseTagged)).toBe(false)
    expect(lang(chineseTagged)).toBe('zh-CN')
    expect(runtime(chineseTagged)).toBe(true)
    expect(lang(fixed)).toBe('ja')
    expect(runtime(fixed)).toBe(false)
  })

  it('skips code blocks, inline code, summaries and note overlays', () => {
    const html = [
      `<pre><code>${japanese}</code></pre>`,
      `<p>直骨关海<code>${japanese}</code></p>`,
      `<details><summary>${japanese}</summary><p>${japanese}</p></details>`,
      `<div data-note-overlay><p>${japanese}</p></div>`,
    ].join('')
    const body = parse(tagBlockLanguages(html, 'zh-CN'))
    expect(lang(body.querySelector('pre'))).toBeNull()
    expect(lang(body.querySelector('pre code'))).toBeNull()
    expect(lang(body.querySelector('p'))).toBeNull()
    expect(lang(body.querySelector('summary'))).toBeNull()
    expect(lang(body.querySelector('details > p'))).toBe('ja')
    expect(lang(body.querySelector('[data-note-overlay] p'))).toBeNull()
  })

  it('leaves text without a block unchanged', () => {
    const html = 'これは日本語です。'
    expect(tagBlockLanguages(html, 'zh-CN')).toBe(html)
  })

  it('leaves an empty block unchanged', () => {
    const body = parse(tagBlockLanguages('<p> </p>', 'zh-CN'))
    expect(lang(body.querySelector('p'))).toBeNull()
  })
})
