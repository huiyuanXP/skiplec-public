export interface DiagramTopic {
  term: string
  hint: string
  label?: SVGTextElement
}

function namedTopic(text: string, currentTerm?: string) {
  if (currentTerm && text === currentTerm) return { term: text, hint: '' }
  const [term, hint = ''] = text.split(/：|:\s+/, 2)
  return { term: term.trim(), hint: hint.trim() }
}

/** Read only sanitized, currently visible labels. Stored drawings predate explicit lesson terms. */
export function diagramTopics(svg: SVGSVGElement, currentTerm?: string): DiagramTopic[] {
  for (const old of svg.querySelectorAll('[data-vs-topic]')) old.removeAttribute('data-vs-topic')
  const visible = Array.from(svg.querySelectorAll<SVGTextElement>('text')).filter(
    (label) => !label.closest('defs, marker, clipPath, [aria-hidden="true"], [opacity="0"], [data-say]'),
  )
  const candidates = visible.flatMap((label) => {
    for (let part: SVGElement | null = label; part; part = part.parentElement as SVGElement | null) {
      if (part.style.opacity === '0') return []
      if (part === svg) break
    }
    const text = label.textContent?.trim() ?? ''
    if (!text || text.length > 80 || !/\p{L}/u.test(text)) return []
    const topic = namedTopic(text, currentTerm)
    return topic.term ? [{ ...topic, label }] : []
  })
  const topics = new Map<string, DiagramTopic>()
  for (const candidate of candidates) {
    const { term, label } = candidate
    if (term !== currentTerm && candidates.length > 1 && term.length > 14 && /[，。！？]/.test(term)) continue
    if (!topics.get(term)?.label) topics.set(term, candidate)
    if (topics.get(term)?.label !== label) continue
    label.dataset.vsTopic = term
    // A shape and its label are one target when they form a single named group.
    const group = label.parentElement
    if (group?.localName === 'g' && group.querySelectorAll('text').length === 1) {
      group.setAttribute('data-vs-topic', term)
    } else if (
      label.previousElementSibling?.matches('rect,circle,ellipse') &&
      !label.previousElementSibling.closest('[aria-hidden="true"]')
    ) {
      label.previousElementSibling.setAttribute('data-vs-topic', term)
    }
  }
  if (currentTerm && !topics.has(currentTerm)) topics.set(currentTerm, { term: currentTerm, hint: '' })
  // In a static drawing, short glosses often follow a bold heading in the same SVG group.
  if (!currentTerm && !svg.querySelector('[data-step], [data-say]')) {
    for (const topic of topics.values()) {
      if (!topic.label || topic.hint) continue
      const lines: string[] = []
      for (
        let next = topic.label.nextElementSibling;
        next?.localName === 'text' && lines.length < 2;
        next = next.nextElementSibling
      ) {
        if (next.hasAttribute('data-vs-topic') || !visible.includes(next as SVGTextElement)) break
        const text = next.textContent?.trim()
        if (text && text.length <= 90) lines.push(text)
      }
      topic.hint = lines.join(' ')
    }
  }
  return [...topics.values()]
}

export interface TopicPin {
  left: number
  top: number
  width: number
}

const PIN_SIZE = 24
const shifts = [0, 1, -1, 2, -2, 3, -3]
const markerOffsets = shifts
  .flatMap((y) => shifts.map((x) => [x * (PIN_SIZE + 2), y * (PIN_SIZE + 2)]))
  .sort(([x, y], [a, b]) => Math.hypot(x, y) - Math.hypot(a, b))
const labelOffsets = [0, -1, 1, -2, 2, -3, 3, -4, 4].map((step) => [0, step * 5])
const SHAPES = 'rect, circle, ellipse, polyline, polygon, line, path'

interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

/** Text that stays visible once topic labels are replaced by their pins or numbered markers. */
function visibleTextBoxes(svg: SVGSVGElement, box: DOMRect): Box[] {
  return Array.from(svg.querySelectorAll<SVGTextElement>('text'))
    .filter((label) => {
      if (!(label.textContent || '').trim()) return false
      if (label.closest('defs, marker, clipPath, [aria-hidden="true"], [data-vs-topic]')) return false
      for (let node: Element | null = label; node && node !== svg; node = node.parentElement) {
        const style = (node as HTMLElement).style
        if (style?.visibility === 'hidden' || style?.opacity === '0') return false
      }
      return true
    })
    .map((label) => label.getBoundingClientRect())
    .filter((rect) => rect.width > 0 && rect.height > 0)
    .map((rect) => ({
      left: rect.left - box.left,
      top: rect.top - box.top,
      right: rect.right - box.left,
      bottom: rect.bottom - box.top,
    }))
}

function coversText(rect: Box, boxes: Box[]): boolean {
  return boxes.some(
    (text) =>
      Math.min(rect.right, text.right) - Math.max(rect.left, text.left) > 1 &&
      Math.min(rect.bottom, text.bottom) - Math.max(rect.top, text.top) > 1,
  )
}

/** A dense diagram can have an entire row reserved for the original heading.
 * Trim that blank margin only in the preview. A whiteboard keeps a fixed frame across steps. */
function topMargin(svg: SVGSVGElement, pins: (TopicPin | null)[], top: number) {
  if (svg.querySelector('[data-step],[data-say]')) return 0
  let first = Math.min(...pins.map((pin) => (pin ? pin.top - PIN_SIZE / 2 : Infinity)))
  for (const shape of svg.querySelectorAll(SHAPES)) {
    if (shape.closest('defs, marker, clipPath')) continue
    first = Math.min(first, shape.getBoundingClientRect().top - top)
  }
  return Math.max(0, first - 4)
}

/** Text at the source scale is often smaller than a fingertip in a narrow panel.
 * Re-anchor readable HTML labels on the graphic. When they collide, number them and show a key.
 */
export function positionPins(
  svg: SVGSVGElement,
  topics: DiagramTopic[],
): { named: boolean; pins: Array<TopicPin | null>; inset: number } | null {
  for (const old of svg.querySelectorAll('[data-vs-pinned]')) old.removeAttribute('data-vs-pinned')
  const box = svg.getBoundingClientRect()
  if (box.width < PIN_SIZE || box.height < PIN_SIZE || !svg.querySelector(SHAPES)) return null
  const labels = topics.map(({ label }) => label?.getBoundingClientRect())
  if (!labels.some((rect) => rect && rect.height > 0 && rect.height < 18)) return null
  const textBoxes = visibleTextBoxes(svg, box)
  function layout(named: boolean) {
    const pins: Array<TopicPin | null> = []
    for (const [index, rect] of labels.entries()) {
      if (!rect?.width) {
        pins.push(null)
        continue
      }
      const width = named
        ? Array.from(topics[index].term).reduce((w, c) => w + (c.charCodeAt(0) < 128 ? 8 : 13), 16)
        : PIN_SIZE
      const left = Math.min(box.width - width / 2, Math.max(width / 2, rect.left - box.left + rect.width / 2))
      const top = Math.min(box.height - PIN_SIZE / 2, Math.max(PIN_SIZE / 2, rect.top - box.top + rect.height / 2))
      const offsets = named ? labelOffsets : markerOffsets
      const pin = offsets
        .map(([x, y]) => ({ left: left + x, top: top + y, width }))
        .find(
          (p) =>
            p.left >= width / 2 &&
            p.left <= box.width - width / 2 &&
            p.top >= PIN_SIZE / 2 &&
            p.top <= box.height - PIN_SIZE / 2 &&
            pins.every(
              (other) =>
                !other ||
                Math.abs(other.top - p.top) >= PIN_SIZE ||
                Math.abs(other.left - p.left) >= (p.width + other.width) / 2 + 2,
            ) &&
            !coversText(
              {
                left: p.left - width / 2,
                right: p.left + width / 2,
                top: p.top - PIN_SIZE / 2,
                bottom: p.top + PIN_SIZE / 2,
              },
              textBoxes,
            ),
        )
      pins.push(pin ?? null)
    }
    return pins
  }
  const labelsAtScale = layout(true)
  const named = labelsAtScale.every(Boolean)
  const pins = named ? labelsAtScale : layout(false)
  for (const [index, pin] of pins.entries()) {
    if (pin) topics[index]?.label?.setAttribute('data-vs-pinned', '')
  }
  return pins.some(Boolean) ? { named, pins, inset: topMargin(svg, pins, box.top) } : null
}
