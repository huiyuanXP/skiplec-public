const BLOCK_END =
  /^<(?:br|\/(?:address|article|aside|blockquote|caption|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|li|main|menu|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul))(?=[\s/>])/i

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
