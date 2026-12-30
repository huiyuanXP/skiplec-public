import { describe, expect, it } from 'vitest'
import { findHeadingForAnchor, headingAnchorSlug } from './headingAnchor'

function noteDom(html: string): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = html
  return root
}

describe('findHeadingForAnchor', () => {
  it('passes over a heading inside a card', () => {
    const root = document.createElement('div')
    root.innerHTML =
      '<note-chapter-end data-note-overlay><h2 id="example">Example</h2></note-chapter-end><h2>Example</h2>'
    const own = root.querySelector(':scope > h2')

    expect(findHeadingForAnchor(root, '#example')).toBe(own)
    expect(findHeadingForAnchor(root, '#example-1')).toBeNull()
  })

  const root = noteDom(`
    <h2>从智能体范式演进到 Agentic AI</h2>
    <h2>人类引导学习（一）：对齐目标、RLHF 与 PPO</h2>
    <h3>例子</h3>
    <h3>例子</h3>
    <h3 id="custom-id">Other</h3>
  `)
  const headings = root.querySelectorAll('h2, h3')

  it('matches generated slugs that drop full-width punctuation', () => {
    expect(findHeadingForAnchor(root, '#人类引导学习一对齐目标rlhf-与-ppo')).toBe(headings[1])
    expect(findHeadingForAnchor(root, '#从智能体范式演进到-agentic-ai')).toBe(headings[0])
  })

  it('decodes percent-encoded fragments', () => {
    expect(findHeadingForAnchor(root, `#${encodeURIComponent('从智能体范式演进到-agentic-ai')}`)).toBe(headings[0])
  })

  it('resolves duplicate-heading suffixes and element ids', () => {
    expect(findHeadingForAnchor(root, '#例子')).toBe(headings[2])
    expect(findHeadingForAnchor(root, '#例子-1')).toBe(headings[3])
    expect(findHeadingForAnchor(root, '#custom-id')).toBe(headings[4])
  })

  it('returns null for external links and unknown anchors', () => {
    expect(findHeadingForAnchor(root, 'https://example.com/#例子')).toBeNull()
    expect(findHeadingForAnchor(root, '#不存在的章节')).toBeNull()
    expect(findHeadingForAnchor(root, '#')).toBeNull()
  })
})

describe('headingAnchorSlug', () => {
  const root = noteDom(`
    <h2>人类引导学习（一）：对齐目标、RLHF 与 PPO</h2>
    <h3>例子</h3>
    <h3>例子</h3>
    <h3> Spaced   Out </h3>
    <h3></h3>
  `)
  const headings = Array.from(root.querySelectorAll<HTMLElement>('h2, h3'))

  it('builds a slug that resolves back to the same heading', () => {
    for (const heading of headings.slice(0, 4)) {
      const slug = headingAnchorSlug(root, heading)
      expect(slug).not.toBe('')
      expect(findHeadingForAnchor(root, `#${slug}`)).toBe(heading)
    }
  })

  it('suffixes repeated headings by occurrence like a GitHub anchor', () => {
    expect(headingAnchorSlug(root, headings[1])).toBe('例子')
    expect(headingAnchorSlug(root, headings[2])).toBe('例子-1')
  })

  it('collapses whitespace and returns an empty slug for an empty heading', () => {
    expect(headingAnchorSlug(root, headings[3])).toBe('spaced-out')
    expect(headingAnchorSlug(root, headings[4])).toBe('')
  })
})
