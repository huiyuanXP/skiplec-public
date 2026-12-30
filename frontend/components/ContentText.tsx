import { useMemo, type ReactNode } from 'react'
import { blockLanguage, contentLanguage } from '@/lib/contentLanguage'
import { runtimeLanguage } from '@/lib/interfaceLanguage'

/** Keep the original line endings and offsets when a paragraph needs a different font. */
export function ContentText({ text }: { text: string }) {
  return useMemo(() => {
    if (!/[\r\n]/.test(text)) return text

    const language = contentLanguage(text)
    const parts: ReactNode[] = []
    let start = 0
    for (const match of text.matchAll(/[^\r\n]+/g)) {
      const lang = blockLanguage(match[0], language)
      if (!lang) continue
      if (start < match.index) parts.push(text.slice(start, match.index))
      parts.push(
        <span key={match.index} {...runtimeLanguage(lang)}>
          {match[0]}
        </span>,
      )
      start = match.index + match[0].length
    }
    if (!parts.length) return text
    if (start < text.length) parts.push(text.slice(start))
    return parts
  }, [text])
}
