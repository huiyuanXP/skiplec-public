import {
  alignMapToSteps,
  BRANCH_CANVAS_WIDTH,
  decodeEntities,
  describeConceptMap,
  drawConceptMap,
  EXPLAIN_CANVAS_WIDTH,
  parseConceptMap,
  type ConceptMap,
} from './conceptMap.ts'

/**
 * The tagged reply formats Vibe Study asks the model for, and the tolerant readers for them.
 * Readers take the text received so far, so the panel can show each part as soon as it is
 * complete while the rest still streams.
 */

export type VibeExplanationMode = 'draw' | 'steps'

export interface VibeDiagram {
  title: string
  alt: string
  /** The reader runs sanitizeSvg before displaying the diagram. */
  svg: string
}

export interface VibeExplanationBody {
  mode: VibeExplanationMode
  summary: string
  diagram: VibeDiagram | null
  steps: Array<{ say: string; term?: string | null }>
  model: string
  output_truncated?: boolean
  /** The server attaches the digest of the note read at generation start. */
  note_sha256?: string
}

/** Mirrors the write-side storage limits in `backend/app/vibe_study/schemas.py`. */
const MAX_SVG_CHARS = 24_000
/** New explanations carry at most seven steps; stored explanations keep rendering up to twelve. */
export const MAX_STEPS = 7
const MAX_SUMMARY_CHARS = 2000
const MAX_ANSWER_CHARS = 20_000

const TAG_NAMES = [
  'summary',
  'diagram_title',
  'step',
  'answer',
  'diagram',
  'box',
  'arrow',
] as const
/** Attribute text that may contain `>` inside quoted values, so `term="x > 0"` stays intact. */
const TAG_ATTRIBUTES = String.raw`(?:"[^"]*"|'[^']*'|[^>"'])*`
const REPLY_TAG = new RegExp(String.raw`<\/?(?:${TAG_NAMES.join('|')})(?=[\s/>])${TAG_ATTRIBUTES}>`, 'gi')
const STEP_TAG = new RegExp(String.raw`<step\b(${TAG_ATTRIBUTES})>([\s\S]*?)<\/step>`, 'gi')
const HARMONY_TOKEN = /<\|(?:start|end|channel|message|return|call)\|>/gi
const CONSTRAIN_TOKEN = /<\|constrain\|>/gi
/** Tags around model content that may contain literal XML-like text which must stay untouched. */
const CONTENT_TAGS = new Set<string>(TAG_NAMES)

/** Some models leak their chat-template control tokens around otherwise valid tagged replies. */
export function normalizeModelText(text: string): string {
  const token = new RegExp(
    `${CONSTRAIN_TOKEN.source}|${REPLY_TAG.source}|${HARMONY_TOKEN.source}`,
    'gi',
  )
  let depth = 0
  let output = ''
  let last = 0
  for (const match of text.matchAll(token)) {
    const index = match.index ?? 0
    const raw = match[0]
    if (index > last) output += text.slice(last, index)
    last = index + raw.length
    if (raw.startsWith('<|constrain|>')) {
      const name = /^([a-z_]+)/i.exec(text.slice(last))?.[1]?.toLowerCase()
      if (depth === 0 && name && CONTENT_TAGS.has(name)) {
        output += '<'
        depth += 1
      } else {
        output += raw
      }
      continue
    }
    if (raw.startsWith('<|')) {
      if (depth === 0) continue
      output += raw
      continue
    }
    if (raw.startsWith('</')) depth = Math.max(0, depth - 1)
    else if (!raw.endsWith('/>')) depth += 1
    output += raw
  }
  return output + text.slice(last)
}
export interface ExplanationDraft {
  summary: string
  diagram: VibeDiagram | null
  diagramIssue: string | null
  steps: VibeExplanationBody['steps']
  /** A `<diagram>` has started but is not closed yet. */
  drawing: boolean
}

export interface BranchDraft {
  answer: string
  diagram: VibeDiagram | null
  diagramIssue: string | null
  drawing: boolean
}

/** The first complete `<name>…</name>`, trimmed but not entity-decoded (for Markdown fields). */
function tagText(text: string, name: string): string | null {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)
  return match ? match[1].trim() : null
}

/** A plain-text tag field: trimmed and entity-decoded. Never use for Markdown or SVG. */
function tagPlainText(text: string, name: string): string | null {
  const raw = tagText(text, name)
  return raw === null ? null : decodeEntities(raw)
}

/** Removes only this protocol's tags, including a partial tag prefix at a truncated end. */
function stripProtocolTags(text: string, truncated = false): string {
  const withoutTags = text.replace(REPLY_TAG, '')
  if (!truncated) return withoutTags
  const partial = /<\/?([a-z_]*)$/i.exec(withoutTags)
  if (!partial) return withoutTags
  const name = partial[1].toLowerCase()
  if (!name || !TAG_NAMES.some((tag) => tag.startsWith(name))) return withoutTags
  return withoutTags.slice(0, partial.index)
}

/** Untagged Markdown text with protocol tags removed; entities are left for the Markdown renderer. */
function plainText(text: string, truncated = false): string {
  return stripProtocolTags(text, truncated).trim()
}

/** Splits the first complete `<diagram>…</diagram>` out of the text so tags inside it are never read as ours. */
function splitDiagram(text: string): { source: string | null; rest: string; drawing: boolean } {
  const open = /<diagram(?=[\s>])(?:"[^"]*"|'[^']*'|[^>"'])*>/i.exec(text)
  if (!open) return { source: null, rest: text, drawing: false }
  const start = open.index
  const openEnd = start + open[0].length
  const close = /<\/diagram\s*>/i.exec(text.slice(openEnd))
  if (!close) return { source: null, rest: text.slice(0, start), drawing: true }
  const closeStart = openEnd + close.index
  const end = closeStart + close[0].length
  return {
    source: text.slice(openEnd, closeStart),
    rest: text.slice(0, start) + text.slice(end),
    drawing: false,
  }
}

function diagramFromMap(rest: string, map: ConceptMap, paged: boolean, width: number): VibeDiagram {
  return {
    title: tagPlainText(rest, 'diagram_title') ?? '',
    alt: describeConceptMap(map),
    svg: drawConceptMap(map, { paged, width }),
  }
}

function diagramOf(
  rest: string,
  source: string | null,
): { diagram: VibeDiagram | null; diagramIssue: string | null } {
  if (source === null) return { diagram: null, diagramIssue: null }
  const { map, issue } = parseConceptMap(source)
  if (!map) return { diagram: null, diagramIssue: issue }
  return { diagram: diagramFromMap(rest, map, false, BRANCH_CANVAS_WIDTH), diagramIssue: null }
}

export function parseExplanation(text: string): ExplanationDraft {
  const { source, rest, drawing } = splitDiagram(normalizeModelText(text))
  const rawSteps = [...rest.matchAll(STEP_TAG)].flatMap((match) => {
    const say = decodeEntities(match[2].trim()).slice(0, 600)
    const attribute = /\bterm\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(match[1])
    const term = decodeEntities((attribute?.[1] ?? attribute?.[2] ?? '').trim()).slice(0, 80)
    return say ? [{ say, term: term || undefined }] : []
  })
  let terms = rawSteps.map((step) => step.term)
  let diagram: VibeDiagram | null = null
  let diagramIssue: string | null = null
  if (source !== null) {
    const { map, issue } = parseConceptMap(source)
    if (!map) {
      diagramIssue = issue
    } else {
      const aligned = alignMapToSteps(map, terms)
      terms = aligned.terms
      diagram = diagramFromMap(rest, aligned.map, true, EXPLAIN_CANVAS_WIDTH)
    }
  }
  const steps = rawSteps.map((step, index) => {
    const term = (terms[index] ?? '').slice(0, 80)
    return { say: step.say, ...(term && { term }) }
  })
  return {
    summary: tagPlainText(rest, 'summary') ?? '',
    diagram,
    diagramIssue,
    steps,
    drawing,
  }
}

export function parseBranch(text: string, options: { truncated?: boolean } = {}): BranchDraft {
  const { source, rest, drawing } = splitDiagram(normalizeModelText(text))
  const tagged = tagText(rest, 'answer')
  // A reply without tags is still an answer; one with an open `<answer>` waits for its end unless truncated.
  const open = rest.indexOf('<answer>')
  const answer =
    tagged ??
    (open >= 0
      ? options.truncated
        ? plainText(rest.slice(open + '<answer>'.length), true)
        : ''
      : plainText(rest, Boolean(options.truncated)))
  return { answer, ...diagramOf(rest, source), drawing }
}

/** A diagram the server can store, or null when it is too large to keep. */
export function storableDiagram(diagram: VibeDiagram | null): VibeDiagram | null {
  if (!diagram || diagram.svg.length > MAX_SVG_CHARS) return null
  return {
    ...diagram,
    title: Array.from(diagram.title).slice(0, 200).join(''),
    alt: Array.from(diagram.alt).slice(0, 500).join(''),
  }
}

/**
 * The finished draft as a storable explanation. Two or more steps, or any finished steps in a
 * truncated reply, make a paged whiteboard whose diagram may be null; otherwise the explanation
 * is a single diagram. Null when nothing was explained.
 */
export function toExplanationBody(
  draft: ExplanationDraft,
  model: string,
  options: { truncated?: boolean } = {},
): VibeExplanationBody | null {
  const summary = draft.summary.slice(0, MAX_SUMMARY_CHARS)
  if (!summary) return null
  const truncated = Boolean(options.truncated)
  const diagram = storableDiagram(draft.diagram)
  const steps = draft.steps.slice(0, MAX_STEPS)
  if ((truncated && steps.length > 0) || steps.length >= 2) {
    return { mode: 'steps', summary, diagram, steps, model, ...(truncated ? { output_truncated: true } : {}) }
  }
  return { mode: 'draw', summary, diagram, steps: [], model, ...(truncated ? { output_truncated: true } : {}) }
}

export function clipAnswer(answer: string): string {
  return answer.slice(0, MAX_ANSWER_CHARS)
}

/** Random branch id in the form the server stores (`^[a-z0-9]{6,32}$`). */
export function newNodeId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
