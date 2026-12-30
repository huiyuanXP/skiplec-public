import { replaceSourceMarkers } from './markdownComponents'

/**
 * Chat answer markdown in the form the note stores: Agent slide markers become the
 * `<span data-citation>` the note editor renders as a pill that jumps back to the PDF page,
 * and video moments become the `[mm:ss]` timestamps notes already use.
 */
export function chatMarkdownToNoteMarkdown(content: string): string {
  return replaceSourceMarkers(content, {
    slide: (hash, page) => `<span data-citation="" data-hash="${hash}" data-page="${page}" data-label="p.${page}"></span>`,
    frame: (time) => `[${time}]`,
  })
}

/** Note markdown with citation spans written as the `*slides-[hash_NNN]*` markers Chat answers use, so a quoted paragraph comes back with its citations intact. */
export function noteMarkdownToChatMarkers(markdown: string): string {
  return markdown.replace(/<span\b[^>]*\bdata-citation\b[^>]*><\/span>/g, (span) => {
    const hash = span.match(/data-hash="([a-fA-F0-9]{8,64})"/)?.[1]
    const page = Number(span.match(/data-page="(\d+)"/)?.[1])
    return hash && page >= 1 ? `*slides-[${hash.toLowerCase()}_${String(page).padStart(3, '0')}]*` : span
  })
}

/** Note markdown with each citation span shown as its `[label]`, so a diff reads as text. */
export function citationsToLabels(markdown: string): string {
  return markdown.replace(/<span\b[^>]*\bdata-citation\b[^>]*><\/span>/g, (span) => {
    const label = span.match(/data-label="([^"]+)"/)?.[1]
    const page = span.match(/data-page="(\d+)"/)?.[1]
    return `[${label || `p.${page ?? '?'}`}]`
  })
}

const DEFAULT_REWRITE_INSTRUCTION = 'Make it clearer and more precise.'

/** The message that asks Chat for a replacement of the paragraph quoted alongside it. */
export function buildRewritePrompt(instruction: string): string {
  return [
    `Rewrite the selected paragraph from my note. ${instruction.trim() || DEFAULT_REWRITE_INSTRUCTION}`,
    'Reply with only the rewritten paragraph in Markdown, keeping any citation markers unchanged and adding no preamble.',
  ].join(' ')
}
