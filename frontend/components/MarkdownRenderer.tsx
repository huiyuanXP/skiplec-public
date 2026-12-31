import { ContentText } from '@/components/ContentText'
import {
  Children,
  cloneElement,
  Component,
  createContext,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ComponentProps, HTMLAttributes, ImgHTMLAttributes, MouseEvent, ReactNode, TableHTMLAttributes } from 'react'
import { createPortal } from 'react-dom'
import ReactMarkdown, { Components, defaultUrlTransform, type ExtraProps } from 'react-markdown'
import { useTranslation } from 'react-i18next'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import rehypeHighlight from 'rehype-highlight'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from 'rehype-sanitize'
import { renderToString as renderKatexToString } from 'katex'
import { LoaderCircle, X } from 'lucide-react'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { formatProviderError } from '@/lib/providerErrors'
import { contentLanguage, type ContentLanguage } from '@/lib/contentLanguage'
import {
  acceptsRuntimeLanguage,
  runtimeLanguage,
  setRuntimeLanguage,
  useInterfaceLanguage,
} from '@/lib/interfaceLanguage'
import { scrollToHeadingAnchor } from '@/lib/headingAnchor'
import { isMermaidLanguage } from '@/lib/mermaid'
import { rehypeBlockLanguages } from '@/lib/rehypeBlockLanguages'
import { rehypeChapterEnds } from '@/lib/rehypeChapterEnds'
import {
  prepareMineruSourceBlocks,
  rehypeMineruLiteralTags,
  rehypeMineruSourceBlocks,
  shiftMineruSourceLineRanges,
  type MineruSourceLineRange,
} from '@/lib/mineruSourceBlocks'
import { controlField, controlIconButton } from '@/components/ui/controls'
import { AuthImage } from './AuthImage'
import { ImagePreviewDialog, type ImagePreviewSource } from './ImagePreviewDialog'
import { RetranslateButton } from './RetranslateButton'
import {
  failedImageReplacementAttributes,
  findPreviewImageInRoot,
  imagePreviewTriggerProps,
  type ImagePreviewTriggerProps,
} from '../lib/imagePreviewTrigger'
import { MermaidDiagram } from './MermaidDiagram'
import { PdfFigureImage } from './PdfFigureImage'
import { VideoCitationPill } from './VideoCitationPill'
import { videoReferenceFromCitationAttrs, videoReferenceFromFrameSrc } from '../lib/videoCitations'
import type { PdfFigureCropper, PdfFigurePageSize } from '../lib/pdfFigureCropper'
import { computeCitationPreviewPosition } from './TiptapEditor/extensions/citationPreviewPosition'
import { resolveCitationPreviewPage, type CitationPdfEntry } from './TiptapEditor/extensions/CitationNode'
import type { MineruLayoutBlock } from '../services/api/types'
import {
  assignListItemBlocks,
  createMineruMatcher,
  excludeMineruBlocks,
  findMatchingMineruBlock,
  findListMineruBlocks,
  type MineruMatcher,
} from '../lib/mineruTextMatcher'
import {
  flashMineruBlockClick,
  getCurrentMineruBlockSelection,
  MINERU_BLOCK_HOVER_CLASS,
  MINERU_BLOCK_HOVER_EVENT,
  MINERU_BLOCK_SELECT_EVENT,
  MINERU_BLOCK_SELECTED_CLASS,
  syncMineruBlockClass,
  type MineruBlockEventDetail,
  type MineruBlockEventSource,
} from '../lib/mineruBlockEvents'
import { annotatePaperReaderTableHtmlCells } from '../lib/paperReaderTableTranslations'
import { isPaperReaderFigureBlock } from '../lib/paperReaderLensWorkspace'
import { DOCUMENT_HTML_TAGS, FORBIDDEN_CONTAINER_TAGS, MATHML_ATTRIBUTES, MATHML_TAGS } from '../lib/richHtmlPolicy'
import {
  normalizeMineruLatexSource,
  prepareMineruMathContent,
  prepareMineruTranslationContent,
} from '../lib/mineruMath'

// Import KaTeX CSS for math rendering
import 'katex/dist/katex.min.css'
// Import highlight.js theme for code syntax highlighting
import 'highlight.js/styles/github.css'

type RehypePlugins = NonNullable<ComponentProps<typeof ReactMarkdown>['rehypePlugins']>

// Attributes the default schema allows on every element that raw note HTML must not carry:
// form submission settings, and `id`/`name` (DOM clobbering). Heading ids are added by the
// renderer's own components after sanitizing; GFM footnote ids are allowed per element below.
const BLOCKED_GLOBAL_ATTRIBUTES = new Set(['id', 'name', 'action', 'method', 'encType', 'acceptCharset'])

/**
 * Raw HTML in notes, translations and MinerU blocks is parsed by rehypeRaw and then
 * sanitized before KaTeX and highlight.js add their generated markup. The schema extends
 * the GitHub-style default with the shared rich-HTML policy: `class` and `data-*` on every
 * element (MinerU block ids, citation pills, artifact classes), figure/document tags, MathML,
 * and image data URLs.
 */
const rawHtmlSanitizeSchema: SanitizeSchema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), ...DOCUMENT_HTML_TAGS, ...MATHML_TAGS],
  strip: [...(defaultSchema.strip ?? []), ...FORBIDDEN_CONTAINER_TAGS],
  clobber: [],
  attributes: {
    ...defaultSchema.attributes,
    '*': [
      ...(defaultSchema.attributes?.['*'] ?? []).filter(
        (attribute) => typeof attribute !== 'string' || !BLOCKED_GLOBAL_ATTRIBUTES.has(attribute),
      ),
      'className',
      'data*',
      ...MATHML_ATTRIBUTES,
    ],
    a: [...(defaultSchema.attributes?.a ?? []), ['id', /^user-content-fnref-/]],
    h2: [...(defaultSchema.attributes?.h2 ?? []), ['id', 'footnote-label']],
    li: [...(defaultSchema.attributes?.li ?? []), ['id', /^user-content-fn-/]],
  },
  protocols: {
    ...defaultSchema.protocols,
    src: [...(defaultSchema.protocols?.src ?? []), 'data'],
  },
}

const TRANSLATION_REHYPE_PLUGINS: RehypePlugins = [
  rehypeMineruLiteralTags,
  rehypeRaw,
  [rehypeSanitize, rawHtmlSanitizeSchema],
  rehypeKatex,
]

// Stable defaults: a fresh array per render would rebuild the renderer components and remount every block.
const NO_BLOCKS: MineruLayoutBlock[] = []
const NO_STRINGS: string[] = []
const NO_TEXT_RECORD: Record<string, string> = {}
const NO_CITATIONS: CitationPdfEntry[] = []
const NO_LINE_RANGES: MineruSourceLineRange[] = []
const EMPTY_MINERU_MATCHER = createMineruMatcher([])

interface MarkdownRendererProps {
  content: string
  baseImagePath: string
  className?: string
  /** Language of the content when the caller knows it; otherwise it is read from the text. */
  lang?: ContentLanguage
  blockTranslations?: Record<string, string>
  blockNotes?: Record<string, string>
  boardBlockIds?: string[]
  /** Blocks being translated or retranslated; each shows a spinner until it succeeds or fails. */
  activeTranslationBlockIds?: string[]
  /** Re-runs the model on one translated block; the control appears beside the block's translation. */
  onRetranslateBlock?: (blockId: string) => void
  /** Blocks the current settings translate; the control of any other block is unavailable. Omit for all. */
  retranslatableBlockIds?: string[]
  /** Explains an unavailable retranslate control. */
  retranslateUnavailableHint?: string
  /** Last failure of each block, already localized; the block keeps its retry entry and shows the reason. */
  translationFailures?: Record<string, string>
  /** Blocks a click translates; each carries a "Translatable" label that is itself a button. */
  clickTranslateBlockIds?: string[]
  /** Translates one block from its label or its failure notice. */
  onTranslateBlock?: (blockId: string) => void
  retranslateBlockLabel?: (blockId: string) => string
  retranslateBlockHint?: string
  /** Compatibility prop used by streaming callers to provide a stable render identity. */
  id?: string
  mineruBlocks?: MineruLayoutBlock[]
  /** Deprecated: hover state is synced imperatively to avoid re-rendering large Markdown trees. */
  activeBlockId?: string | null
  onMineruBlockHover?: (blockId: string | null, source: MineruBlockEventSource) => void
  onMineruBlockClick?: (blockId: string, source: MineruBlockEventSource) => void
  onBlockNoteChange?: (blockId: string, text: string) => void
  /** Removes a block from the paper board when the user clicks the unpin control on its badge. */
  onUnpinBlock?: (blockId: string) => void
  pdfEntries?: CitationPdfEntry[]
  pdfFigureCropper?: PdfFigureCropper | null
  mineruPageSizes?: Record<number, PdfFigurePageSize>
  resolveImageSource?: (src: string) => string | undefined
  renderCitationPreview?: (hash: string, page: number) => ReactNode
  /** Render video citations and frame-image time capsules as clickable video-jump controls. */
  enableVideoCitations?: boolean
  /** Let the page own the image preview dialog and its toolbar actions. */
  onPreviewImage?: (image: ImagePreviewSource) => void
  /** Render an empty container at the end of each chapter for per-chapter cards. */
  chapterEnds?: boolean
  /**
   * Content is the paper's generated Markdown, one parse block per source line. Block ids come from
   * each line's block instead of matching rendered text.
   */
  blockPerLine?: boolean
}

interface MarkdownTableProps extends TableHTMLAttributes<HTMLTableElement> {
  node?: unknown
}

function classTokens(className: unknown): string[] {
  if (Array.isArray(className)) return className.flatMap(classTokens)
  if (typeof className === 'string') return className.split(/\s+/).filter(Boolean)
  return []
}

function katexAnnotationText(node: ReactNode): string | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = katexAnnotationText(child)
      if (found !== null) return found
    }
    return null
  }
  if (!isValidElement(node)) return null
  const props = node.props as { children?: ReactNode; encoding?: unknown }
  if (node.type === 'annotation' && props.encoding === 'application/x-tex') {
    return reactNodeText(props.children)
  }
  return katexAnnotationText(props.children)
}

function reactNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(reactNodeText).join(' ')
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: ReactNode; className?: unknown } }).props
    if (classTokens(props?.className).some((name) => name === 'katex' || name === 'katex-display')) {
      const tex = katexAnnotationText(props?.children)
      if (tex !== null) return tex
    }
    return reactNodeText(props?.children)
  }
  return ''
}

function withMineruHover(
  children: ReactNode,
  className: string,
  matcher: MineruMatcher,
): {
  className: string
  'data-mineru-block-id'?: string
} {
  const block = findMatchingMineruBlock(reactNodeText(children), matcher)
  return block ? mineruBlockProps(block.id, className) : { className }
}

function mineruBlockProps(blockId: string, className: string) {
  const classNames = [className, 'rounded-sm transition-colors']
  if (getCurrentMineruBlockSelection() === blockId) {
    classNames.push(MINERU_BLOCK_SELECTED_CLASS)
  }

  return {
    className: classNames.join(' '),
    'data-mineru-block-id': blockId,
  }
}

function mineruElementProps(
  props: Record<string, unknown>,
  children: ReactNode,
  className: string,
  blockPerLine: boolean,
  matcher: MineruMatcher,
): { className: string; 'data-mineru-block-id'?: string } {
  if (blockPerLine) {
    const blockId = props['data-mineru-block-id']
    return typeof blockId === 'string' && blockId ? mineruBlockProps(blockId, className) : { className }
  }
  return withMineruHover(children, className, matcher)
}

/** Translation, note and click-translate label of a paper block with a source id. */
function renderSourceBlockExtras(blockId: string | undefined, annotations: ReactNode): ReactNode {
  if (!blockId) return null
  return (
    <>
      <MineruTranslation blockId={blockId} />
      {annotations}
      <MineruTranslateLabel blockId={blockId} />
    </>
  )
}

interface MineruTranslationState {
  translations: Record<string, string>
  busyIds: ReadonlySet<string>
  failures: Record<string, string>
  clickTranslateIds: ReadonlySet<string>
  onTranslateBlock?: (blockId: string) => void
  onRetranslateBlock?: (blockId: string) => void
  retranslateLabel: (blockId: string) => string
  retranslateHint?: string
  retranslatableIds: ReadonlySet<string> | null
  retranslateUnavailableHint?: string
}

const defaultRetranslateLabel = (blockId: string) => `Retranslate block ${blockId}`

// Translation progress reaches the blocks through context, so the block elements stay mounted while it
// changes: keyboard focus, text selections and highlight ranges survive.
const MineruTranslationContext = createContext<MineruTranslationState>({
  translations: {},
  busyIds: new Set(),
  failures: {},
  clickTranslateIds: new Set(),
  retranslateLabel: defaultRetranslateLabel,
  retranslatableIds: null,
})

function swallow(event: MouseEvent): void {
  event.preventDefault()
  event.stopPropagation()
}

const MineruTranslationText = memo(function MineruTranslationText({ translation }: { translation: string }) {
  return (
    <span className="notranslate immersive-translate-target-inner immersive-translate-target-translation-theme-none-inner">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={TRANSLATION_REHYPE_PLUGINS}
        components={translationMarkdownComponents}
        urlTransform={markdownUrlTransform}
      >
        {prepareMineruTranslationContent(translation)}
      </ReactMarkdown>
    </span>
  )
})

function RetranslateControl({ blockId }: { blockId: string }): JSX.Element {
  const { t } = useTranslation()
  const interfaceLanguage = useInterfaceLanguage()
  const {
    busyIds,
    failures,
    onRetranslateBlock,
    retranslateLabel,
    retranslateHint,
    retranslatableIds,
    retranslateUnavailableHint,
  } = useContext(MineruTranslationContext)
  const busy = busyIds.has(blockId)
  const failure = failures[blockId]
  const failed = failure !== undefined
  const available = retranslatableIds?.has(blockId) ?? true
  return (
    <span
      {...interfaceLanguage}
      data-mineru-transient=""
      className="notranslate ml-1 inline-flex flex-wrap items-baseline gap-x-2 align-middle"
    >
      <RetranslateButton
        label={retranslateLabel(blockId)}
        hint={available ? retranslateHint : retranslateUnavailableHint}
        busy={busy}
        failed={failed}
        available={available}
        onClick={() => onRetranslateBlock?.(blockId)}
      />
      {!busy && failure && (
        <span className="min-w-0 break-words font-sans text-xs font-normal leading-5 text-muted-foreground">
          {formatProviderError(failure, t)}
        </span>
      )}
    </span>
  )
}

function TranslationActivity(): JSX.Element {
  const { t } = useTranslation()
  const interfaceLanguage = useInterfaceLanguage()
  return (
    <span
      {...interfaceLanguage}
      role="status"
      aria-label={t('Translating block')}
      data-mineru-transient=""
      className="notranslate ml-1 inline-flex align-middle text-muted-foreground"
    >
      <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
    </span>
  )
}

function TranslationFailure({ blockId }: { blockId: string }): JSX.Element {
  const { t } = useTranslation()
  const { onTranslateBlock, failures } = useContext(MineruTranslationContext)
  const failure = failures[blockId]
  const interfaceLanguage = useInterfaceLanguage()
  return (
    <span
      {...interfaceLanguage}
      data-mineru-transient=""
      className="notranslate ml-1 inline-flex flex-wrap items-baseline gap-x-2 align-middle font-sans text-xs font-normal leading-5"
    >
      <button
        type="button"
        className="rounded text-destructive underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/40"
        onClick={(event) => {
          swallow(event)
          onTranslateBlock?.(blockId)
        }}
      >
        {t('Translation failed, click to retry')}
      </button>
      {failure && (
        <span className="min-w-0 break-words text-muted-foreground">{formatProviderError(failure, t)}</span>
      )}
    </span>
  )
}

/** One block's translation, its progress and its failure notice, all placed after the source text. */
function MineruTranslation({ blockId }: { blockId: string | undefined }): JSX.Element | null {
  const { translations, busyIds, failures, onTranslateBlock, onRetranslateBlock } = useContext(MineruTranslationContext)
  const translation = blockId ? translations[blockId]?.trim() : undefined
  // Translations are written in Chinese, so text with no prose of its own takes that language.
  const lang = useMemo(() => (translation ? (contentLanguage(translation) ?? 'zh-CN') : undefined), [translation])
  if (!blockId) return null
  const busy = busyIds.has(blockId)
  return (
    <>
      {translation && (
        <span
          data-mineru-injected=""
          data-mineru-translation-id={blockId}
          className="notranslate immersive-translate-target-wrapper"
          lang={lang}
        >
          <br />
          <span className="notranslate immersive-translate-target-translation-theme-none immersive-translate-target-translation-block-wrapper-theme-none immersive-translate-target-translation-block-wrapper">
            <MineruTranslationText translation={translation} />
            {onRetranslateBlock && <RetranslateControl blockId={blockId} />}
          </span>
        </span>
      )}
      {busy && <TranslationActivity />}
      {!busy && !translation && failures[blockId] !== undefined && onTranslateBlock && (
        <TranslationFailure blockId={blockId} />
      )}
    </>
  )
}

function TranslateLabelButton({ blockId, pending }: { blockId: string; pending: boolean }): JSX.Element {
  const { t } = useTranslation()
  const { onTranslateBlock } = useContext(MineruTranslationContext)
  const interfaceLanguage = useInterfaceLanguage()
  return (
    <button
      {...interfaceLanguage}
      type="button"
      data-mineru-transient=""
      data-pending={pending || undefined}
      className="mineru-translate-label notranslate"
      aria-label={pending ? t('Translating…') : t('Click to translate')}
      aria-disabled={pending || undefined}
      onClick={(event) => {
        // A click on a pending label stays here, so it never reaches the block behind it.
        swallow(event)
        if (!pending) onTranslateBlock?.(blockId)
      }}
    >
      {pending ? (
        <span>{t('Translating…')}</span>
      ) : (
        <>
          <span className="mineru-translate-label-rest">{t('Translatable')}</span>
          <span className="mineru-translate-label-action">{t('Click to translate')}</span>
        </>
      )}
    </button>
  )
}

/** The label at a block's top-left corner; it shows on hover and keyboard focus. */
function MineruTranslateLabel({ blockId }: { blockId: string | undefined }): JSX.Element | null {
  const { clickTranslateIds, busyIds, onTranslateBlock } = useContext(MineruTranslationContext)
  if (!blockId || !onTranslateBlock || !clickTranslateIds.has(blockId)) return null
  return <TranslateLabelButton blockId={blockId} pending={busyIds.has(blockId)} />
}

// Scopes which blocks the elements inside may claim: the remaining blocks inside a list holding
// `list` blocks.
const MineruListScopeContext = createContext<MineruMatcher | null>(null)

// Set for an item of a `list` block that shares its rendered list with other blocks.
const MineruListItemContext = createContext<string | null>(null)

function getNoteTextareaRows(text: string): number {
  const rows = text.split('\n').reduce((total, line) => total + Math.max(1, Math.ceil(line.length / 72)), 0)
  return Math.min(Math.max(rows, 1), 3)
}

function MineruReaderNoteEditor({
  blockId,
  note,
  onBlockNoteChange,
}: {
  blockId: string
  note: string
  onBlockNoteChange: (blockId: string, text: string) => void
}): JSX.Element {
  const { t } = useTranslation()
  const [draft, setDraft] = useState(note)

  useEffect(() => {
    setDraft(note)
  }, [note])

  return (
    <textarea
      name="block-note"
      {...runtimeLanguage(contentLanguage(draft))}
      aria-label={t('Edit block note')}
      value={draft}
      rows={getNoteTextareaRows(draft)}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={(event) => onBlockNoteChange(blockId, event.currentTarget.value)}
      onClick={(event) => event.stopPropagation()}
      onMouseUp={(event) => event.stopPropagation()}
      className={cn(controlField, 'block resize-y rounded-md px-2 py-1.5')}
    />
  )
}

function PinBadge({
  blockId,
  onUnpinBlock,
}: {
  blockId: string
  onUnpinBlock?: (blockId: string) => void
}): JSX.Element {
  const { t } = useTranslation()
  const interfaceLanguage = useInterfaceLanguage()
  return (
    <span
      {...interfaceLanguage}
      className="mb-1 inline-flex items-center gap-1 rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[11px] uppercase tracking-wide"
    >
      {t('Pinned in paper')}
      {onUnpinBlock && (
        <Tooltip>
          <button
            type="button"
            aria-label={t('Unpin from paper')}
            className={cn(controlIconButton, "relative size-4 rounded after:absolute after:-inset-1 after:content-[''] [&_svg]:size-3")}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              onUnpinBlock(blockId)
            }}
            onMouseDown={(event) => event.stopPropagation()}
            onMouseUp={(event) => event.stopPropagation()}
          >
            <X aria-hidden="true" />
          </button>
        </Tooltip>
      )}
    </span>
  )
}

function renderMineruReaderAnnotations(
  blockId: string | undefined,
  blockNotes: Record<string, string>,
  boardBlockIds: ReadonlySet<string>,
  onBlockNoteChange?: (blockId: string, text: string) => void,
  onUnpinBlock?: (blockId: string) => void,
): ReactNode {
  if (!blockId) return null
  const note = blockNotes[blockId]?.trim()
  const isPinned = boardBlockIds.has(blockId)
  if (!note && !isPinned) return null

  return (
    <span
      data-mineru-injected=""
      data-mineru-note=""
      className="notranslate mt-2 block rounded-md border border-foreground/10 bg-foreground/[0.03] px-3 py-2 text-sm text-muted-foreground"
    >
      {isPinned && <PinBadge blockId={blockId} onUnpinBlock={onUnpinBlock} />}
      {note &&
        (onBlockNoteChange ? (
          <MineruReaderNoteEditor blockId={blockId} note={note} onBlockNoteChange={onBlockNoteChange} />
        ) : (
          <span {...runtimeLanguage(contentLanguage(note))} className="block whitespace-pre-wrap">
            <ContentText text={note} />
          </span>
        ))}
    </span>
  )
}

function getTableCellTranslationId(props: Record<string, unknown>): string | undefined {
  const value = props['data-mineru-table-cell-id']
  return typeof value === 'string' ? value : undefined
}

function resolveImageSrc(src: unknown, baseImagePath: string): string | undefined {
  if (typeof src !== 'string' || !src) return undefined
  if (/^(https?:)?\/\//.test(src) || src.startsWith('data:') || src.startsWith('blob:')) return src
  if (src.startsWith('#')) return src
  const basePath = baseImagePath.endsWith('/') ? baseImagePath : `${baseImagePath}/`
  try {
    return new URL(src, new URL(basePath, window.location.origin)).toString()
  } catch {
    return `${basePath}${src.replace(/^\.?\//, '')}`
  }
}

function markdownUrlTransform(value: string): string {
  if (/^data:image\/(?:png|jpe?g|gif|webp|svg\+xml);/i.test(value)) {
    return value
  }
  return defaultUrlTransform(value)
}

const translationMarkdownComponents: Components = {
  p({ children }) {
    return <>{children}</>
  },
}

function escapeHtmlAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function hasUsefulImageSize(block: MineruLayoutBlock): boolean {
  const [x1, y1, x2, y2] = block.bbox
  return x2 - x1 >= 32 && y2 - y1 >= 24
}

function renderMineruKatexHtml(source: string, displayMode: boolean): string {
  const latex = normalizeMineruLatexSource(source)
  try {
    return renderKatexToString(latex, { throwOnError: false, displayMode, strict: false })
  } catch {
    return escapeHtmlText(latex)
  }
}

function renderMineruEquations(html: string): string {
  return html.replace(/<eq\b([^>]*)>([\s\S]*?)<\/eq>/gi, (_, attributes: string, source: string) => {
    return `<span class="mineru-equation"${attributes}>${renderMineruKatexHtml(source, false)}</span>`
  })
}

function createMineruArtifactMarkdown(block: MineruLayoutBlock, hasPdfCropper = false): string | null {
  if (block.type === 'table' && block.html) {
    const html = annotatePaperReaderTableHtmlCells(renderMineruEquations(block.html), block.id)
    return `<div class="mineru-artifact mineru-artifact-table" data-mineru-block-id="${escapeHtmlAttribute(block.id)}">\n${html}\n</div>`
  }

  if (isPaperReaderFigureBlock(block) && hasUsefulImageSize(block) && (hasPdfCropper || block.imagePath)) {
    const alt =
      block.text && block.text.length < 160 && !block.text.includes('\n')
        ? block.text
        : `Figure from page ${block.pageIndex + 1}`
    if (hasPdfCropper) {
      return `<figure class="mineru-artifact mineru-artifact-image" data-mineru-block-id="${escapeHtmlAttribute(block.id)}">\n<img src="${escapeHtmlAttribute(block.imagePath || '#pdf-figure')}" alt="${escapeHtmlAttribute(alt)}" data-mineru-block-id="${escapeHtmlAttribute(block.id)}" />\n</figure>`
    }
    if (block.imagePath) {
      return `<figure class="mineru-artifact mineru-artifact-image" data-mineru-block-id="${escapeHtmlAttribute(block.id)}">\n<img src="${escapeHtmlAttribute(block.imagePath)}" alt="${escapeHtmlAttribute(alt)}" />\n</figure>`
    }
  }

  return null
}

function enrichMarkdownWithMineruArtifacts(
  content: string,
  blocks: MineruLayoutBlock[],
  hasPdfCropper = false,
): { content: string; lineSources: number[] } {
  const artifactsByPage = new Map<number, string[]>()
  const seen = new Set<string>()

  for (const block of blocks) {
    const artifact = createMineruArtifactMarkdown(block, hasPdfCropper)
    if (!artifact) continue
    const dedupeKey = `${block.pageIndex}:${block.type}:${block.imagePath ?? block.bbox.join(',')}:${block.html ?? ''}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    if ((block.imagePath && content.includes(block.imagePath)) || (block.html && content.includes(block.html))) continue
    const pageArtifacts = artifactsByPage.get(block.pageIndex) ?? []
    pageArtifacts.push(artifact)
    artifactsByPage.set(block.pageIndex, pageArtifacts)
  }

  if (artifactsByPage.size === 0) {
    return { content, lineSources: content.split('\n').map((_, index) => index + 1) }
  }

  const injectedPages = new Set<number>()
  const injectPage = (pageIndex: number): string[] => {
    if (injectedPages.has(pageIndex)) return []
    injectedPages.add(pageIndex)
    const artifacts = artifactsByPage.get(pageIndex)
    return artifacts?.length ? ['', ...artifacts, ''] : []
  }

  const lines = content.split('\n')
  const output: string[] = []
  const lineSources: number[] = []
  const append = (values: readonly string[], sourceLine: number) => {
    for (const value of values) {
      for (const part of value.split('\n')) {
        output.push(part)
        lineSources.push(sourceLine)
      }
    }
  }
  let hasPageMarkers = false
  append(injectPage(0), 0)

  lines.forEach((line, index) => {
    const sourceLine = index + 1
    append([line], sourceLine)
    const marker = line.match(/<!--\s*page\s+(\d+)\s*-->/i)
    if (!marker) return
    const pageNumber = Number(marker[1])
    if (!Number.isFinite(pageNumber) || pageNumber < 1) return
    hasPageMarkers = true
    append(injectPage(pageNumber - 1), 0)
  })

  if (!hasPageMarkers) {
    for (const pageIndex of [...artifactsByPage.keys()].sort((a, b) => a - b)) {
      append(injectPage(pageIndex), 0)
    }
  }

  return { content: output.join('\n'), lineSources }
}

function MarkdownTable({ className, node, ...props }: MarkdownTableProps): JSX.Element {
  void node
  const { t } = useTranslation()
  const { lang: interfaceTag } = useInterfaceLanguage()
  const tableScrollRef = useRef<HTMLDivElement>(null)
  const stickyScrollRef = useRef<HTMLDivElement>(null)
  const stickySpacerRef = useRef<HTMLDivElement>(null)
  const isSyncingRef = useRef(false)

  const syncScrollbar = useCallback(() => {
    const tableScroll = tableScrollRef.current
    const stickyScroll = stickyScrollRef.current
    const stickySpacer = stickySpacerRef.current
    if (!tableScroll || !stickyScroll || !stickySpacer) return

    stickySpacer.style.width = `${tableScroll.scrollWidth}px`
    const overflow = tableScroll.scrollWidth > tableScroll.clientWidth + 1
    stickyScroll.hidden = !overflow
    stickyScroll.scrollLeft = tableScroll.scrollLeft
    // The region's name is interface text; the table inside it keeps the language of the content around.
    const table = tableScroll.querySelector('table')
    const contentTag = tableScroll.parentElement?.closest('[lang]')?.getAttribute('lang') ?? undefined
    setRuntimeLanguage(tableScroll, overflow ? interfaceTag : undefined)
    if (table && acceptsRuntimeLanguage(table)) setRuntimeLanguage(table, overflow ? contentTag : undefined)
    if (overflow) {
      tableScroll.tabIndex = 0
      tableScroll.setAttribute('role', 'region')
      tableScroll.setAttribute('aria-label', t('Scrollable table'))
    } else {
      tableScroll.removeAttribute('tabindex')
      tableScroll.removeAttribute('role')
      tableScroll.removeAttribute('aria-label')
    }
  }, [t, interfaceTag])

  useEffect(() => {
    syncScrollbar()

    const tableScroll = tableScrollRef.current
    const table = tableScroll?.querySelector('table')
    if (!tableScroll) return

    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncScrollbar)
    resizeObserver?.observe(tableScroll)
    if (table) resizeObserver?.observe(table)

    window.addEventListener('resize', syncScrollbar)
    return () => {
      resizeObserver?.disconnect()
      window.removeEventListener('resize', syncScrollbar)
    }
  }, [props.children, syncScrollbar])

  const handleTableScroll = useCallback(() => {
    if (isSyncingRef.current) return
    const tableScroll = tableScrollRef.current
    const stickyScroll = stickyScrollRef.current
    if (!tableScroll || !stickyScroll) return

    isSyncingRef.current = true
    stickyScroll.scrollLeft = tableScroll.scrollLeft
    isSyncingRef.current = false
  }, [])

  const handleStickyScroll = useCallback(() => {
    if (isSyncingRef.current) return
    const tableScroll = tableScrollRef.current
    const stickyScroll = stickyScrollRef.current
    if (!tableScroll || !stickyScroll) return

    isSyncingRef.current = true
    tableScroll.scrollLeft = stickyScroll.scrollLeft
    isSyncingRef.current = false
  }, [])

  return (
    <div className="mineru-table-scroll-frame my-5 rounded-md border border-gray-200 dark:border-gray-700">
      <div ref={tableScrollRef} className="mineru-table-scroll-main overflow-x-auto" onScroll={handleTableScroll}>
        <table {...props} className={`min-w-full border-collapse text-sm ${className ?? ''}`} />
      </div>
      <div
        ref={stickyScrollRef}
        className="mineru-table-scrollbar"
        aria-hidden="true"
        tabIndex={-1}
        onScroll={handleStickyScroll}
      >
        <div ref={stickySpacerRef} className="mineru-table-scrollbar-spacer" />
      </div>
    </div>
  )
}

/**
 * Custom component definitions for ReactMarkdown.
 * Defined outside component to avoid recreating on each render.
 */
interface MarkdownCitationPillProps {
  hash: string
  page: string | number
  label?: string
  basePath: string
  pdfEntries?: CitationPdfEntry[]
  children?: ReactNode
  renderCitationPreview?: (hash: string, page: number) => ReactNode
}

function MarkdownCitationPill({
  hash,
  page,
  label,
  basePath,
  pdfEntries,
  children,
  renderCitationPreview,
}: MarkdownCitationPillProps) {
  const [showPreview, setShowPreview] = useState(false)
  const [previewPosition, setPreviewPosition] = useState({ x: 0, y: 0 })
  const [cursorPoint, setCursorPoint] = useState<{ x: number; y: number } | null>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const hideTimeoutRef = useRef<ReturnType<typeof setTimeout>>()
  const interfaceLanguage = useInterfaceLanguage()

  const previewPage = resolveCitationPreviewPage(hash, Number(page), pdfEntries || [])
  const pageStr = String(previewPage).padStart(3, '0')
  const previewSrc = `${basePath}slides_img/page_${pageStr}.png`
  const displayLabel = label || (typeof children === 'string' && children.trim().length > 0 ? children : `p.${page}`)

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()
      window.dispatchEvent(
        new CustomEvent('citation-jump', {
          detail: { hash, page: Number(page) },
        }),
      )
    },
    [hash, page],
  )

  const updatePreviewPosition = useCallback((x: number, y: number) => {
    const nextCursor = { x, y }
    setCursorPoint(nextCursor)
    setPreviewPosition(
      computeCitationPreviewPosition(
        nextCursor,
        { width: 280, height: 220 },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    )
  }, [])

  const handleMouseEnter = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (hideTimeoutRef.current) {
        clearTimeout(hideTimeoutRef.current)
      }
      updatePreviewPosition(e.clientX, e.clientY)
      setShowPreview(true)
    },
    [updatePreviewPosition],
  )

  const handleMouseMove = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      updatePreviewPosition(e.clientX, e.clientY)
    },
    [updatePreviewPosition],
  )

  const handleMouseLeave = useCallback(() => {
    hideTimeoutRef.current = setTimeout(() => {
      setShowPreview(false)
    }, 200)
  }, [])

  useEffect(() => {
    return () => {
      if (hideTimeoutRef.current) {
        clearTimeout(hideTimeoutRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (!showPreview || !cursorPoint || !previewRef.current) return
    const rect = previewRef.current.getBoundingClientRect()
    setPreviewPosition(
      computeCitationPreviewPosition(
        cursorPoint,
        { width: rect.width, height: rect.height },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    )
  }, [showPreview, cursorPoint])

  useEffect(() => {
    if (!showPreview || !cursorPoint) return
    const handleResize = () => {
      const rect = previewRef.current?.getBoundingClientRect()
      setPreviewPosition(
        computeCitationPreviewPosition(
          cursorPoint,
          { width: rect?.width ?? 280, height: rect?.height ?? 220 },
          { width: window.innerWidth, height: window.innerHeight },
        ),
      )
    }

    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [showPreview, cursorPoint])

  const preview = showPreview && (basePath || renderCitationPreview) && (
    <div
      ref={previewRef}
      className="citation-preview"
      style={{
        top: `${previewPosition.y}px`,
        left: `${previewPosition.x}px`,
      }}
      onMouseEnter={() => {
        if (hideTimeoutRef.current) {
          clearTimeout(hideTimeoutRef.current)
        }
      }}
      onMouseLeave={handleMouseLeave}
    >
      {renderCitationPreview ? (
        renderCitationPreview(hash, Number(page))
      ) : (
        <AuthImage
          // A node per source: `onError` hides the failed image itself.
          key={previewSrc}
          src={previewSrc}
          alt={`Slide ${previewPage}`}
          className="citation-preview-image"
          onError={(e) => {
            ;(e.target as HTMLElement).style.display = 'none'
          }}
        />
      )}
      <div className="citation-preview-label">{displayLabel}</div>
    </div>
  )

  return (
    <>
      <Tooltip hint={`Jump to page ${page}`}>
        <button
          {...interfaceLanguage}
          type="button"
          className="citation-pill align-baseline"
          data-citation-hash={hash}
          data-citation-page={page}
          data-citation-label={displayLabel}
          onClick={handleClick}
          onMouseEnter={handleMouseEnter}
          onMouseMove={handleMouseMove}
          onMouseLeave={handleMouseLeave}
        >
          {displayLabel}
        </button>
      </Tooltip>
      {preview && typeof document !== 'undefined' && createPortal(preview, document.body)}
    </>
  )
}

/**
 * Custom component definitions for ReactMarkdown.
 * Defined outside component to avoid recreating on each render.
 */
type HastLike = {
  type?: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastLike[]
}

function hastText(node: HastLike): string {
  if (node.type === 'text') return node.value ?? ''
  return (node.children ?? []).map(hastText).join('')
}

/** Source text of a `<pre><code class="language-mermaid">` hast node, or null for other blocks. */
function getMermaidSource(node: HastLike | undefined): string | null {
  const code = node?.children?.find((child) => child.type === 'element' && child.tagName === 'code')
  const className = code?.properties?.className
  const classes = Array.isArray(className)
    ? className.map(String)
    : typeof className === 'string'
      ? className.split(/\s+/)
      : []
  if (
    !code ||
    !classes.some((name) => name.startsWith('language-') && isMermaidLanguage(name.slice('language-'.length)))
  ) {
    return null
  }
  return hastText(code).replace(/\n$/, '')
}

function isNestedList(child: ReactNode): boolean {
  if (!isValidElement<ExtraProps>(child)) return false
  const tag = child.props.node?.tagName
  return tag === 'ul' || tag === 'ol'
}

function createListComponent(Tag: 'ul' | 'ol', className: string, matcher: MineruMatcher) {
  return function MineruList({ node, children, ...props }: HTMLAttributes<HTMLElement> & ExtraProps) {
    void node
    const scoped = useContext(MineruListScopeContext) ?? matcher
    const items = Children.toArray(children).filter(isValidElement).map(reactNodeText)
    const blocks = findListMineruBlocks(items, scoped)
    if (!blocks.length) {
      return (
        <Tag {...props} className={className}>
          {children}
        </Tag>
      )
    }
    const rest = excludeMineruBlocks(scoped, blocks)
    if (blocks.length === 1 && !items.some((item) => findMatchingMineruBlock(item, rest))) {
      return (
        <Tag {...props} {...mineruBlockProps(blocks[0].id, className)}>
          <MineruListScopeContext.Provider value={rest}>{children}</MineruListScopeContext.Provider>
        </Tag>
      )
    }
    // Several blocks share this list, so each one is held by its own run of items.
    const itemBlockIds = assignListItemBlocks(items, blocks)
    let index = 0
    return (
      <Tag {...props} className={className}>
        <MineruListScopeContext.Provider value={rest}>
          {Children.toArray(children).map((child) => {
            if (!isValidElement(child)) return child
            const at = index++
            const blockId = itemBlockIds[at]
            if (!blockId) return child
            return (
              <MineruListItemContext.Provider key={child.key} value={blockId}>
                {child}
              </MineruListItemContext.Provider>
            )
          })}
        </MineruListScopeContext.Provider>
      </Tag>
    )
  }
}

interface MarkdownImageProps {
  src: string | undefined
  sourceUrl: string
  alt: string | undefined
  className: string
  imageProps: Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'alt' | 'className' | 'loading' | 'onClick' | 'onError'>
  trigger: ImagePreviewTriggerProps
}

function MarkdownImage({ src, sourceUrl, alt, className, imageProps, trigger }: MarkdownImageProps): JSX.Element {
  const { t } = useTranslation()
  const interfaceLanguage = useInterfaceLanguage()
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
  }, [src, sourceUrl])

  if (failed || !src) {
    const props = imageProps as Record<string, unknown>
    const cropPage = Number(props['data-pdf-crop-page'])
    return (
      <span
        {...interfaceLanguage}
        role="alert"
        {...failedImageReplacementAttributes({
          src: sourceUrl || src,
          alt,
          title: imageProps.title,
          blockId: typeof props['data-mineru-block-id'] === 'string' ? props['data-mineru-block-id'] : undefined,
          cropPage: Number.isFinite(cropPage) ? cropPage : undefined,
          cropBbox: typeof props['data-pdf-crop-bbox'] === 'string' ? props['data-pdf-crop-bbox'] : undefined,
        })}
        className="my-4 block select-none rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
      >
        {t('Failed to load image')}
        {alt?.trim() && (
          <span lang={contentLanguage(alt)} className="mt-1 block text-xs opacity-80">
            {alt}
          </span>
        )}
      </span>
    )
  }

  return (
    <AuthImage
      {...imageProps}
      alt={alt}
      src={src}
      className={className}
      loading="lazy"
      {...trigger}
      onError={() => setFailed(true)}
      onAuthError={() => setFailed(true)}
    />
  )
}

function createRendererComponents(
  matcher: MineruMatcher,
  mineruBlocks: MineruLayoutBlock[],
  baseImagePath: string,
  blockNotes: Record<string, string>,
  boardBlockIds: ReadonlySet<string>,
  onOpenImagePreview: (image: ImagePreviewSource) => void,
  onBlockNoteChange: ((blockId: string, text: string) => void) | undefined,
  onUnpinBlock: ((blockId: string) => void) | undefined,
  onRawImagePreview: ((image: ImagePreviewSource) => void) | undefined,
  pdfEntries: CitationPdfEntry[] | undefined,
  pdfFigureCropper: PdfFigureCropper | null | undefined,
  mineruPageSizes: Record<number, PdfFigurePageSize> | undefined,
  resolveImageSource: ((src: string) => string | undefined) | undefined,
  renderCitationPreview: ((hash: string, page: number) => ReactNode) | undefined,
  enableVideoCitations: boolean,
  blockPerLine: boolean,
  t: (key: string, options?: Record<string, unknown>) => string,
): Components {
  const openPreview = onRawImagePreview ?? onOpenImagePreview
  const figureBlockById = new Map<string, MineruLayoutBlock>()
  const figureBlockBySrc = new Map<string, MineruLayoutBlock>()
  if (pdfFigureCropper) {
    for (const block of mineruBlocks) {
      if (!isPaperReaderFigureBlock(block)) continue
      figureBlockById.set(block.id, block)
      if (block.imagePath) {
        figureBlockBySrc.set(block.imagePath, block)
        const resolvedBlockSrc = resolveImageSrc(block.imagePath, baseImagePath)
        if (resolvedBlockSrc) {
          figureBlockBySrc.set(resolvedBlockSrc, block)
        }
      }
    }
  }

  const annotate = (blockId: string) =>
    renderMineruReaderAnnotations(blockId, blockNotes, boardBlockIds, onBlockNoteChange, onUnpinBlock)
  const sourceBlockExtras = (blockId: string | undefined) => {
    if (!blockPerLine || !blockId) return null
    return renderSourceBlockExtras(blockId, annotate(blockId))
  }
  return {
    // Custom image component with cross-origin auth support and lazy PDF cropping
    img: ({ src, alt, ...props }) => {
      const resolvedSrc = resolveImageSource ? resolveImageSource(src ?? '') : resolveImageSrc(src, baseImagePath)
      if (pdfFigureCropper) {
        const blockIdAttr = (props as Record<string, unknown>)['data-mineru-block-id']
        const matchedBlock =
          (typeof blockIdAttr === 'string' ? figureBlockById.get(blockIdAttr) : undefined) ??
          (typeof src === 'string' ? figureBlockBySrc.get(src) : undefined) ??
          (resolvedSrc ? figureBlockBySrc.get(resolvedSrc) : undefined)
        if (matchedBlock) {
          const fallbackSrc = resolvedSrc && !resolvedSrc.startsWith('#') ? resolvedSrc : undefined
          const altText = typeof alt === 'string' ? alt : undefined
          const trigger = imagePreviewTriggerProps(altText, t, (opener) => {
            const target = opener instanceof HTMLImageElement ? opener : null
            const previewSrc = target?.currentSrc || target?.src || fallbackSrc
            if (!previewSrc) return
            openPreview({
              src: previewSrc,
              alt: altText,
              blockId: matchedBlock.id,
              opener,
              sourceUrl: fallbackSrc,
            })
          })
          return (
            <PdfFigureImage
              cropper={pdfFigureCropper}
              pageIndex={matchedBlock.pageIndex}
              bbox={matchedBlock.bbox}
              pageSize={mineruPageSizes?.[matchedBlock.pageIndex]}
              blockId={matchedBlock.id}
              alt={altText}
              className="my-4 h-auto max-w-full cursor-zoom-in rounded-lg shadow-md"
              fallbackSrc={fallbackSrc}
              triggerProps={{
                role: trigger.role,
                tabIndex: trigger.tabIndex,
                'aria-haspopup': trigger['aria-haspopup'],
                'aria-label': trigger['aria-label'],
                onKeyDown: trigger.onKeyDown,
              }}
              onClick={trigger.onClick}
            />
          )
        }
      }
      const frameReference =
        videoReferenceFromFrameSrc(typeof src === 'string' ? src : resolvedSrc) ??
        videoReferenceFromFrameSrc(resolvedSrc)
      const showVideoCapsule = Boolean(frameReference) && enableVideoCitations
      const altText = typeof alt === 'string' ? alt : undefined
      const trigger = imagePreviewTriggerProps(altText, t, (opener) => {
        if (!resolvedSrc) return
        const target = opener instanceof HTMLImageElement ? opener : null
        openPreview({
          src: target?.currentSrc || target?.src || resolvedSrc,
          alt: altText,
          blockId: target?.closest<HTMLElement>('[data-mineru-block-id]')?.dataset.mineruBlockId ?? null,
          opener,
          sourceUrl: resolvedSrc,
        })
      })
      const image = (
        <MarkdownImage
          // A node per source: switching images starts with a fresh failed-image state.
          key={resolvedSrc}
          src={resolvedSrc}
          sourceUrl={resolvedSrc ?? ''}
          alt={altText}
          className={
            showVideoCapsule
              ? 'h-auto max-w-full cursor-zoom-in rounded-lg shadow-md'
              : 'my-4 h-auto max-w-full cursor-zoom-in rounded-lg shadow-md'
          }
          imageProps={props}
          trigger={trigger}
        />
      )
      if (frameReference && showVideoCapsule) {
        return (
          <span className="video-frame-figure my-4 flex flex-col items-start gap-1.5">
            {image}
            <VideoCitationPill reference={frameReference} showPreview={false} />
          </span>
        )
      }
      return image
    },
    // Custom code block styling
    pre: ({ node, ...props }) => {
      const mermaidSource = getMermaidSource(node)
      if (mermaidSource !== null) return <MermaidDiagram source={mermaidSource} className="my-4" carrySource />
      return <pre {...props} className="bg-gray-50 dark:bg-gray-800 rounded-lg p-4 overflow-x-auto my-4" />
    },
    // Custom inline code styling
    code: ({ className, children, ...props }) => {
      const isInline = !className
      if (isInline) {
        return (
          <code className="bg-gray-100 dark:bg-gray-700 px-1.5 py-0.5 rounded text-sm" {...props}>
            {children}
          </code>
        )
      }
      return (
        <code className={className} {...props}>
          {children}
        </code>
      )
    },
    // Custom table styling for better appearance
    table: MarkdownTable,
    thead: ({ ...props }) => <thead {...props} className="bg-gray-50 dark:bg-gray-800" />,
    tbody: ({ ...props }) => <tbody {...props} className="divide-y divide-gray-200 dark:divide-gray-700" />,
    tr: ({ ...props }) => <tr {...props} className="align-top" />,
    th: ({ className, ...props }) => {
      const cellId = getTableCellTranslationId(props as Record<string, unknown>)
      return (
        <th
          {...props}
          className={`border border-gray-200 px-4 py-2 text-left font-semibold dark:border-gray-700 ${className ?? ''}`}
        >
          {props.children}
          <MineruTranslation blockId={cellId} />
        </th>
      )
    },
    td: ({ className, ...props }) => {
      const cellId = getTableCellTranslationId(props as Record<string, unknown>)
      return (
        <td {...props} className={`border border-gray-200 px-4 py-2 dark:border-gray-700 ${className ?? ''}`}>
          {props.children}
          <MineruTranslation blockId={cellId} />
        </td>
      )
    },
    // Custom heading styling with IDs for TOC navigation
    h1: ({ children, ...props }) => {
      const mineruProps = mineruElementProps(
        props as Record<string, unknown>,
        children,
        'text-3xl font-bold mt-8 mb-4 text-gray-900 dark:text-gray-100 border-b pb-2',
        blockPerLine,
        matcher,
      )
      return (
        <h1
          {...props}
          id={typeof children === 'string' ? children.toLowerCase().replace(/\s+/g, '-') : undefined}
          {...mineruProps}
        >
          {children}
          {sourceBlockExtras(mineruProps['data-mineru-block-id'])}
        </h1>
      )
    },
    h2: ({ children, ...props }) => {
      const mineruProps = mineruElementProps(
        props as Record<string, unknown>,
        children,
        'text-2xl font-semibold mt-6 mb-3 text-gray-800 dark:text-gray-200',
        blockPerLine,
        matcher,
      )
      return (
        <h2
          {...props}
          id={typeof children === 'string' ? children.toLowerCase().replace(/\s+/g, '-') : undefined}
          {...mineruProps}
        >
          {children}
          {sourceBlockExtras(mineruProps['data-mineru-block-id'])}
        </h2>
      )
    },
    h3: ({ children, ...props }) => {
      const mineruProps = mineruElementProps(
        props as Record<string, unknown>,
        children,
        'text-xl font-medium mt-5 mb-2 text-gray-700 dark:text-gray-300',
        blockPerLine,
        matcher,
      )
      return (
        <h3
          {...props}
          id={typeof children === 'string' ? children.toLowerCase().replace(/\s+/g, '-') : undefined}
          {...mineruProps}
        >
          {children}
          {sourceBlockExtras(mineruProps['data-mineru-block-id'])}
        </h3>
      )
    },
    // Custom link styling
    a: ({ node: _node, onClick, ...props }) => (
      <a
        {...props}
        className="text-blue-600 dark:text-blue-400 hover:underline"
        target={props.href?.startsWith('http') ? '_blank' : undefined}
        rel={props.href?.startsWith('http') ? 'noopener noreferrer' : undefined}
        onClick={(event) => {
          onClick?.(event)
          if (event.defaultPrevented || !props.href?.startsWith('#')) return
          const root = event.currentTarget.closest('.markdown-renderer')
          if (root && scrollToHeadingAnchor(root, props.href)) event.preventDefault()
        }}
      />
    ),
    div: ({ node: _node, children, ...props }: HTMLAttributes<HTMLDivElement> & ExtraProps) => {
      const runId = blockPerLine ? (props as Record<string, unknown>)['data-mineru-block-run'] : undefined
      if (typeof runId !== 'string' || !runId) {
        return <div {...props}>{children}</div>
      }
      return (
        <div {...mineruBlockProps(runId, 'text-gray-700 dark:text-gray-300 leading-relaxed')} data-mineru-block-run="">
          {children}
          {sourceBlockExtras(runId)}
        </div>
      )
    },
    // Custom blockquote styling
    blockquote: ({ ...props }) => (
      <blockquote
        {...props}
        className="border-l-4 border-blue-500 pl-4 py-2 my-4 italic bg-blue-50 dark:bg-blue-900/20"
      />
    ),
    // The label of a Chat insert was written in the interface language of its time.
    details: ({ node, children, ...props }) => (
      <details {...props}>
        {node?.properties?.dataChatInsert === undefined
          ? children
          : Children.map(children, (child) =>
              isValidElement<{ lang?: string }>(child) && child.type === 'summary' && child.props.lang == null
                ? cloneElement(child, runtimeLanguage(contentLanguage(reactNodeText(child))))
                : child,
            )}
      </details>
    ),
    // Custom list styling
    ul: createListComponent('ul', 'list-disc list-outside my-2 pl-6 space-y-1', matcher),
    ol: createListComponent('ol', 'list-decimal list-outside my-2 pl-6 space-y-1', matcher),
    li: function MineruListItem({ node, children, ...props }) {
      const scoped = useContext(MineruListScopeContext) ?? matcher
      const held = useContext(MineruListItemContext)
      const className = 'text-gray-700 dark:text-gray-300'
      if (held) {
        return (
          <li {...props} {...mineruBlockProps(held, className)}>
            <MineruListItemContext.Provider value={null}>{children}</MineruListItemContext.Provider>
          </li>
        )
      }
      // A loose item renders its text in a `p`, which carries the block.
      if (node?.children.some((child) => child.type === 'element' && child.tagName === 'p')) {
        return (
          <li {...props} {...withMineruHover(children, className, scoped)}>
            {children}
          </li>
        )
      }
      // A tight item owns its inline text; a nested list keeps its own blocks.
      const items = Children.toArray(children)
      const nestedAt = items.findIndex(isNestedList)
      const own = nestedAt < 0 ? items : items.slice(0, nestedAt)
      const mineruProps = withMineruHover(own, className, scoped)
      return (
        <li {...props} {...mineruProps}>
          {own}
          {nestedAt < 0 ? null : items.slice(nestedAt)}
        </li>
      )
    },
    // Custom paragraph spacing
    p: function MineruParagraph({ children, ...props }) {
      const scoped = useContext(MineruListScopeContext) ?? matcher
      const mineruProps = mineruElementProps(
        props as Record<string, unknown>,
        children,
        'my-3 text-gray-700 dark:text-gray-300 leading-relaxed',
        blockPerLine,
        scoped,
      )
      return (
        <p {...props} {...mineruProps}>
          {children}
          {sourceBlockExtras(mineruProps['data-mineru-block-id'])}
        </p>
      )
    },
    // Custom span handler for citations
    span: ({ node, children, ...spanProps }: React.HTMLAttributes<HTMLSpanElement> & ExtraProps) => {
      void node
      const props = spanProps as React.HTMLAttributes<HTMLSpanElement> & Record<string, unknown>
      const dataCitation = props['data-citation'] !== undefined || props['dataCitation'] !== undefined
      const dataHash = (props['data-hash'] || props['dataHash'] || props['hash'] || '') as string
      const dataPage = (props['data-page'] ||
        props['dataPage'] ||
        props['data-citation-page'] ||
        props['page'] ||
        '') as string | number
      const dataLabel = (props['data-label'] || props['dataLabel'] || props['label'] || '') as string

      if (dataCitation) {
        return (
          <MarkdownCitationPill
            hash={dataHash}
            page={dataPage}
            label={dataLabel}
            basePath={baseImagePath}
            pdfEntries={pdfEntries}
            renderCitationPreview={renderCitationPreview}
          >
            {children}
          </MarkdownCitationPill>
        )
      }

      const dataVideoCitation =
        props['data-video-citation'] !== undefined || props['dataVideoCitation'] !== undefined
      if (dataVideoCitation) {
        const dataTime = props['data-time'] ?? props['dataTime'] ?? props['time']
        const dataVideo = props['data-video'] ?? props['dataVideo'] ?? props['video']
        const dataVideoLabel = props['data-label'] ?? props['dataLabel'] ?? props['label']
        const fallbackLabel = typeof children === 'string' ? children.trim() : ''
        const reference = videoReferenceFromCitationAttrs({
          time: dataTime === null || dataTime === undefined ? null : String(dataTime),
          video: typeof dataVideo === 'string' ? dataVideo : null,
          label: (typeof dataVideoLabel === 'string' && dataVideoLabel) || fallbackLabel || null,
        })
        if (reference) {
          return enableVideoCitations ? (
            <VideoCitationPill reference={reference} basePath={baseImagePath} />
          ) : (
            <span className="video-citation-label" data-video-time={reference.time}>
              {reference.label}
            </span>
          )
        }
      }

      return <span {...spanProps}>{children}</span>
    },
  }
}

/**
 * Lightweight error boundary that catches rehypeRaw DOM conflicts
 * (e.g. removeChild on nodes React doesn't own) and forces a clean
 * remount instead of crashing the whole page. (SKIPLEC-FRONTEND-1/2)
 */
interface BlockBoundaryProps {
  children: ReactNode
  resetKey: string
}
interface BlockBoundaryState {
  hasError: boolean
}
class BlockErrorBoundary extends Component<BlockBoundaryProps, BlockBoundaryState> {
  state: BlockBoundaryState = { hasError: false }

  static getDerivedStateFromError(): BlockBoundaryState {
    return { hasError: true }
  }

  componentDidCatch() {
    // Intentional: rehypeRaw DOM conflicts are expected during streaming.
    // Swallow the error — the block will remount cleanly on the next render.
  }

  componentDidUpdate(prevProps: BlockBoundaryProps) {
    // Content changed — clear the error so the block renders again
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false })
    }
  }

  render() {
    if (this.state.hasError) return null
    return this.props.children
  }
}

/**
 * MarkdownRenderer component for rendering Markdown content with:
 * - GitHub Flavored Markdown (tables, strikethrough, etc.)
 * - Math formulas (KaTeX) - both inline ($...$) and block ($$...$$)
 * - Syntax highlighted code blocks
 * - Image path resolution relative to baseImagePath
 * - Optional MinerU text block hover linking
 *
 * Used primarily in HtmlNotes page to render note.md files with
 * styling consistent with the existing HTML note design.
 */
function closestMineruBlock(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>('[data-mineru-block-id]') : null
}

function MarkdownRendererComponent({
  content,
  baseImagePath,
  className = '',
  lang,
  blockTranslations = NO_TEXT_RECORD,
  blockNotes = NO_TEXT_RECORD,
  boardBlockIds = NO_STRINGS,
  activeTranslationBlockIds = NO_STRINGS,
  onRetranslateBlock,
  translationFailures = NO_TEXT_RECORD,
  clickTranslateBlockIds = NO_STRINGS,
  onTranslateBlock,
  retranslateBlockLabel,
  retranslateBlockHint,
  retranslatableBlockIds,
  retranslateUnavailableHint,
  mineruBlocks = NO_BLOCKS,
  onMineruBlockHover,
  onMineruBlockClick,
  onBlockNoteChange,
  onUnpinBlock,
  pdfEntries = NO_CITATIONS,
  pdfFigureCropper = null,
  mineruPageSizes,
  resolveImageSource,
  renderCitationPreview,
  enableVideoCitations = false,
  onPreviewImage,
  chapterEnds = false,
  blockPerLine = false,
}: MarkdownRendererProps): JSX.Element {
  const { t } = useTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const translate = useCallback((key: string, options?: Record<string, unknown>) => {
    const result = tRef.current(key, options as never)
    return typeof result === 'string' ? result : key
  }, [])
  const rootRef = useRef<HTMLDivElement>(null)
  const [previewImage, setPreviewImage] = useState<ImagePreviewSource | null>(null)
  const language = useMemo(() => lang ?? contentLanguage(content), [content, lang])

  const preparedContent = useMemo(() => {
    const basePath = baseImagePath.endsWith('/') ? baseImagePath : `${baseImagePath}/`
    const rewriteImagePaths = (markdown: string) =>
      markdown.replace(/!\[([^\]]*)\]\((?!https?:\/\/|data:)([^)]+)\)/g, (_, alt, src) => {
        if (src.startsWith('http') || src.startsWith('data:')) {
          return `![${alt}](${src})`
        }
        return `![${alt}](${basePath}${src})`
      })
    if (blockPerLine) {
      const { markdown, lineRanges } = prepareMineruSourceBlocks(content, mineruBlocks)
      return { content: rewriteImagePaths(markdown), lineRanges }
    }
    return {
      content: rewriteImagePaths(prepareMineruMathContent(content, mineruBlocks)),
      lineRanges: NO_LINE_RANGES,
    }
  }, [blockPerLine, content, baseImagePath, mineruBlocks])

  const mineruMatcher = useMemo(
    () => (blockPerLine ? EMPTY_MINERU_MATCHER : createMineruMatcher(mineruBlocks)),
    [blockPerLine, mineruBlocks],
  )
  const translationState = useMemo<MineruTranslationState>(
    () => ({
      translations: blockTranslations,
      busyIds: new Set(activeTranslationBlockIds),
      failures: translationFailures,
      clickTranslateIds: new Set(clickTranslateBlockIds),
      onTranslateBlock,
      onRetranslateBlock,
      retranslateLabel: retranslateBlockLabel ?? defaultRetranslateLabel,
      retranslateHint: retranslateBlockHint,
      retranslatableIds: retranslatableBlockIds ? new Set(retranslatableBlockIds) : null,
      retranslateUnavailableHint,
    }),
    [
      activeTranslationBlockIds,
      blockTranslations,
      clickTranslateBlockIds,
      onRetranslateBlock,
      onTranslateBlock,
      retranslateBlockHint,
      retranslateBlockLabel,
      retranslatableBlockIds,
      retranslateUnavailableHint,
      translationFailures,
    ],
  )
  const boardBlockIdSet = useMemo(() => new Set(boardBlockIds), [boardBlockIds])
  const hasPdfCropper = Boolean(pdfFigureCropper)
  const enrichedContent = useMemo(
    () => enrichMarkdownWithMineruArtifacts(preparedContent.content, mineruBlocks, hasPdfCropper),
    [hasPdfCropper, mineruBlocks, preparedContent.content],
  )
  const renderedContent = enrichedContent.content
  const sourceLineRanges = useMemo(
    () =>
      blockPerLine
        ? shiftMineruSourceLineRanges(preparedContent.lineRanges, enrichedContent.lineSources)
        : NO_LINE_RANGES,
    [blockPerLine, enrichedContent.lineSources, preparedContent.lineRanges],
  )

  const components = useMemo(
    () =>
      createRendererComponents(
        mineruMatcher,
        mineruBlocks,
        baseImagePath,
        blockNotes,
        boardBlockIdSet,
        setPreviewImage,
        onBlockNoteChange,
        onUnpinBlock,
        onPreviewImage,
        pdfEntries,
        pdfFigureCropper,
        mineruPageSizes,
        resolveImageSource,
        renderCitationPreview,
        enableVideoCitations,
        blockPerLine,
        translate,
      ),
    [
      baseImagePath,
      blockNotes,
      boardBlockIdSet,
      blockPerLine,
      mineruBlocks,
      mineruMatcher,
      mineruPageSizes,
      onBlockNoteChange,
      onUnpinBlock,
      onPreviewImage,
      pdfEntries,
      pdfFigureCropper,
      resolveImageSource,
      enableVideoCitations,
      renderCitationPreview,
      translate,
    ],
  )

  const rehypePlugins = useMemo<RehypePlugins>(() => {
    const plugins: RehypePlugins = []
    // Source line ranges point at root children only before raw HTML is parsed.
    if (blockPerLine) {
      plugins.push(rehypeMineruLiteralTags, [rehypeMineruSourceBlocks, sourceLineRanges])
    }
    plugins.push(
      rehypeRaw,
      [rehypeSanitize, rawHtmlSanitizeSchema],
      [rehypeBlockLanguages, language],
      rehypeKatex,
      rehypeHighlight,
    )
    if (chapterEnds) plugins.push(rehypeChapterEnds)
    return plugins
  }, [language, chapterEnds, blockPerLine, sourceLineRanges])

  // Parsed once per content: translation progress re-renders only the context consumers.
  const markdownTree = useMemo(
    () => (
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={rehypePlugins}
        components={components}
        urlTransform={markdownUrlTransform}
      >
        {renderedContent}
      </ReactMarkdown>
    ),
    [components, renderedContent, rehypePlugins],
  )

  useEffect(() => {
    const root = rootRef.current
    if (!root) return

    const handleHover = (event: Event) => {
      const blockId = (event as CustomEvent<MineruBlockEventDetail>).detail?.blockId ?? null
      syncMineruBlockClass(root, MINERU_BLOCK_HOVER_CLASS, blockId)
    }
    const handleSelect = (event: Event) => {
      const blockId = (event as CustomEvent<MineruBlockEventDetail>).detail?.blockId ?? null
      syncMineruBlockClass(root, MINERU_BLOCK_SELECTED_CLASS, blockId)
      flashMineruBlockClick(root, blockId)
      requestAnimationFrame(() => flashMineruBlockClick(root, blockId))
    }

    syncMineruBlockClass(root, MINERU_BLOCK_SELECTED_CLASS, getCurrentMineruBlockSelection())
    window.addEventListener(MINERU_BLOCK_HOVER_EVENT, handleHover)
    window.addEventListener(MINERU_BLOCK_SELECT_EVENT, handleSelect)
    return () => {
      window.removeEventListener(MINERU_BLOCK_HOVER_EVENT, handleHover)
      window.removeEventListener(MINERU_BLOCK_SELECT_EVENT, handleSelect)
    }
  }, [renderedContent])

  const handleMouseOver = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      const target = closestMineruBlock(event.target)
      if (!target) return
      onMineruBlockHover?.(target.dataset.mineruBlockId ?? null, 'note')
    },
    [onMineruBlockHover],
  )

  const handleMouseOut = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      const target = closestMineruBlock(event.target)
      if (!target) return
      const nextTarget = event.relatedTarget
      if (nextTarget instanceof Node && target.contains(nextTarget)) return
      onMineruBlockHover?.(null, 'note')
    },
    [onMineruBlockHover],
  )

  const handleClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      const target = closestMineruBlock(event.target)
      const blockId = target?.dataset.mineruBlockId
      if (!blockId) return
      onMineruBlockClick?.(blockId, 'note')
    },
    [onMineruBlockClick],
  )

  return (
    <div
      role="presentation"
      ref={rootRef}
      lang={language}
      className={`markdown-renderer prose prose-slate max-w-none dark:prose-invert ${className}`}
      onMouseOver={handleMouseOver}
      onMouseOut={handleMouseOut}
      onClick={handleClick}
    >
      <BlockErrorBoundary resetKey={renderedContent}>
        <MineruTranslationContext.Provider value={translationState}>{markdownTree}</MineruTranslationContext.Provider>
      </BlockErrorBoundary>
      {!onPreviewImage && (
        <ImagePreviewDialog
          image={previewImage}
          onClose={() => setPreviewImage(null)}
          resolveOpener={(image) => findPreviewImageInRoot(rootRef.current, image)}
        />
      )}
    </div>
  )
}

export const MarkdownRenderer = memo(MarkdownRendererComponent)

export default MarkdownRenderer
