import JSZip from 'jszip'
import katex from 'katex'
import katexLicense from 'katex/LICENSE?raw'
import katexCss from 'katex/dist/katex.min.css?raw'
import { marked, type Token } from 'marked'
import fontStacksCss from '../styles/fontStacks.css?raw'
import type { MineruLayoutBlock } from '../services/api/types'
import type { PdfFigurePageSize } from './pdfFigureCropper'
import { isPaperReaderFigureBlock } from './paperReaderLensWorkspace'
import { hasValidBbox, resolveImageSrc, type PaperReaderExportFigure } from './paperReaderExportFigures'
import { expandPaperReaderTable } from './paperReaderTableGrid'
import {
  buildTableCellTranslationText,
  createPaperReaderTableCellTranslationId,
} from './paperReaderTableTranslations'
import { sanitizeRichHtml } from '../utils/markdownConverter'
import { normalizeMineruLatexSource, prepareMineruMathContent, prepareMineruTranslationContent } from './mineruMath'
import { preservesBlockHtml, splitPaperHtmlTags } from './mineruSourceBlocks'
import { blockLanguage, contentLanguage, type ContentLanguage } from './contentLanguage'

export type PaperReaderExportLanguageMode = 'source' | 'translation' | 'both'
export type PaperReaderExportFormat = 'markdown' | 'html' | 'pdf'

export interface PaperReaderExportInput {
  title: string
  blocks: MineruLayoutBlock[]
  pageSizes?: Record<number, PdfFigurePageSize>
  figures?: PaperReaderExportFigure[]
  translations: Record<string, string>
  baseImagePath: string
  languageMode: PaperReaderExportLanguageMode
}

export interface PaperReaderExportFile {
  fileName: string
  mimeType: string
  content: Blob
}

export interface CreatePaperReaderExportFilesInput extends PaperReaderExportInput {
  taskId: string
  formats: PaperReaderExportFormat[]
  figures: PaperReaderExportFigure[]
  renderHtml?: (html: string) => Promise<Blob>
  renderPdf?: (html: string) => Promise<Blob>
}

interface MathSvgRenderer {
  render(latex: string, display: boolean): string
}

const TEXT_BLOCK_TYPES = new Set(['text', 'title', 'heading', 'paragraph'])
const FORMULA_BLOCK_TYPES = new Set(['equation', 'inline_equation', 'interline_equation'])
// The export is one file, so the shared font list is inlined, without its comments to keep the file small.
const FONT_STACKS_CSS = fontStacksCss.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<\/style/gi, '<\\/style')
const KATEX_FALLBACK_CSS = `
.katex { font: normal 1.21em KaTeX_Main, "Times New Roman", var(--font-cjk-serif), serif; line-height: 1.2; text-indent: 0; }
.katex .cjk_fallback { font-family: KaTeX_Main, "Times New Roman", var(--font-cjk-serif), serif; }
.katex .katex-mathml { clip: rect(1px, 1px, 1px, 1px); border: 0; height: 1px; overflow: hidden; padding: 0; position: absolute; width: 1px; }
.katex-display { display: block; margin: 1em 0; text-align: center; }
.katex-display > .katex { display: block; text-align: center; white-space: nowrap; }
`
let mathSvgRendererPromise: Promise<MathSvgRenderer> | null = null

function sortedBlocks(blocks: MineruLayoutBlock[]): MineruLayoutBlock[] {
  return [...blocks].sort((a, b) => a.pageIndex - b.pageIndex)
}

function normalizeText(text: string | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim()
}

function mergeDetachedEquationTags(content: string): string {
  return content.replace(
    /\\\(((?:(?!\\\(|\\\))[\s\S])*)\\\)\s*([，,]?)\s*\\tag\s*\{\s*([^{}]+?)\s*\}/g,
    (_match, formula: string, punctuation: string, tag: string) =>
      `\n\n$$\n${formula.trim()}\\tag{${tag.trim()}}\n$$\n\n${punctuation}`,
  )
}

function mineruBlockWithMathSpans(block: MineruLayoutBlock): MineruLayoutBlock {
  const blockSource = block.text?.trim()
  const mathSpans = [...(block.mathSpans ?? [])]
  if (
    (block.type === 'interline_equation' || block.type === 'equation') &&
    blockSource &&
    !mathSpans.some((span) => span.text.trim() === blockSource)
  ) {
    mathSpans.push({ type: 'interline_equation', text: blockSource })
  }
  return { ...block, mathSpans }
}

function prepareMineruBlockMarkdown(block: MineruLayoutBlock, value = block.text ?? ''): string {
  const content = mergeDetachedEquationTags(value)
  return prepareMineruMathContent(content, [mineruBlockWithMathSpans(block)])
}

function prepareSourceMarkdown(block: MineruLayoutBlock): string {
  return block.markdown
    ? prepareMineruTranslationContent(mergeDetachedEquationTags(block.markdown))
    : prepareMineruBlockMarkdown(block)
}

function isFormulaBlock(block: MineruLayoutBlock): boolean {
  return FORMULA_BLOCK_TYPES.has(block.type) || block.translationSkipReason === 'formula'
}

function quoteMarkdown(value: string): string {
  return value
    .split('\n')
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n')
}

function prepareMineruTranslationMarkdown(block: MineruLayoutBlock, value = ''): string {
  const content = mergeDetachedEquationTags(value)
  return prepareMineruTranslationContent(content, [mineruBlockWithMathSpans(block)])
}

// File systems reserve these characters everywhere, and most cap names at 255 bytes including the extension.
const INVALID_FILE_STEM_CHARACTERS = /[<>:"/\\|?*\p{Cc}]/gu
const MAX_FILE_STEM_BYTES = 235
const fileStemSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function truncateToBytes(value: string, maxBytes: number): string {
  const encoder = new TextEncoder()
  let result = ''
  let bytes = 0
  for (const { segment } of fileStemSegmenter.segment(value)) {
    const size = encoder.encode(segment).length
    if (bytes + size > maxBytes) break
    result += segment
    bytes += size
  }
  return result
}

function sanitizeFileStem(value: string): string {
  const stem = truncateToBytes(
    value
      .replace(INVALID_FILE_STEM_CHARACTERS, '_')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+|[\s.]+$/g, ''),
    MAX_FILE_STEM_BYTES,
  ).replace(/[\s.]+$/g, '')
  // A name made of separators alone still needs a readable file name.
  return /[^_. ]/.test(stem) ? stem : 'paper-reader-export'
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeHtmlAttribute(value: string): string {
  return escapeHtml(value).replace(/"/g, '&quot;')
}

// Exports keep explicit source languages alongside independently tagged translations.
function sourceLanguage(text: string, paperLanguage: ContentLanguage | undefined): ContentLanguage | undefined {
  if (contentLanguage(text) === 'en') return 'en'
  return blockLanguage(text, paperLanguage) ?? paperLanguage
}

function translationLanguage(text: string): ContentLanguage {
  return contentLanguage(text) ?? 'zh-CN'
}

function langAttribute(language: ContentLanguage | undefined): string {
  return language ? ` lang="${language}"` : ''
}

function markdownToExportHtml(markdown: string): string {
  const formulas: Array<{ token: string; latex: string; display: boolean; fallback: string }> = []
  const protectedMarkdown = markdown.replace(
    /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<!\\)\$([^\n$]+?)(?<!\\)\$/g,
    (match, dollarDisplay: string, bracketDisplay: string, parenInline: string, dollarInline: string) => {
      const display = dollarDisplay !== undefined || bracketDisplay !== undefined
      const latex = dollarDisplay ?? bracketDisplay ?? parenInline ?? dollarInline
      const token = `PAPERREADERMATHTOKEN${formulas.length}END`
      formulas.push({ token, latex: normalizeMineruLatexSource(latex), display, fallback: match })
      return token
    },
  )
  let html = sanitizeRichHtml(
    marked.parse(protectedMarkdown, {
      async: false,
      walkTokens(token) {
        if (token.type !== 'html') return
        const htmlToken = token as Token & { text: string; raw: string; block?: boolean }
        if (htmlToken.block && preservesBlockHtml(htmlToken.text)) return
        const value = splitPaperHtmlTags(htmlToken.text)
          .map((segment) => (segment.raw ? segment.value : escapeHtml(segment.value)))
          .join('')
        htmlToken.text = value
        htmlToken.raw = value
      },
    }) as string,
  )
  for (const formula of formulas) {
    let replacement: string
    try {
      replacement = katex.renderToString(formula.latex, {
        displayMode: formula.display,
        throwOnError: true,
        strict: false,
      })
    } catch {
      replacement = escapeHtml(formula.fallback)
    }
    html = html.split(formula.token).join(replacement)
  }
  return html
}

function markdownTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\n+/g, '<br>').trim()
}

function tableToMarkdown(
  html: string,
  blockId: string,
  translations: Record<string, string>,
  mode: PaperReaderExportLanguageMode,
): string {
  if (typeof DOMParser === 'undefined') return html
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const grid = expandPaperReaderTable(doc)
  if (grid.length === 0) return html
  const rows = grid.map((row) =>
    row.map((gridCell) => {
      if (!gridCell) return ''
      const source = buildTableCellTranslationText(gridCell.cell)
      const translated = normalizeText(
        translations[createPaperReaderTableCellTranslationId(blockId, gridCell.rowIndex, gridCell.columnIndex)],
      )
      if (mode === 'source') return source
      if (mode === 'translation') return translated || source
      return translated ? `${source}<br>${translated}` : source
    }),
  )
  const columnCount = rows[0].length
  const header = rows[0]
  const separator = Array.from({ length: columnCount }, () => '---')
  return [header, separator, ...rows.slice(1)]
    .map((row) => `| ${row.map(markdownTableCell).join(' | ')} |`)
    .join('\n')
}

function tableToHtml(
  html: string,
  blockId: string,
  translations: Record<string, string>,
  mode: PaperReaderExportLanguageMode,
  paperLanguage: ContentLanguage | undefined,
): string {
  if (typeof DOMParser === 'undefined') return html
  const unsafeDoc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html')
  const unsafeRoot = unsafeDoc.body.firstElementChild
  unsafeRoot?.querySelectorAll('eq').forEach((equation) => {
    const marker = unsafeDoc.createElement('span')
    marker.className = 'paper-reader-table-equation-source'
    marker.textContent = equation.textContent ?? ''
    equation.replaceWith(marker)
  })
  const safeTableHtml = sanitizeRichHtml(unsafeRoot?.innerHTML ?? html)
  const doc = new DOMParser().parseFromString(`<div>${safeTableHtml}</div>`, 'text/html')
  doc.querySelectorAll('tr').forEach((row, rowIndex) => {
    row.querySelectorAll('th,td').forEach((cell, columnIndex) => {
      const source = normalizeText(cell.textContent ?? '')
      const mathSpans = Array.from(cell.querySelectorAll('.paper-reader-table-equation-source'))
        .map((equation) => normalizeText(equation.textContent ?? ''))
        .filter(Boolean)
        .map((text) => ({ type: 'inline_equation' as const, text }))
      const translated = normalizeText(
        translations[createPaperReaderTableCellTranslationId(blockId, rowIndex, columnIndex)],
      )
      const cellBlock = {
        id: `${blockId}:cell:${rowIndex}:${columnIndex}`,
        pageIndex: 0,
        type: 'table',
        bbox: [0, 0, 0, 0] as [number, number, number, number],
        text: source,
        mathSpans,
      }
      const renderCellHtml = (value: string, translation: boolean): string =>
        markdownToExportHtml(
          translation
            ? prepareMineruTranslationContent(value, [cellBlock])
            : prepareMineruMathContent(value, [cellBlock]),
        )
      const setLanguage = (element: Element, language: ContentLanguage | undefined) => {
        if (language) element.setAttribute('lang', language)
      }
      cell.innerHTML = ''
      if (mode === 'translation' && translated) {
        setLanguage(cell, translationLanguage(translated))
        cell.innerHTML = renderCellHtml(translated, true)
      } else if (mode !== 'both') {
        setLanguage(cell, sourceLanguage(source, paperLanguage))
        cell.innerHTML = renderCellHtml(source, false)
      } else {
        const sourceDiv = doc.createElement('div')
        sourceDiv.className = 'source'
        setLanguage(sourceDiv, sourceLanguage(source, paperLanguage))
        sourceDiv.innerHTML = renderCellHtml(source, false)
        cell.appendChild(sourceDiv)
        if (translated) {
          const translationDiv = doc.createElement('div')
          translationDiv.className = 'translation'
          translationDiv.lang = translationLanguage(translated)
          translationDiv.innerHTML = renderCellHtml(translated, true)
          cell.appendChild(translationDiv)
        }
      }
    })
  })
  return doc.body.firstElementChild?.innerHTML ?? safeTableHtml
}

function renderTextBlockMarkdown(
  block: MineruLayoutBlock,
  translations: Record<string, string>,
  mode: PaperReaderExportLanguageMode,
  keepSourceInTranslation = false,
): string | null {
  const source = prepareSourceMarkdown(block).trim()
  const translation = prepareMineruTranslationMarkdown(block, translations[block.id] ?? '').trim()
  if (!source && !translation) return null
  if (mode === 'source') return source || null
  if (mode === 'translation') {
    if (translation) return translation
    return keepSourceInTranslation || isFormulaBlock(block) ? source || null : null
  }
  if (!translation) return source || null
  return `${source}\n\n${quoteMarkdown(translation)}`
}

function renderTextBlockHtml(
  block: MineruLayoutBlock,
  translations: Record<string, string>,
  mode: PaperReaderExportLanguageMode,
  paperLanguage: ContentLanguage | undefined,
  keepSourceInTranslation = false,
): string | null {
  const source = prepareSourceMarkdown(block).trim()
  const translation = prepareMineruTranslationMarkdown(block, translations[block.id] ?? '').trim()
  if (!source && !translation) return null
  const sourceLang = langAttribute(sourceLanguage(source, paperLanguage))
  const translationLang = langAttribute(translationLanguage(translation))
  if (mode === 'source') {
    return source ? `<div class="export-block source"${sourceLang}>${markdownToExportHtml(source)}</div>` : null
  }
  if (mode === 'translation') {
    if (translation) {
      return `<div class="export-block translation"${translationLang}>${markdownToExportHtml(translation)}</div>`
    }
    if (!(keepSourceInTranslation || isFormulaBlock(block)) || !source) return null
    return `<div class="export-block source"${sourceLang}>${markdownToExportHtml(source)}</div>`
  }
  const sourceHtml = source ? `<div class="source"${sourceLang}>${markdownToExportHtml(source)}</div>` : ''
  const translationHtml = translation
    ? `<div class="translation"${translationLang}>${markdownToExportHtml(translation)}</div>`
    : ''
  return `<div class="export-block">${sourceHtml}${translationHtml}</div>`
}

function renderMathInExportHtml(html: string): string {
  if (typeof DOMParser === 'undefined') return html
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html')
  doc.querySelectorAll('span[data-type="inlineMath"]').forEach((span) => {
    const latex = span.getAttribute('data-latex')
    if (!latex) return
    try {
      const wrapper = doc.createElement('span')
      wrapper.innerHTML = katex.renderToString(latex, {
        displayMode: span.getAttribute('data-display') === 'yes',
        throwOnError: false,
        strict: false,
      })
      span.replaceWith(...Array.from(wrapper.childNodes))
    } catch {
      // Keep the readable LaTeX fallback when KaTeX cannot render one expression.
    }
  })
  return doc.body.firstElementChild?.innerHTML ?? html
}

async function loadMathSvgRenderer(): Promise<MathSvgRenderer> {
  if (mathSvgRendererPromise) return mathSvgRendererPromise
  mathSvgRendererPromise = (async () => {
    const [{ mathjax }, { TeX }, { SVG }, { liteAdaptor }, { RegisterHTMLHandler }, { AllPackages }] =
      await Promise.all([
        import('mathjax-full/js/mathjax.js'),
        import('mathjax-full/js/input/tex.js'),
        import('mathjax-full/js/output/svg.js'),
        import('mathjax-full/js/adaptors/liteAdaptor.js'),
        import('mathjax-full/js/handlers/html.js'),
        import('mathjax-full/js/input/tex/AllPackages.js'),
      ])
    const adaptor = liteAdaptor()
    RegisterHTMLHandler(adaptor)
    return {
      render(latex: string, display: boolean): string {
        const document = mathjax.document('', {
          InputJax: new TeX({ packages: AllPackages }),
          OutputJax: new SVG({ fontCache: 'local' }),
        })
        const container = document.convert(latex, { display })
        const markup = adaptor.outerHTML(container)
        const svg = markup.match(/<svg\b[\s\S]*<\/svg>/)?.[0]
        if (!svg) throw new Error('MathJax did not produce SVG output')
        const credit = `Generated with MathJax ${mathjax.version} (https://github.com/mathjax/MathJax-src, Apache-2.0)`
        return svg.replace('</svg>', `<!-- ${credit} --></svg>`)
      },
    }
  })()
  return mathSvgRendererPromise
}

function svgDataUri(svg: string): string {
  const bytes = new TextEncoder().encode(svg)
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`
}

function mathImageStyle(svg: string): string {
  const widthEx = Number(svg.match(/\bwidth="([0-9.]+)ex"/)?.[1])
  const heightEx = Number(svg.match(/\bheight="([0-9.]+)ex"/)?.[1])
  if (!Number.isFinite(widthEx) || !Number.isFinite(heightEx)) return 'width:auto;height:1em'
  return `width:${(widthEx * 0.5).toFixed(3)}em;height:${(heightEx * 0.5).toFixed(3)}em`
}

function splitEquationTag(latex: string): { formula: string; tag: string | null } {
  const match = latex.match(/\\tag\s*\{\s*([^{}]+?)\s*\}\s*$/)
  if (!match || match.index === undefined) return { formula: latex, tag: null }
  return { formula: latex.slice(0, match.index).trim(), tag: match[1].trim() }
}

async function renderMathAsSvgImages(html: string): Promise<string> {
  if (typeof DOMParser === 'undefined') return html
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const renderer = await loadMathSvgRenderer()
  const svgCache = new Map<string, string>()
  const formulas = [
    ...Array.from(doc.querySelectorAll('.katex-display')).map((element) => ({ element, display: true })),
    ...Array.from(doc.querySelectorAll('.katex')).flatMap((element) =>
      element.closest('.katex-display') ? [] : [{ element, display: false }],
    ),
  ]

  for (const { element, display } of formulas) {
    const latex = element.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim()
    if (!latex) continue
    try {
      const { formula, tag } = splitEquationTag(latex)
      const cacheKey = `${display ? 'display' : 'inline'}:${formula}`
      let svg = svgCache.get(cacheKey)
      if (!svg) {
        svg = renderer.render(formula, display)
        svgCache.set(cacheKey, svg)
      }
      const image = doc.createElement('img')
      image.src = svgDataUri(svg)
      image.alt = latex
      image.setAttribute('style', mathImageStyle(svg))
      if (display) {
        image.className = 'export-math-display-image'
        const wrapper = doc.createElement('div')
        wrapper.className = 'export-math-display'
        wrapper.appendChild(image)
        if (tag) {
          const tagElement = doc.createElement('span')
          tagElement.className = 'export-math-tag'
          tagElement.textContent = `(${tag})`
          wrapper.appendChild(tagElement)
        }
        element.replaceWith(wrapper)
      } else {
        image.className = 'export-math-inline'
        element.replaceWith(image)
      }
    } catch {
      // Keep the KaTeX markup as a readable fallback if one formula cannot be converted.
    }
  }
  return `<!doctype html>\n${doc.documentElement.outerHTML}`
}

function renderFigureMarkdown(block: MineruLayoutBlock, input: PaperReaderExportInput): string | null {
  const caption = prepareSourceMarkdown(block).trim()
  const page = block.pageIndex + 1
  // A caller that ships no image files, such as the CLI, links the image kept on the server.
  const serverPath = block.imagePath ? resolveImageSrc(block.imagePath, input.baseImagePath) : null
  const path = input.figures ? input.figures.find((item) => item.blockId === block.id)?.path : serverPath
  if (path) {
    const alt = normalizeText(block.text) || `Figure from page ${page}`
    const image = `![${alt.replace(/[\\[\]]/g, '\\$&')}](${path})`
    return caption ? `${image}\n\n${caption}` : image
  }
  if (!input.figures) return caption || null
  const missing = `*Figure on page ${page} could not be included.*`
  return caption ? `${missing}\n\n${caption}` : missing
}

function renderImageHtml(
  block: MineruLayoutBlock,
  baseImagePath: string,
  paperLanguage: ContentLanguage | undefined,
  pageSize?: PdfFigurePageSize,
): string | null {
  if (!isPaperReaderFigureBlock(block)) return null
  const validBbox = hasValidBbox(block.bbox)
  if (!block.imagePath && !validBbox) return null
  const src = block.imagePath ? resolveImageSrc(block.imagePath, baseImagePath) : '#pdf-figure'
  const alt = normalizeText(block.text) || `Figure from page ${block.pageIndex + 1}`
  let cropAttrs = ''
  if (validBbox) {
    cropAttrs = ` data-pdf-page="${block.pageIndex}" data-pdf-bbox="${escapeHtmlAttribute(block.bbox.join(','))}"`
    if (pageSize && [pageSize.width, pageSize.height].every((value) => Number.isFinite(value) && value > 0)) {
      cropAttrs += ` data-pdf-page-size="${pageSize.width},${pageSize.height}"`
    }
  }
  return `<figure class="export-block"${langAttribute(sourceLanguage(block.text ?? '', paperLanguage))}><img src="${escapeHtmlAttribute(src)}" alt="${escapeHtmlAttribute(alt)}"${cropAttrs}>${alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ''}</figure>`
}

function tableHasSameCaption(tableHtml: string, captionHtml: string): boolean {
  if (typeof DOMParser === 'undefined') return false
  const tableDocument = new DOMParser().parseFromString(`<div>${tableHtml}</div>`, 'text/html')
  const captions = Array.from(tableDocument.querySelectorAll('caption'))
  if (captions.length === 0) return false
  const captionDocument = new DOMParser().parseFromString(`<div>${captionHtml}</div>`, 'text/html')
  const captionText = normalizeText(captionDocument.body.textContent ?? '')
  return captions.some((caption) => normalizeText(caption.textContent ?? '') === captionText)
}

export function buildPaperReaderExportMarkdown(input: PaperReaderExportInput): string {
  const parts = [`# ${input.title}`, '']
  for (const block of sortedBlocks(input.blocks)) {
    if (isPaperReaderFigureBlock(block)) {
      const figure = renderFigureMarkdown(block, input)
      if (figure) parts.push(figure, '')
      continue
    }
    if (block.type === 'table' && block.html) {
      // MinerU keeps a table's caption and notes in the block text and the table body in html.
      const caption = renderTextBlockMarkdown(block, input.translations, input.languageMode, true)
      if (caption) parts.push(caption, '')
      parts.push(tableToMarkdown(block.html, block.id, input.translations, input.languageMode), '')
      continue
    }
    if (TEXT_BLOCK_TYPES.has(block.type) || block.text?.trim()) {
      const text = renderTextBlockMarkdown(block, input.translations, input.languageMode)
      if (text) parts.push(text, '')
    }
  }
  return `${parts.join('\n').trim()}\n`
}

export function buildPaperReaderExportHtml(input: PaperReaderExportInput): string {
  const paperLanguage = contentLanguage(
    input.blocks.map((block) => (block.type === 'table' && block.html ? block.html : (block.text ?? ''))).join('\n'),
  )
  const titleLang = langAttribute(sourceLanguage(input.title, paperLanguage))
  const bodyParts: string[] = [`<h1${titleLang}>${escapeHtml(input.title)}</h1>`]
  for (const block of sortedBlocks(input.blocks)) {
    if (isPaperReaderFigureBlock(block)) {
      const image = renderImageHtml(block, input.baseImagePath, paperLanguage, input.pageSizes?.[block.pageIndex])
      if (image) bodyParts.push(image)
      continue
    }
    if (block.type === 'table' && block.html) {
      // MinerU keeps a table's caption and notes in the block text and the table body in html.
      const caption = renderTextBlockHtml(block, input.translations, input.languageMode, paperLanguage, true)
      if (caption && !tableHasSameCaption(block.html, caption)) bodyParts.push(caption)
      bodyParts.push(
        `<div class="export-block table-block">${tableToHtml(block.html, block.id, input.translations, input.languageMode, paperLanguage)}</div>`,
      )
      continue
    }
    if (TEXT_BLOCK_TYPES.has(block.type) || block.text?.trim()) {
      const text = renderTextBlockHtml(block, input.translations, input.languageMode, paperLanguage)
      if (text) bodyParts.push(text)
    }
  }
  const body = renderMathInExportHtml(bodyParts.join('\n'))
  const documentLanguage = contentLanguage(buildPaperReaderExportMarkdown({ ...input, figures: undefined })) ?? 'en'
  return `<!doctype html>
<html lang="${documentLanguage}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(input.title)}</title>
  <!-- KaTeX ${katex.version} inline CSS (https://github.com/KaTeX/KaTeX)
${katexLicense}
  -->
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.27/dist/katex.min.css">
  <style>
    ${FONT_STACKS_CSS}
    ${katexCss}
    ${KATEX_FALLBACK_CSS}
    body { font-family: var(--font-sans); line-height: 1.65; max-width: 900px; margin: 0 auto; padding: 32px; color: #1f2937; }
    h1 { font-family: var(--font-serif); border-bottom: 1px solid #e5e7eb; padding-bottom: 12px; }
    /* Browsers and WeasyPrint resolve var() here. :where() lets more specific code styles take precedence. */
    :where(code, kbd, pre, samp) { font-family: var(--font-mono); }
    .export-block { margin: 0 0 18px; }
    .source { margin: 0 0 4px; }
    .translation { margin: 4px 0 0; color: #374151; }
    img { max-width: 100%; height: auto; border-radius: 6px; }
    .export-math-inline { display: inline; max-width: 100%; border-radius: 0; vertical-align: -0.1em; }
    .export-math-display { margin: 1em 0; text-align: center; }
    .export-math-display img { max-width: 100%; border-radius: 0; }
    .export-math-tag { float: right; margin-left: 0.75em; }
    figcaption { color: #6b7280; font-size: 0.9em; }
    table { border-collapse: collapse; width: 100%; margin: 12px 0; }
    th, td { border: 1px solid #d1d5db; padding: 8px; vertical-align: top; }
    th { background: #f3f4f6; }
  </style>
</head>
<body>
${body}
</body>
</html>`
}

function blobFromText(content: string, type: string): Blob {
  return new Blob([content], { type })
}

export async function createPaperReaderExportFiles(
  input: CreatePaperReaderExportFilesInput,
): Promise<PaperReaderExportFile[]> {
  const fileStem = sanitizeFileStem(input.title)
  const files: PaperReaderExportFile[] = []
  const markdown = input.formats.includes('markdown') ? buildPaperReaderExportMarkdown(input) : null
  const html =
    input.formats.includes('html') || input.formats.includes('pdf') ? buildPaperReaderExportHtml(input) : null

  if (markdown !== null) {
    files.push({
      fileName: `${fileStem}.md`,
      mimeType: 'text/markdown;charset=utf-8',
      content: blobFromText(markdown, 'text/markdown;charset=utf-8'),
    })
  }
  if (input.formats.includes('html') && html !== null) {
    files.push({
      fileName: `${fileStem}.html`,
      mimeType: 'text/html;charset=utf-8',
      content: input.renderHtml ? await input.renderHtml(html) : blobFromText(html, 'text/html;charset=utf-8'),
    })
  }
  if (input.formats.includes('pdf')) {
    if (!input.renderPdf || html === null) throw new Error('PDF renderer is required')
    const pdfHtml = await renderMathAsSvgImages(html)
    files.push({
      fileName: `${fileStem}.pdf`,
      mimeType: 'application/pdf',
      content: await input.renderPdf(pdfHtml),
    })
  }
  if (markdown !== null) {
    for (const figure of input.figures) {
      if (!figure.path || !figure.content) continue
      files.push({
        fileName: figure.path,
        mimeType: figure.content.type,
        content: figure.content,
      })
    }
  }
  return files
}

export async function createPaperReaderExportArchive(
  files: PaperReaderExportFile[],
  title: string,
): Promise<PaperReaderExportFile> {
  const zip = new JSZip()
  for (const file of files) {
    zip.file(file.fileName, file.content)
  }
  return {
    fileName: `${sanitizeFileStem(title)}.zip`,
    mimeType: 'application/zip',
    content: await zip.generateAsync({ type: 'blob' }),
  }
}

export function downloadPaperReaderExportFile(file: PaperReaderExportFile): void {
  const url = window.URL.createObjectURL(file.content)
  const link = document.createElement('a')
  link.href = url
  link.download = file.fileName
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  window.URL.revokeObjectURL(url)
}
