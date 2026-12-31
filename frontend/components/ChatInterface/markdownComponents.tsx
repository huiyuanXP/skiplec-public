import React from 'react'
import { CopyButton } from './CopyButton'
import { Tooltip } from '@/components/ui/Tooltip'
import { isTrustedImageOrigin } from '@/lib/imageOrigins'
import { useInterfaceLanguage } from '@/lib/interfaceLanguage'
import { cn } from '@/lib/utils'

export const PROSE_CLASSES =
  'prose prose-sm dark:prose-invert max-w-none prose-p:my-1 prose-headings:my-2 prose-pre:my-2 prose-ul:my-1 prose-ol:my-1'

export interface MarkdownComponentsOptions {
  onCitationJump?: (citation: { hash: string; page: number }) => void
}

/**
 * Preprocesses content to convert LaTeX delimiters:
 * - \[...\] -> $$...$$ (display math)
 * - \(...\) -> $...$ (inline math)
 * This is needed because remark-math only supports $/$$ delimiters by default.
 */
export function preprocessLatex(content: string): string {
  if (!content) return ''

  return content
    .replace(/\\\[([\s\S]*?)\\\]/g, (_match, expr: string) => `$$${expr}$$`)
    .replace(/\\\(([\s\S]*?)\\\)/g, (_match, expr: string) => `$${expr}$`)
}

function parseCitationLink(href?: string): { hash: string; page: number; label: string } | null {
  if (!href) return null

  try {
    if (!href.startsWith('#citation-jump?')) return null

    const query = href.slice('#citation-jump?'.length)
    const params = new URLSearchParams(query)
    const hash = params.get('hash') || ''
    const page = Number(params.get('page') || '')
    if (!hash || !Number.isFinite(page) || page < 1) return null

    const label = params.get('label') || `p.${Math.floor(page)}`
    return { hash, page: Math.floor(page), label }
  } catch {
    return null
  }
}

/**
 * Convert backend citation spans into synthetic markdown links so ReactMarkdown
 * can render them without enabling arbitrary raw HTML.
 */
export function transformCitationSpansToMarkdown(content: string): string {
  if (!content) return ''

  return content.replace(
    /<span\b([^>]*\bdata-citation\b[^>]*)>(.*?)<\/span>/gis,
    (match, attrChunk: string, inner: string) => {
      const attrs = Object.fromEntries(
        Array.from(attrChunk.matchAll(/data-([a-z-]+)="([^"]*)"/g), (entry) => [entry[1], entry[2]]),
      ) as Record<string, string>

      const hash = attrs.hash || ''
      const page = Number(attrs.page || '')
      if (!hash || !Number.isFinite(page) || page < 1) return inner || match

      const label = attrs.label || inner.trim() || `p.${Math.floor(page)}`
      return `[${label}](${citationHref(hash, Math.floor(page), label)})`
    },
  )
}

function citationHref(hash: string, page: number, label: string): string {
  return `#citation-jump?hash=${encodeURIComponent(hash)}&page=${page}&label=${encodeURIComponent(label)}`
}

export interface SourceMarkerRenderers {
  /** Replacement for `*slides-[{hash}_{NNN}]*`; `hash` is lowercased and `page` is at least 1. */
  slide: (hash: string, page: number) => string
  /** Replacement for `*frames-[mm:ss]*`. */
  frame: (time: string) => string
}

// A closing `*` (models sometimes italicise the marker) is dropped unless it starts the next marker or a `**` bold run.
const MARKER_CLOSER = '\\*(?!(?:slides|frames|ref)-\\[)(?=(?:\\*\\*)*(?:\\*(?:slides|frames|ref)-\\[|(?!\\*)))'
const SLIDE_MARKER = new RegExp(`\\*slides-\\[([a-fA-F0-9]{8,64})_(\\d+)\\](?:${MARKER_CLOSER})?`, 'g')
const FRAME_MARKER = new RegExp(`\\*frames-\\[(\\d{2,3}:\\d{2})\\](?:${MARKER_CLOSER})?`, 'g')

/**
 * Replace Agent source markers with `render` output: `*slides-[{hash}_{NNN}]` is a slide-page
 * marker, `*frames-[mm:ss]` a video-frame marker. Markers on page 0 are dropped.
 */
export function replaceSourceMarkers(content: string, render: SourceMarkerRenderers): string {
  if (!content) return ''
  return (
    content
      .replace(SLIDE_MARKER, (_match, hash: string, pageText: string) => {
        const page = Number(pageText)
        return page < 1 ? '' : render.slide(hash.toLowerCase(), page)
      })
      .replace(FRAME_MARKER, (_match, time: string) => render.frame(time))
  )
}

/** Convert Agent source markers into synthetic links: a page pill and a frame-time pill. */
export function transformSourceMarkersToMarkdown(content: string): string {
  return replaceSourceMarkers(content, {
    slide: (hash, page) => `[p.${page}](${citationHref(hash, page, `p.${page}`)})`,
    frame: (time) => `[${time}](#frame-jump?time=${time})`,
  })
}

function parseFrameLink(href?: string): string | null {
  const match = href?.match(/^#frame-jump\?time=(\d{2,3}:\d{2})$/)
  return match ? match[1] : null
}

/** Scroll the open note to the video frame image taken at `time` (`frames/frame_mm_ss.jpg`). */
function scrollToFrame(time: string): void {
  const fileName = `frames/frame_${time.replace(':', '_')}.jpg`
  const frame = Array.from(document.querySelectorAll<HTMLImageElement>('img')).find((image) =>
    (image.getAttribute('src') || '').includes(fileName),
  )
  frame?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

/** The plain text of a code block's children, without the trailing newline Markdown adds. */
function codeText(children: React.ReactNode): string {
  return React.Children.toArray(children).join('').replace(/\n$/, '')
}

function createMarkdownComponents(options: MarkdownComponentsOptions = {}) {
  const InsideLink = React.createContext(false)

  function MarkdownLink({ children, ...props }: React.ComponentPropsWithoutRef<'a'>) {
    return (
      <a
        {...props}
        target="_blank"
        rel="noopener noreferrer"
        className="text-foreground underline underline-offset-2 decoration-foreground/30 hover:decoration-foreground/60 [overflow-wrap:anywhere]"
      >
        <InsideLink.Provider value>{children}</InsideLink.Provider>
      </a>
    )
  }

  function MarkdownImage({ src, alt, title }: React.ComponentPropsWithoutRef<'img'>) {
    const insideLink = React.useContext(InsideLink)
    if (!src) return <>{alt}</>
    if (isTrustedImageOrigin(src)) return <img src={src} alt={alt} title={title} />
    if (insideLink) return <>{alt || src}</>
    return (
      <MarkdownLink href={src} title={title}>
        {alt || src}
      </MarkdownLink>
    )
  }

  function ReferencePill({ hint, onClick, children }: { hint: string; onClick: () => void; children: React.ReactNode }) {
    const interfaceLanguage = useInterfaceLanguage()
    return (
      <Tooltip hint={hint}>
        <button
          {...interfaceLanguage}
          type="button"
          className="citation-pill align-baseline"
          onClick={(e) => {
            e.preventDefault()
            onClick()
          }}
        >
          <InsideLink.Provider value>{children}</InsideLink.Provider>
        </button>
      </Tooltip>
    )
  }

  return {
    code({ node, className, children, ...props }: { node?: unknown; className?: string; children?: React.ReactNode }) {
      void node
      const isInline = !className
      if (isInline) {
        return (
          <code className="bg-muted px-1 py-0.5 rounded text-sm" {...props}>
            {children}
          </code>
        )
      }
      return (
        <div className="group/code relative">
          <pre className="bg-muted/50 p-3 rounded-lg overflow-x-auto">
            <code className={className} {...props}>
              {children}
            </code>
          </pre>
          <CopyButton
            text={codeText(children)}
            label="Copy code"
            className="absolute right-2 top-2 opacity-0 transition-opacity focus-visible:opacity-100 group-hover/code:opacity-100"
          />
        </div>
      )
    },
    img: MarkdownImage,
    a({ node, href, children, ...props }: { node?: unknown; href?: string; children?: React.ReactNode }) {
      void node
      const citation = parseCitationLink(href)
      if (citation) {
        return (
          <ReferencePill
            hint={`Jump to page ${citation.page}`}
            onClick={() => {
              options.onCitationJump?.({ hash: citation.hash, page: citation.page })
              window.dispatchEvent(
                new CustomEvent('citation-jump', {
                  detail: { hash: citation.hash, page: citation.page },
                }),
              )
            }}
          >
            {children || citation.label}
          </ReferencePill>
        )
      }

      const frameTime = parseFrameLink(href)
      if (frameTime) {
        return (
          <ReferencePill hint={`Video frame at ${frameTime}`} onClick={() => scrollToFrame(frameTime)}>
            {children || frameTime}
          </ReferencePill>
        )
      }

      return (
        <MarkdownLink href={href} {...props}>
          {children}
        </MarkdownLink>
      )
    },
    table({ node, children, ...props }: { node?: unknown; children?: React.ReactNode }) {
      void node
      return (
        <div className="overflow-x-auto my-2">
          <table className="min-w-full border-collapse border border-border text-sm" {...props}>
            {children}
          </table>
        </div>
      )
    },
    thead({ node, children, ...props }: { node?: unknown; children?: React.ReactNode }) {
      void node
      return (
        <thead className="bg-muted/50" {...props}>
          {children}
        </thead>
      )
    },
    tbody({ node, children, ...props }: { node?: unknown; children?: React.ReactNode }) {
      void node
      return <tbody {...props}>{children}</tbody>
    },
    tr({ node, children, ...props }: { node?: unknown; children?: React.ReactNode }) {
      void node
      return (
        <tr className="border-b border-border" {...props}>
          {children}
        </tr>
      )
    },
    th({ node, children, ...props }: { node?: unknown; children?: React.ReactNode }) {
      void node
      return (
        <th className="border border-border px-3 py-2 text-left font-semibold" {...props}>
          {children}
        </th>
      )
    },
    td({ node, children, ...props }: { node?: unknown; children?: React.ReactNode }) {
      void node
      return (
        <td className="border border-border px-3 py-2" {...props}>
          {children}
        </td>
      )
    },
    ul({
      node,
      className,
      children,
      ...props
    }: { node?: unknown; className?: string; children?: React.ReactNode }) {
      void node
      return (
        <ul className={cn('list-disc list-outside my-2 pl-6 space-y-1', className)} {...props}>
          {children}
        </ul>
      )
    },
    ol({
      node,
      className,
      children,
      ...props
    }: { node?: unknown; className?: string; children?: React.ReactNode }) {
      void node
      return (
        <ol className={cn('list-decimal list-outside my-2 pl-6 space-y-1', className)} {...props}>
          {children}
        </ol>
      )
    },
    li({
      node,
      className,
      children,
      ...props
    }: { node?: unknown; className?: string; children?: React.ReactNode }) {
      void node
      // remark-gfm marks task items; their checkbox replaces the bullet marker.
      const isTaskItem = className?.split(/\s+/).includes('task-list-item')
      return (
        <li className={cn(className, isTaskItem && 'list-none')} {...props}>
          {children}
        </li>
      )
    },
  }
}

export const markdownComponents = createMarkdownComponents()
