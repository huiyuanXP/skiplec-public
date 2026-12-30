import DOMPurify from 'dompurify'

type MermaidApi = (typeof import('mermaid'))['default']

let mermaidLoader: Promise<MermaidApi> | null = null
let renderQueue: Promise<unknown> = Promise.resolve()
let renderCounter = 0

function loadMermaid(): Promise<MermaidApi> {
  mermaidLoader ??= import('mermaid').then((module) => module.default)
  return mermaidLoader
}

export function isMermaidLanguage(language: unknown): boolean {
  return typeof language === 'string' && language.trim().toLowerCase() === 'mermaid'
}

/**
 * Render Mermaid source to sanitized SVG markup.
 *
 * Mermaid loads on first use, runs with `securityLevel: 'strict'`, and renders
 * one diagram at a time because `initialize` sets global theme state. The SVG
 * passes through DOMPurify before callers insert it into the page.
 */
export function renderMermaidSvg(source: string, dark: boolean): Promise<string> {
  const task = renderQueue.then(async () => {
    const mermaid = await loadMermaid()
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      // Failed renders throw and clean up their temporary element instead of leaving an error SVG in <body>.
      suppressErrorRendering: true,
      theme: dark ? 'dark' : 'neutral',
      fontFamily: 'inherit',
    })
    await mermaid.parse(source)
    renderCounter += 1
    const { svg } = await mermaid.render(`skiplec-mermaid-${renderCounter}`, source)
    // Flowchart labels are HTML inside <foreignObject>; keep it as an HTML integration point.
    return DOMPurify.sanitize(svg, {
      USE_PROFILES: { svg: true, svgFilters: true, html: true },
      ADD_TAGS: ['foreignObject'],
      HTML_INTEGRATION_POINTS: { foreignobject: true },
    })
  })
  renderQueue = task.catch(() => undefined)
  return task
}
