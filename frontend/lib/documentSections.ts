import { Marked, type Token, type Tokens } from 'marked'
import markedCjkFriendly from 'marked-cjk-friendly'

const markdownParser = new Marked(markedCjkFriendly())
const chapterNumber =
  /^(?:第[零〇一二三四五六七八九十百千\d]+[章节篇部]|[（(][一二三四五六七八九十\d]+[）)])[.．、:：\s-]*/
const sectionNumber =
  /^(?:[一二三四五六七八九十百]+|(?:(?:chapter|section)\s+)?\d{1,2}(?:\.\d+)*|(?:chapter|section)\s+[IVX]+|[IVX]+(?=[.．、:：)]))(?:[.．、:：)\s]+|$)/i
const chineseMetadata = /^(?:摘要|目录|参考文献|致谢|作者(?:信息|简介)?)[：:]?$/
const englishMetadata =
  /^(?:abstract|(?:table of )?contents|references|bibliography|acknowledge?ments?|authors?(?: information| bios?| affiliations?)?):?$/i
const appendix = /^(?:附录|appendi(?:x|ces)\b)/i
const formula = /(?<!\\)\$[^$]+\$|\\[([]|<math\b|<eq\b/i

function inlineText(tokens: Token[]): string {
  return tokens
    .map((token) => {
      if (token.type === 'html') return ''
      if (token.type === 'br') return ' '
      if ('tokens' in token && token.tokens) return inlineText(token.tokens)
      return 'text' in token ? token.text : ''
    })
    .join('')
}

/** Parsed papers often give the document title and every section the same heading level. */
export function documentSections(markdown: string): string[] {
  const headings = markdownParser.lexer(markdown).filter((token): token is Tokens.Heading => token.type === 'heading')
  const h1 = headings.filter(({ depth }) => depth === 1)
  const h2 = headings.filter(({ depth }) => depth === 2)
  const h3 = headings.filter(({ depth }) => depth === 3)
  const singleSection = h1.length === 1 && headings[0].depth === 1 && h2.length === 1 && !h3.length
  const sections = h2.length >= 2 || singleSection ? h2 : h3.length ? h3 : h1.slice(1)
  const titles = new Set<string>()
  for (const heading of sections) {
    if (formula.test(heading.text)) continue
    const text = inlineText(heading.tokens).replace(/\s+/g, ' ').trim()
    const title = text.replace(chapterNumber, '').replace(sectionNumber, '')
    if (!title || chineseMetadata.test(title) || englishMetadata.test(title) || appendix.test(title)) continue
    titles.add(title)
  }
  return [...titles]
}
