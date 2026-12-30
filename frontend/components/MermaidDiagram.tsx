import { memo, useEffect, useState } from 'react'
import { renderMermaidSvg } from '@/lib/mermaid'

const RENDER_DEBOUNCE_MS = 200

function readDocumentDarkMode(): boolean {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
}

function useDocumentDarkMode(): boolean {
  const [dark, setDark] = useState(readDocumentDarkMode)
  useEffect(() => {
    const root = document.documentElement
    const observer = new MutationObserver(() => setDark(root.classList.contains('dark')))
    observer.observe(root, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])
  return dark
}

type DiagramState = { status: 'loading' } | { status: 'ready'; svg: string } | { status: 'error' }

interface MermaidDiagramProps {
  source: string
  className?: string
  /** Carry the source on the drawn element, so a copied selection of the reading view keeps the diagram. */
  carrySource?: boolean
}

/**
 * Renders Mermaid source as an inline SVG diagram that follows the app theme.
 * Source that Mermaid cannot parse (including partially streamed code) shows
 * as a plain code block.
 */
function MermaidDiagramComponent({ source, className = '', carrySource = false }: MermaidDiagramProps) {
  const carriedSource = carrySource ? source : undefined
  const dark = useDocumentDarkMode()
  const [state, setState] = useState<DiagramState>({ status: 'loading' })

  useEffect(() => {
    let cancelled = false
    const timer = setTimeout(() => {
      renderMermaidSvg(source, dark).then(
        (svg) => {
          if (!cancelled) setState({ status: 'ready', svg })
        },
        () => {
          if (!cancelled) setState({ status: 'error' })
        },
      )
    }, RENDER_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [source, dark])

  if (state.status === 'error') {
    return (
      <pre className={`mermaid-diagram-fallback ${className}`} data-mermaid-state="error">
        <code className="language-mermaid">{source}</code>
      </pre>
    )
  }

  if (state.status === 'loading') {
    return (
      <div
        className={`mermaid-diagram mermaid-diagram--loading ${className}`}
        data-mermaid-state="loading"
        data-mermaid-source={carriedSource}
      />
    )
  }

  return (
    <div
      className={`mermaid-diagram ${className}`}
      data-mermaid-state="ready"
      data-mermaid-source={carriedSource}
      role="img"
      aria-label="Mermaid diagram"
      dangerouslySetInnerHTML={{ __html: state.svg }}
    />
  )
}

export const MermaidDiagram = memo(MermaidDiagramComponent)
