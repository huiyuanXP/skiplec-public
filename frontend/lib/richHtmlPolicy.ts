/**
 * The single allow-list for rich HTML shown in the app. `sanitizeRichHtml`
 * (DOMPurify, string HTML) and the MarkdownRenderer rehype-sanitize schema
 * (hast tree) are both derived from these constants, so a tag or attribute is
 * allowed in one place.
 *
 * Baseline: the standard safe HTML tags, every `data-*` attribute, `class`,
 * http(s)/mailto links, and image sources. Added on top: document tags and KaTeX MathML output.
 * Excluded: script, style, iframe, object, embed, form, and `on*` handlers.
 */

export const MATHML_TAGS = [
  'math',
  'semantics',
  'annotation',
  'mrow',
  'mi',
  'mo',
  'mn',
  'msup',
  'msub',
  'msubsup',
  'mfrac',
  'msqrt',
  'mroot',
  'mstyle',
  'mspace',
  'mtext',
  'mtable',
  'mtr',
  'mtd',
  'munderover',
  'munder',
  'mover',
  'mpadded',
  'mphantom',
  'menclose',
  'ms',
  'mglyph',
] as const

export const MATHML_ATTRIBUTES = ['encoding', 'display', 'xmlns'] as const

/** Elements removed together with their content. */
export const FORBIDDEN_CONTAINER_TAGS = ['script', 'style'] as const

/** Elements that can send data to another origin or embed another document. */
export const FORBIDDEN_TAGS = [...FORBIDDEN_CONTAINER_TAGS, 'form', 'iframe', 'object', 'embed'] as const

/** Presentation tags notes and MinerU exports use beyond the GitHub-style tag baseline. */
export const DOCUMENT_HTML_TAGS = [
  'figure',
  'figcaption',
  'caption',
  'colgroup',
  'col',
  'mark',
  'u',
  'small',
  'abbr',
  'cite',
  'time',
  'article',
  'aside',
  'header',
  'footer',
  'nav',
  'main',
] as const

/**
 * The strict SVG profile for model-drawn diagrams (Vibe Study). It is an allow-list of drawing
 * elements and presentation attributes only: no scripts, styles, links, `use`, images,
 * `foreignObject`, animation, or event handlers, and no attribute that carries a URL except
 * same-document `url(#id)` paint references. `font-family` stays out so labels take the page's fonts.
 * `sanitizeSvg` applies it.
 */
export const SVG_TAGS = [
  'svg',
  'g',
  'defs',
  'title',
  'desc',
  'marker',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
] as const

export const SVG_ATTRIBUTES = [
  'viewBox',
  'preserveAspectRatio',
  'id',
  'style',
  'd',
  'x',
  'y',
  'dx',
  'dy',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'width',
  'height',
  'points',
  'transform',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-opacity',
  'opacity',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'letter-spacing',
  'text-decoration',
  'marker-start',
  'marker-mid',
  'marker-end',
  'markerWidth',
  'markerHeight',
  'markerUnits',
  'refX',
  'refY',
  'orient',
  'clip-path',
  'clipPathUnits',
  'offset',
  'stop-color',
  'stop-opacity',
  'gradientUnits',
  'gradientTransform',
  'fx',
  'fy',
  // App-written markers: concept-map layout, step whiteboard page and narration.
  'data-layout',
  'data-step',
  'data-say',
] as const

/** Attributes whose value may be a same-document `url(#id)` reference. */
export const SVG_REFERENCE_ATTRIBUTES = [
  'fill',
  'stroke',
  'marker-start',
  'marker-mid',
  'marker-end',
  'clip-path',
] as const

/** Declarations a `style` attribute may carry; everything else is dropped. */
export const SVG_STYLE_PROPERTIES = [
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-opacity',
  'opacity',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'letter-spacing',
  'text-decoration',
  'stop-color',
  'stop-opacity',
] as const
