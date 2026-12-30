/** Code and math, which Markdown's own rules leave alone. */
const VERBATIM = /(```[\s\S]*?```|`[^`\n]*`|\$\$[\s\S]*?\$\$|\$[^$\n]*\$)/g

/**
 * A completion stem marks its gap with "____", which Markdown would read as bold or a rule.
 * The gap stays a visible blank: escaped underscores in prose, an underline inside math.
 */
export function quizMarkdownSource(content: string, plainLinks = false): string {
  return content
    .split(VERBATIM)
    .map((part, i) => {
      if (i % 2 === 1) return part.startsWith('`') ? part : part.replace(/_{3,}/g, '\\underline{\\qquad}')
      const prose = plainLinks ? part.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1') : part
      return prose.replace(/_{2,}/g, (run) => '\\_'.repeat(run.length))
    })
    .join('')
}
