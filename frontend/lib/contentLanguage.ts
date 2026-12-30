import { SIMPLIFIED_ONLY, TRADITIONAL_ONLY } from './contentLanguageForms'

/** The BCP 47 tag a piece of user content is rendered and read aloud with. */
export type ContentLanguage = 'zh-CN' | 'zh-TW' | 'ja' | 'ko' | 'en'

const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u
const HANGUL = /\p{Script=Hangul}/u
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu
const BLOCK_END =
  /^<(?:br|\/(?:address|article|aside|blockquote|caption|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|li|main|menu|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul))(?=[\s/>])/i
const LATIN_WORD = /\p{Script=Latin}+/gu

export function count(text: string, pattern: RegExp): number {
  return (text.match(pattern) ?? []).length
}

/**
 * Replaces delimited spans. A pattern also matches a span left open through the end of the text, so a long
 * run of openers is scanned once; its last capture group is the closing delimiter, empty for an open span.
 */
function replaceClosed(text: string, pattern: RegExp, replacement: (groups: string[]) => string): string {
  return text.replace(pattern, (match: string, ...rest: unknown[]) => {
    const groups = rest.slice(0, -2) as string[]
    return groups[groups.length - 1] ? replacement(groups) : match
  })
}

const blank = () => ' '
const label = (groups: string[]) => groups[0]

/** The text without markup, math, code, URLs or TeX commands, leaving prose to classify. Runs in linear time. */
export function prose(text: string, blockSeparator = ' '): string {
  let result = replaceClosed(text, /```[\s\S]*?(```|$)/g, blank)
  result = replaceClosed(result, /~~~[\s\S]*?(~~~|$)/g, blank)
  result = result.replace(/`[^`]*`/g, ' ')
  result = replaceClosed(result, /\$\$[\s\S]*?(\$\$|$)/g, blank)
  result = replaceClosed(result, /\\\[[\s\S]*?(\\\]|$)/g, blank)
  result = replaceClosed(result, /\\\([\s\S]*?(\\\)|$)/g, blank)
  result = result.replace(/\$[^$\n]*\$/g, ' ')
  result = replaceClosed(result, /<!--[\s\S]*?(-->|$)/g, blank)
  result = replaceClosed(result, /!\[([^\]]*)(?:\](?:\([^)]*(\))?)?|$)/g, label)
  result = replaceClosed(result, /\[([^\]]*)(?:\](?:\([^)]*(\))?)?|$)/g, label)
  // `<>` is not a tag, so it stays.
  result = result.replace(/<[^>]*(>|$)/g, (match: string, end: string) => {
    if (!end || match.length === 2) return match
    return BLOCK_END.test(match) ? blockSeparator : ' '
  })
  return result.replace(/https?:\/\/\S+/g, ' ').replace(/\\[A-Za-z]+\*?/g, ' ')
}

const QUOTES = ['「」', '『』', '“”', '‘’', '《》', '〈〉']

/** Each closer removes its nearest matching opener and the text since it. Unmatched openers stay in the prose. */
function outsideQuotes(text: string): string {
  for (const [open, close] of QUOTES) {
    if (!text.includes(open) || !text.includes(close)) continue
    const starts: number[] = []
    const kept: string[] = []
    for (const char of text) {
      if (char === open) starts.push(kept.length)
      const start = char === close ? starts.pop() : undefined
      if (start === undefined) kept.push(char)
      else kept.length = start
    }
    text = kept.join('')
  }
  return text
}

/** Quoted examples can be in another language. A simplified-only form anywhere identifies Chinese. */
function paragraphLanguage(text: string): ContentLanguage | undefined {
  if (SIMPLIFIED_ONLY.test(text)) return 'zh-CN'
  const outside = outsideQuotes(text)
  const words = /\p{L}/u.test(outside) ? outside : text
  if (KANA.test(words)) return 'ja'
  if (HANGUL.test(words)) return 'ko'
  if (TRADITIONAL_ONLY.test(words)) return 'zh-TW'
  return undefined
}

/** Weight each identifiable paragraph by its CJK character count. Shared forms follow the document. */
export function contentLanguage(content: string): ContentLanguage | undefined {
  const text = prose(String(content ?? ''), '\n')
  const cjk = count(text, CJK)
  // Technical Chinese carries many English terms, so English wins only when words clearly outnumber CJK characters.
  if (count(text, LATIN_WORD) > 2 * cjk) return 'en'
  if (!cjk) return undefined

  const totals = new Map<ContentLanguage, number>()
  for (const paragraph of text.split(/[\r\n]+/)) {
    const language = paragraphLanguage(paragraph)
    if (language) totals.set(language, (totals.get(language) ?? 0) + count(paragraph, CJK))
  }
  // Simplified Chinese wins a tie and covers documents made entirely of shared characters.
  let main: ContentLanguage = 'zh-CN'
  for (const [language, size] of totals) {
    if (size > (totals.get(main) ?? 0)) main = language
  }
  return main
}

/** Only a distinct language needs an override on the rendered block. */
export function blockLanguage(content: string, inherited: ContentLanguage | undefined): ContentLanguage | undefined {
  const language = paragraphLanguage(prose(content))
  return language === inherited ? undefined : language
}
