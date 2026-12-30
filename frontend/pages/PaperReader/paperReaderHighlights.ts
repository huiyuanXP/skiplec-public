import { paperAnchorKey, type PaperReaderSelectionAnchor } from '../../lib/paperReaderAnchor'
import type { PaperReaderSelectionAnnotation } from '../../lib/paperReaderLensWorkspace'
import { cleanImageLoadFailures } from '../../lib/imagePreviewTrigger'
import { removeRuntimeLanguage } from '../../lib/interfaceLanguage'
import type { MineruLayoutBlock } from '../../services/api/types'
import type { PaperAnchorIndex } from './paperReaderAnchorDom'
import { enclosingPaperBlockIds, renderedBlockRange, selectedPaperBlockIds } from './paperReaderTargets'

/** The rendered paper as one operation reads it. */
export interface PaperSelectionSurface {
  root: HTMLElement
  index: PaperAnchorIndex
  blocksById: ReadonlyMap<string, MineruLayoutBlock>
}

type AnchoredAnnotation = PaperReaderSelectionAnnotation & { anchor: PaperReaderSelectionAnchor }

// Note boxes, pin badges, progress and labels are the reader's interface. Translations and note boxes are
// its additions around the paper's own text.
const NOTE_BOXES = '[data-mineru-note]'
const READER_ADDITIONS = '[data-mineru-injected]'
const TRANSIENT_NODES = '[data-mineru-transient]'

function translationsHidden(root: HTMLElement): boolean {
  return Boolean(root.closest('[data-translations="hidden"]'))
}

/** What `range` holds of the paper and its translations, with the reader's interface left out. */
function cloneContent(range: Range): DocumentFragment {
  const fragment = range.cloneContents()
  fragment.querySelectorAll(`${NOTE_BOXES}, ${TRANSIENT_NODES}`).forEach((element) => element.remove())
  return fragment
}

// Quotes carry what the reader can see, so translations stay out while hidden.
export function cloneQuotableContents(root: HTMLElement, range: Range): DocumentFragment {
  const fragment = cloneContent(range)
  if (translationsHidden(root)) {
    fragment.querySelectorAll('.immersive-translate-target-wrapper').forEach((element) => element.remove())
  }
  return fragment
}

export function getSelectionContent(wrapper: HTMLElement): { html: string; text: string } {
  cleanImageLoadFailures(wrapper)
  removeRuntimeLanguage(wrapper)
  wrapper
    .querySelectorAll('button, input, select, textarea, [contenteditable="true"]')
    .forEach((element) => element.remove())
  const html = wrapper.innerHTML
  const labelWrapper = wrapper.cloneNode(true) as HTMLElement
  labelWrapper.querySelectorAll('img').forEach((image) => {
    const label = image.getAttribute('alt')?.trim() || image.getAttribute('title')?.trim() || 'image'
    image.replaceWith(document.createTextNode(`[Image: ${label}]`))
  })
  return {
    html,
    text: (labelWrapper.textContent ?? '').replace(/\s+/g, ' ').trim(),
  }
}

function compareRangePoints(aNode: Node, aOffset: number, bNode: Node, bOffset: number): number {
  const a = document.createRange()
  const b = document.createRange()
  a.setStart(aNode, aOffset)
  a.collapse(true)
  b.setStart(bNode, bOffset)
  b.collapse(true)
  return a.compareBoundaryPoints(Range.START_TO_START, b)
}

function rangesOverlap(a: Range, b: Range): boolean {
  return (
    compareRangePoints(a.startContainer, a.startOffset, b.endContainer, b.endOffset) < 0 &&
    compareRangePoints(b.startContainer, b.startOffset, a.endContainer, a.endOffset) < 0
  )
}

/** The range `range` is saved and restored as, so that ranges of the same text compare equal. */
function anchoredRange(index: PaperAnchorIndex, range: Range): Range | null {
  const anchor = index.anchorFromRange(range)
  return anchor && index.rangeFromAnchor(anchor)
}

/** The parts of `range` outside the elements matching `selector` that hold text an anchor can point at. */
function cutElements({ root, index }: PaperSelectionSurface, range: Range, selector: string): Range[] {
  const ranges: Range[] = []
  let rest: Range | null = range.cloneRange()
  // Only a match inside the range's common ancestor, or one wrapping it, can overlap the range. A range
  // within one block therefore reads that block alone, however much of the paper is translated.
  const common = range.commonAncestorContainer
  const scope = common instanceof Element ? common : common.parentElement
  const outer = scope?.closest(selector)
  const inside = scope?.querySelectorAll(selector) ?? []
  for (const element of outer && root.contains(outer) ? [outer, ...inside] : inside) {
    if (!rest) break
    const skipped = document.createRange()
    skipped.selectNode(element)
    if (!rangesOverlap(rest, skipped)) continue
    const before = rest.cloneRange()
    const after: Range = rest.cloneRange()
    if (compareRangePoints(rest.startContainer, rest.startOffset, skipped.startContainer, skipped.startOffset) < 0) {
      before.setEnd(skipped.startContainer, skipped.startOffset)
      ranges.push(before)
    }
    if (compareRangePoints(skipped.endContainer, skipped.endOffset, rest.endContainer, rest.endOffset) < 0) {
      after.setStart(skipped.endContainer, skipped.endOffset)
      rest = after
    } else {
      rest = null
    }
  }
  if (rest) ranges.push(rest)
  return ranges.flatMap((part) => anchoredRange(index, part) ?? [])
}

/** What highlighting and erasing act on: the visible text of the paper and its translations. */
export function visibleSelectionRanges(surface: PaperSelectionSurface, range: Range): Range[] {
  return cutElements(surface, range, translationsHidden(surface.root) ? READER_ADDITIONS : NOTE_BOXES)
}

/** What a saved highlight paints. Boxes and pin badges added inside it later stay plain. */
export function paintedRanges(surface: PaperSelectionSurface, anchor: PaperReaderSelectionAnchor): Range[] {
  const range = surface.index.rangeFromAnchor(anchor)
  return range ? cutElements(surface, range, NOTE_BOXES) : []
}

/** Tells passages apart by place and text, so a lost annotation never stands for the text now at its offsets. */
function passageKey(anchor: PaperReaderSelectionAnchor): string {
  return JSON.stringify([paperAnchorKey(anchor), anchor.start.text, anchor.end.text])
}

/** The passages one whole block is saved under: with its translations, and as original text. */
function wholeBlockKeys(surface: PaperSelectionSurface, blockId: string): Set<string> {
  const range = renderedBlockRange(surface.root, blockId)
  if (!range) return new Set()
  const original = cutElements(surface, range, READER_ADDITIONS)
  return new Set(
    [range, ...(original.length === 1 ? original : [])].flatMap((form) => {
      const anchor = surface.index.anchorFromRange(form)
      return anchor ? [passageKey(anchor)] : []
    }),
  )
}

/** The record for the passage at `anchor`: an exact match first, else, for a whole block on `surface`, the
 * record saved under the other of that block's passages. */
export function findPassageIndex(
  annotations: PaperReaderSelectionAnnotation[],
  anchor: PaperReaderSelectionAnchor,
  surface?: PaperSelectionSurface,
  accept: (annotation: PaperReaderSelectionAnnotation) => boolean = () => true,
): number {
  const key = passageKey(anchor)
  const keys = annotations.map((annotation) =>
    annotation.anchor && accept(annotation) ? passageKey(annotation.anchor) : null,
  )
  const exact = keys.indexOf(key)
  const start = surface?.index.rangeFromAnchor(anchor)?.startContainer
  if (exact >= 0 || !surface || !start) return exact
  // A block that `anchor` covers whole is one of those around its start, so only their passages are built.
  const wholeBlocks = enclosingPaperBlockIds(surface.root, start)
    .map((blockId) => ({ blockId, forms: wholeBlockKeys(surface, blockId) }))
    .filter(({ forms }) => forms.has(key))
  return annotations.findIndex((annotation, position) => {
    const saved = keys[position]
    return (
      saved !== null &&
      wholeBlocks.some(({ blockId, forms }) => annotation.blockIds.includes(blockId) && forms.has(saved))
    )
  })
}

/** Whether `highlights` cover all of the selection's text; the space between two of them needs no cover. */
export function selectionIsFullyCovered(
  { index }: PaperSelectionSurface,
  selectedRange: Range,
  highlights: Range[],
): boolean {
  return highlights
    .reduce((pieces, highlight) => pieces.flatMap((piece) => subtractSelectionRange(piece, highlight)), [selectedRange])
    .every((piece) => !index.anchorFromRange(piece))
}

function subtractSelectionRange(existingRange: Range, selectedRange: Range): Range[] {
  if (!rangesOverlap(existingRange, selectedRange)) return [existingRange.cloneRange()]
  const fragments: Range[] = []
  if (
    compareRangePoints(
      existingRange.startContainer,
      existingRange.startOffset,
      selectedRange.startContainer,
      selectedRange.startOffset,
    ) < 0
  ) {
    const before = document.createRange()
    before.setStart(existingRange.startContainer, existingRange.startOffset)
    before.setEnd(selectedRange.startContainer, selectedRange.startOffset)
    if (!before.collapsed) fragments.push(before)
  }
  if (
    compareRangePoints(
      selectedRange.endContainer,
      selectedRange.endOffset,
      existingRange.endContainer,
      existingRange.endOffset,
    ) < 0
  ) {
    const after = document.createRange()
    after.setStart(selectedRange.endContainer, selectedRange.endOffset)
    after.setEnd(existingRange.endContainer, existingRange.endOffset)
    if (!after.collapsed) fragments.push(after)
  }
  return fragments
}

export function createSelectionAnnotationFromRange(
  { root, index, blocksById }: PaperSelectionSurface,
  range: Range,
  source: Pick<PaperReaderSelectionAnnotation, 'color' | 'createdAt'>,
): AnchoredAnnotation | null {
  const anchor = index.anchorFromRange(range)
  if (!anchor) return null
  const wrapper = document.createElement('div')
  // The range is already what gets highlighted, so a translation inside it stays part of the record.
  wrapper.appendChild(cloneContent(range))
  const content = getSelectionContent(wrapper)
  if (!content.text && !wrapper.querySelector('img')) return null
  return {
    id: `selection-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    anchor,
    blockIds: selectedPaperBlockIds(root, range, blocksById),
    selectedText: content.text,
    selectedHtml: content.html,
    noteText: '',
    color: source.color,
    createdAt: source.createdAt,
  }
}

/** Removes `cuts` from every colored highlight in the page; a highlight carrying a note keeps the note. */
export function cutHighlights(
  surface: PaperSelectionSurface,
  annotations: PaperReaderSelectionAnnotation[],
  cuts: Range[],
): PaperReaderSelectionAnnotation[] {
  return annotations.flatMap((annotation) => {
    const existing = annotation.color && annotation.anchor && surface.index.rangeFromAnchor(annotation.anchor)
    if (!existing || !cuts.some((cut) => rangesOverlap(existing, cut))) return [annotation]
    const remaining = cuts
      .reduce((pieces, cut) => pieces.flatMap((piece) => subtractSelectionRange(piece, cut)), [existing])
      .flatMap((piece) => cutElements(surface, piece, NOTE_BOXES))
    return [
      ...(annotation.noteText.trim() ? [{ ...annotation, color: undefined }] : []),
      ...remaining.flatMap((piece) => createSelectionAnnotationFromRange(surface, piece, annotation) ?? []),
    ]
  })
}
