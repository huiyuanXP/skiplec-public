import { Node, InputRule } from '@tiptap/core'
import { NodeViewWrapper, NodeViewProps, ReactNodeViewRenderer } from '@tiptap/react'
import { useState, useRef, useCallback, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { AuthImage } from '../../AuthImage'
import { Tooltip } from '@/components/ui/Tooltip'
import { useInterfaceLanguage } from '@/lib/interfaceLanguage'
import { computeCitationPreviewPosition } from './citationPreviewPosition'

export interface CitationPdfEntry {
  hash: string
  pages: number
  originalName?: string
  hashName?: string
  aliases?: string[]
}

export function resolveCitationPdfEntry<T extends { hash: string; aliases?: string[] }>(
  hash: string,
  pdfEntries: T[],
): T | undefined {
  if (!hash) return undefined
  const wanted = hash.toLowerCase()
  return pdfEntries.find(
    (entry) => entry.hash.toLowerCase() === wanted || entry.aliases?.some((alias) => alias.toLowerCase() === wanted),
  )
}

export function resolveCitationPreviewPage(
  hash: string,
  page: number,
  pdfEntries: CitationPdfEntry[],
): number {
  const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1
  if (!hash || pdfEntries.length === 0) return safePage

  const target = resolveCitationPdfEntry(hash, pdfEntries)
  if (!target) return safePage
  let offset = 0
  for (const entry of pdfEntries) {
    const safeEntryPages = Number.isFinite(entry.pages) && entry.pages > 0 ? Math.floor(entry.pages) : 0
    if (entry === target) {
      return offset + safePage
    }
    offset += safeEntryPages
  }
  return safePage
}

/**
 * CitationView - React node view rendering a clickable citation pill.
 *
 * Displays as an inline [p.N] chip. On hover, shows a floating preview
 * of the referenced slide image. On click, dispatches a CustomEvent
 * to trigger PDF drawer navigation.
 */
function CitationView({ node, extension }: NodeViewProps) {
  const { hash, page, label } = node.attrs
  const interfaceLanguage = useInterfaceLanguage()
  const [showPreview, setShowPreview] = useState(false)
  const [previewPosition, setPreviewPosition] = useState({ x: 0, y: 0 })
  const [cursorPoint, setCursorPoint] = useState<{ x: number; y: number } | null>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const hideTimeoutRef = useRef<ReturnType<typeof setTimeout>>()

  const basePath = extension.options.basePath || ''
  const pdfEntries = extension.options.pdfEntries || []
  const previewPage = resolveCitationPreviewPage(hash, Number(page), pdfEntries)
  const pageStr = String(previewPage).padStart(3, '0')
  const previewSrc = `${basePath}slides_img/page_${pageStr}.png`
  const displayLabel = label || `p.${page}`

  const handleClick = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent('citation-jump', {
        detail: { hash, page: Number(page) },
      }),
    )
  }, [hash, page])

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

  // Refine to exact measured box size so the preview never clips off-screen.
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

  const preview = showPreview && basePath && (
    <div
      ref={previewRef}
      className="citation-preview"
      style={{ left: `${previewPosition.x}px`, top: `${previewPosition.y}px` }}
      onMouseEnter={handleMouseEnter}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
    >
      <AuthImage
        src={previewSrc}
        alt={`Slide page ${page}`}
        className="citation-preview-image"
        onError={() => setShowPreview(false)}
      />
      <div className="citation-preview-label">Page {page}</div>
    </div>
  )

  return (
    <NodeViewWrapper as="span" className="citation-node-wrapper">
      <Tooltip hint={`Jump to page ${page}`}>
        <button
          {...interfaceLanguage}
          type="button"
          onClick={handleClick}
          onMouseEnter={handleMouseEnter}
          onMouseMove={handleMouseMove}
          onMouseLeave={handleMouseLeave}
          className="citation-pill"
          data-citation-page={page}
          data-citation-hash={hash}
          data-citation-label={displayLabel}
          contentEditable={false}
        >
          {displayLabel}
        </button>
      </Tooltip>

      {preview && (typeof document !== 'undefined' ? createPortal(preview, document.body) : preview)}
    </NodeViewWrapper>
  )
}

export interface CitationNodeOptions {
  /** Base path for loading slide images (e.g., /api/html_notes/task/{id}/file/) */
  basePath: string
  /** Ordered PDF entries for resolving hash+local page -> global slide image page */
  pdfEntries: CitationPdfEntry[]
}

/**
 * CitationNode - Tiptap inline atom node for PDF page references.
 *
 * Parses <span data-citation> elements generated by the backend
 * convert_image_references() function. Renders as clickable pills
 * with hover preview and click-to-navigate behavior.
 */
export const CitationNode = Node.create<CitationNodeOptions>({
  name: 'citation',
  group: 'inline',
  inline: true,
  atom: true,

  addOptions() {
    return {
      basePath: '',
      pdfEntries: [],
    }
  },

  addAttributes() {
    return {
      hash: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-hash') || '',
      },
      page: {
        default: 1,
        parseHTML: (el) => parseInt(el.getAttribute('data-page') || '1', 10),
      },
      label: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-label') || '',
      },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'span[data-citation]',
      },
    ]
  },

  renderHTML({ node }) {
    return [
      'span',
      {
        'data-citation': '',
        'data-hash': node.attrs.hash,
        'data-page': node.attrs.page,
        'data-label': node.attrs.label,
      },
    ]
  },

  addNodeView() {
    return ReactNodeViewRenderer(CitationView)
  },

  addInputRules() {
    return [
      new InputRule({
        find: /\[ref:([a-f0-9]+):(\d+)\]$/,
        handler: ({ state, range, match }) => {
          const hashId = match[1]
          const pageNum = parseInt(match[2], 10)
          const { tr } = state
          tr.replaceWith(
            range.from,
            range.to,
            this.type.create({
              hash: hashId,
              page: pageNum,
              label: `p.${pageNum}`,
            }),
          )
        },
      }),
    ]
  },
})
