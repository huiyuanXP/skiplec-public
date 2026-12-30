/**
 * The generated sheet carries layout markers for the dense A4 renderer: chapter headings such as
 * `# [1,Q] Quick reference` (column count, zone code) and `<!-- widths: .2 .5 .3 -->` lines before tables.
 * The browser view shows the chapter title and the zone code as a suffix and drops the width hints.
 */

const CHAPTER_MARKER = /^#[ \t]+\[(\d)(?:,([^\]]+))?\][ \t]*(.*)$/
const WIDTHS_COMMENT = /^<!--\s*widths:[\d.\s]+-->[ \t]*$/

export function prepareCheatSheetMarkdown(markdown: string): string {
  const lines: string[] = []
  let fenced = false
  for (const line of markdown.split('\n')) {
    if (line.trimStart().startsWith('```')) fenced = !fenced
    if (fenced) {
      lines.push(line)
      continue
    }
    if (WIDTHS_COMMENT.test(line.trim())) continue
    const chapter = CHAPTER_MARKER.exec(line)
    if (chapter) {
      const [, , zone, title] = chapter
      lines.push(zone ? `# ${title} · ${zone.trim()}` : `# ${title}`)
    } else {
      lines.push(line)
    }
  }
  return lines.join('\n')
}
