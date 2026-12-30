import { describe, expect, it } from 'vitest'
import { buildRewritePrompt, chatMarkdownToNoteMarkdown, citationsToLabels, noteMarkdownToChatMarkers } from './noteWriteback'

const HASH = 'a1b2c3d4e5f60718'

describe('chatMarkdownToNoteMarkdown', () => {
  it('turns Agent slide markers into the citation spans the note editor renders as pills', () => {
    expect(chatMarkdownToNoteMarkdown(`Entropy rises *slides-[${HASH}_007]*.`)).toBe(
      `Entropy rises <span data-citation="" data-hash="${HASH}" data-page="7" data-label="p.7"></span>.`,
    )
  })

  it('lowercases the hash and drops a trailing italic star the model added around the marker', () => {
    expect(chatMarkdownToNoteMarkdown(`See *slides-[${HASH.toUpperCase()}_012]*`)).toBe(
      `See <span data-citation="" data-hash="${HASH}" data-page="12" data-label="p.12"></span>`,
    )
  })

  it('keeps backend citation spans as they are', () => {
    const span = `<span data-citation="" data-hash="${HASH}" data-page="3" data-label="p.3"></span>`
    expect(chatMarkdownToNoteMarkdown(`Point ${span}`)).toBe(`Point ${span}`)
  })

  it('writes video moments as plain [mm:ss] timestamps, the form notes already use', () => {
    expect(chatMarkdownToNoteMarkdown('Shown at *frames-[12:30]*.')).toBe('Shown at [12:30].')
  })

  it('removes slide markers that point at page 0', () => {
    expect(chatMarkdownToNoteMarkdown(`Text *slides-[${HASH}_000]*`)).toBe('Text ')
  })
})

describe('citationsToLabels', () => {
  it('shows each citation span as its label so a diff reads as text', () => {
    expect(
      citationsToLabels(`Fact <span data-citation="" data-hash="${HASH}" data-page="3" data-label="p.3"></span>.`),
    ).toBe('Fact [p.3].')
  })

  it('falls back to the page number when the span has no label', () => {
    expect(citationsToLabels(`Fact <span data-citation="" data-hash="${HASH}" data-page="9"></span>`)).toBe(
      'Fact [p.9]',
    )
  })
})

describe('buildRewritePrompt', () => {
  it('asks for only the replacement paragraph and keeps the user instruction', () => {
    const prompt = buildRewritePrompt('make it shorter')
    expect(prompt).toContain('make it shorter')
    expect(prompt).toMatch(/only the rewritten paragraph/i)
  })

  it('uses a default instruction when the user typed nothing', () => {
    expect(buildRewritePrompt('')).toMatch(/clearer/i)
  })
})

describe('noteMarkdownToChatMarkers', () => {
  it('writes citation spans as slide markers that convert back to the same span', () => {
    const span = `<span data-citation="" data-hash="${HASH}" data-page="4" data-label="p.4"></span>`
    const marked = noteMarkdownToChatMarkers(`Fact ${span}`)
    expect(marked).toBe(`Fact *slides-[${HASH}_004]*`)
    expect(chatMarkdownToNoteMarkdown(marked)).toBe(`Fact ${span.replace('p.4', 'p.4')}`)
  })
})
