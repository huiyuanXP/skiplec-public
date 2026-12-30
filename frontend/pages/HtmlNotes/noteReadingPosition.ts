import { findHeadingForAnchor, headingAnchorSlug } from '@/lib/headingAnchor'
import { queryNoteElements } from '@/lib/noteOverlay'
import { textWithoutAlerts } from '@/lib/imagePreviewTrigger'

/**
 * Where the reader is in a note. This module owns every way the position is
 * read, remembered and restored:
 * - `anchor` / `scrollTop` / `headingId`: location in the note body. The anchor names the
 *   content at the top of the viewport, so a restore lands on the same content however the
 *   layout above it (image heights) has changed; `scrollTop` is the fallback.
 * - `page` / `hash`: source PDF page last scrolled past (or shown in the PDF viewer).
 * - `time`: video moment of the last frame image scrolled past, for Chat and writeback.
 * - `videoTime`: position of the Video panel player, separate from the scrolled frame moment.
 */
export interface NoteReadingPosition {
  scrollTop?: number
  anchor?: ReadingAnchor
  headingId?: string
  page?: number
  hash?: string
  time?: number
  videoTime?: number
}

/**
 * The content block at the top of the viewport: its index among the note's structural
 * blocks (`readingBlocks`), a text/image fingerprint that confirms the block is the same
 * one, and how far the viewport top lies below the block's top edge.
 */
export interface ReadingAnchor {
  index: number
  key: string
  offset: number
}

/** The DOM a note body is read from: `scroller` owns scrollTop, `root` holds the content. */
export interface ReadingSurface {
  root: HTMLElement
  scroller: HTMLElement
  /** Target of `scroll` and user-input events (an element, or an iframe's window). */
  events: EventTarget
}

/** Position of a note body to bring back into view. */
export interface ReadingTarget {
  anchor?: ReadingAnchor
  scrollTop?: number
  headingId?: string
}

/** Ask for the body of `taskId` to return to `position` once it has rendered; each request has its own `token`. */
export interface ReadingRestoreRequest {
  taskId: string
  token: number
  position: NoteReadingPosition
  /** The URL named a PDF (or PDF page) for this note when the request was made. */
  urlPdf?: boolean
  /** The URL named a video position for this note when the request was made. */
  urlVideo?: boolean
}

const FRAME_SRC =/frames\/frame_(\d+)_(\d{2})\.jpg/
const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6'
const READING_ELEMENTS = `${HEADING_SELECTOR}, [data-citation-page], img[src*="frames/frame_"]`

function isDocumentScroller(scroller: HTMLElement): boolean {
  const doc = scroller.ownerDocument
  return scroller === doc.documentElement || scroller === doc.scrollingElement
}

export function viewportTop(scroller: HTMLElement): number {
  return isDocumentScroller(scroller) ? 0 : scroller.getBoundingClientRect().top
}

// Structural blocks only: an image's wrapper changes shape while it loads, its paragraph does not.
const BLOCK_SELECTOR = `${HEADING_SELECTOR}, p, li, pre, table, blockquote, figure, hr`
const KEY_TEXT_LENGTH = 48
const KEY_IMAGE_LENGTH = 80

function readingBlocks(root: HTMLElement): HTMLElement[] {
  return queryNoteElements(root, BLOCK_SELECTOR)
}

/** Fingerprint of a block: its leading text, else the source of the image it holds. */
function blockKey(block: HTMLElement): string {
  const text = (textWithoutAlerts(block) ?? '').replace(/\s+/g, ' ').trim()
  if (text) return text.slice(0, KEY_TEXT_LENGTH)
  const image = block.querySelector<HTMLElement>('img')
  const source = image?.getAttribute('data-auth-image-src') ?? image?.getAttribute('src') ?? ''
  return source.slice(-KEY_IMAGE_LENGTH)
}

/** Fingerprints agree unless both are known and differ (an image still loading has no source yet). */
function keysAgree(a: string, b: string): boolean {
  return !a || !b || a === b
}

/** The last block whose top edge is at or above the viewport top, found by bisection over document order. */
function readAnchor({ root, scroller }: Pick<ReadingSurface, 'root' | 'scroller'>): ReadingAnchor | undefined {
  const blocks = readingBlocks(root)
  const line = viewportTop(scroller)
  let low = 0
  let high = blocks.length - 1
  let found = -1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (blocks[middle].getBoundingClientRect().top <= line) {
      found = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  if (found < 0) return undefined
  const block = blocks[found]
  return { index: found, key: blockKey(block), offset: Math.round(line - block.getBoundingClientRect().top) }
}

/** The block an anchor names: the one at its index when the fingerprint agrees, else the nearest block with its fingerprint. */
function resolveAnchor(root: HTMLElement, anchor: ReadingAnchor): HTMLElement | null {
  const blocks = readingBlocks(root)
  const atIndex = blocks[anchor.index]
  if (atIndex && keysAgree(blockKey(atIndex), anchor.key)) return atIndex
  let nearest: HTMLElement | null = null
  let distance = Infinity
  blocks.forEach((block, index) => {
    const gap = Math.abs(index - anchor.index)
    if (gap < distance && blockKey(block) === anchor.key) {
      nearest = block
      distance = gap
    }
  })
  return nearest
}

/** Position at the upper third of the viewport: last heading, citation pill and frame image above it. */
export function readNoteReadingPosition({ root, scroller }: ReadingSurface): NoteReadingPosition {
  const readingLine = viewportTop(scroller) + scroller.clientHeight / 3
  const position: NoteReadingPosition = {
    scrollTop: Math.round(scroller.scrollTop),
    anchor: readAnchor({ root, scroller }),
  }
  let heading: HTMLElement | undefined
  for (const element of queryNoteElements(root, READING_ELEMENTS)) {
    if (element.getBoundingClientRect().top > readingLine) break
    if (element.matches(HEADING_SELECTOR)) {
      heading = element
      continue
    }
    const frame = element.getAttribute('src')?.match(FRAME_SRC)
    if (frame) {
      position.time = Number(frame[1]) * 60 + Number(frame[2])
      continue
    }
    const page = Number(element.dataset.citationPage)
    if (page >= 1) {
      position.page = page
      position.hash = element.dataset.citationHash || undefined
    }
  }
  position.headingId = (heading && headingAnchorSlug(root, heading)) || undefined
  return position
}

const POSITION_KEYS = ['scrollTop', 'anchor', 'headingId', 'page', 'hash', 'time', 'videoTime'] as const

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  const left = a as ReadingAnchor
  const right = b as ReadingAnchor
  return left.index === right.index && left.key === right.key && left.offset === right.offset
}

/**
 * Merge a new reading; returns `current` unchanged when nothing moved. Fields a
 * report leaves out keep their value; a report that carries `headingId` or `anchor`
 * (even undefined) replaces it, since "above the first heading" is a real location.
 */
export function mergeReadingPosition(current: NoteReadingPosition, next: NoteReadingPosition): NoteReadingPosition {
  const merged: NoteReadingPosition = { ...current }
  for (const key of POSITION_KEYS) {
    if (next[key] !== undefined) (merged as Record<string, unknown>)[key] = next[key]
  }
  if ('headingId' in next && next.headingId === undefined) delete merged.headingId
  if ('anchor' in next && next.anchor === undefined) delete merged.anchor
  return POSITION_KEYS.every((key) => sameValue(merged[key], current[key])) ? current : merged
}

/** The position without high-frequency fields (`scrollTop`, `anchor`, `videoTime`), which stay in refs and URL commits. */
export function coarseReadingPosition(position: NoteReadingPosition): NoteReadingPosition {
  const coarse = { ...position }
  delete coarse.scrollTop
  delete coarse.anchor
  delete coarse.videoTime
  return coarse
}

/** Report the surface's reading position once per animation frame while it scrolls. */
export function trackReadingPosition(surface: ReadingSurface, onChange: (position: NoteReadingPosition) => void): () => void {
  let frame = 0
  const report = () => {
    frame = 0
    onChange(readNoteReadingPosition(surface))
  }
  const handleScroll = () => {
    if (!frame) frame = requestAnimationFrame(report)
  }
  surface.events.addEventListener('scroll', handleScroll, { passive: true })
  return () => {
    surface.events.removeEventListener('scroll', handleScroll)
    if (frame) cancelAnimationFrame(frame)
  }
}

export type RestoreOutcome = 'held' | 'user' | 'gave-up'

const SETTLE_MS = 400
const GIVE_UP_MS = 6000
/** How long a held position keeps following layout changes (late images) when the user has not scrolled. */
const GUARD_MS = 12_000
const USER_INPUT_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const

/**
 * Bring `target` into view and keep it there while the note body is still
 * rendering (editor mount, images, late content). The target is resolved against
 * the live layout on every change: the anchor block plus its offset when the
 * target has one, else `scrollTop`, else the heading, else the top of the note.
 * A restore that is too early for the content height waits instead of landing at 0.
 *
 * `onSettled` runs once with how the first phase ended: `held` (the position
 * stayed for a moment), `user` (the user started scrolling) or `gave-up`
 * (timeout, target unreached). After `held` the restore keeps re-aiming at the
 * target when layout shifts again, until the user scrolls or `GUARD_MS` passes.
 * The returned function cancels silently.
 */
export function restoreReadingPosition(
  surface: ReadingSurface,
  target: ReadingTarget,
  onSettled: (outcome: RestoreOutcome) => void,
): () => void {
  const { root, scroller, events } = surface
  let finished = false
  let settled = false
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  const teardown: Array<() => void> = []

  const anchorTop = (anchor: ReadingAnchor): number | undefined => {
    const block = resolveAnchor(root, anchor)
    if (!block) return undefined
    return Math.round(scroller.scrollTop + block.getBoundingClientRect().top - viewportTop(scroller) + anchor.offset)
  }

  const desiredTop = (): number | undefined => {
    const fromAnchor = target.anchor && anchorTop(target.anchor)
    if (fromAnchor !== undefined) return fromAnchor
    if (target.scrollTop !== undefined) return target.scrollTop
    if (!target.headingId) return target.anchor ? undefined : 0
    const heading = findHeadingForAnchor(root, `#${target.headingId}`)
    if (!heading) return undefined
    return scroller.scrollTop + heading.getBoundingClientRect().top - viewportTop(scroller)
  }

  const cleanup = () => {
    finished = true
    clearTimeout(settleTimer)
    teardown.forEach((stop) => stop())
  }
  const settle = (outcome: RestoreOutcome) => {
    if (finished || settled) return
    settled = true
    if (outcome !== 'held') cleanup()
    onSettled(outcome)
  }

  const apply = () => {
    if (finished) return
    const top = desiredTop()
    let reached = false
    if (top !== undefined) {
      if (Math.abs(scroller.scrollTop - top) > 1) scroller.scrollTop = top
      reached = Math.abs(scroller.scrollTop - top) <= 2
    }
    if (settled) return
    clearTimeout(settleTimer)
    if (reached) settleTimer = setTimeout(() => settle('held'), SETTLE_MS)
  }

  const giveUpTimer = setTimeout(() => settle('gave-up'), GIVE_UP_MS)
  teardown.push(() => clearTimeout(giveUpTimer))
  const guardTimer = setTimeout(cleanup, GUARD_MS)
  teardown.push(() => clearTimeout(guardTimer))

  const mutations = new MutationObserver(apply)
  mutations.observe(root, { childList: true, subtree: true })
  teardown.push(() => mutations.disconnect())
  if (typeof ResizeObserver !== 'undefined') {
    const resizes = new ResizeObserver(apply)
    Array.from(root.children).forEach((child) => resizes.observe(child))
    teardown.push(() => resizes.disconnect())
  }
  // Image loads do not bubble; capture them to re-aim after layout shifts.
  root.addEventListener('load', apply, true)
  teardown.push(() => root.removeEventListener('load', apply, true))
  const takeOver = () => {
    settle('user')
    cleanup()
  }
  // Input anywhere on the page (heading rail, PDF citation, search box) can start a jump of its own.
  for (const target of new Set<EventTarget>([events, document])) {
    for (const type of USER_INPUT_EVENTS) {
      target.addEventListener(type, takeOver, { passive: true, capture: true })
      teardown.push(() => target.removeEventListener(type, takeOver, { capture: true }))
    }
  }

  apply()
  return () => {
    if (!finished) cleanup()
  }
}

// ---- Remembered positions: sessionStorage per task, history.state per entry ----

const STORAGE_PREFIX = 'skiplec:note-reading-position:'
const RELOAD_KEY = 'skiplec:note-reload-entry'
const HISTORY_KEY = 'noteReadingPosition'
const LINK_APPLIED_KEY = 'noteLinkAppliedTask'

export type HistoryUsr = Record<string, unknown>

// A tab can revisit entries written before note state moved into React Router's usr.
function historyEntry() {
  const { usr, ...entry } = window.history.state ?? {}
  const merged: HistoryUsr = usr && typeof usr === 'object' ? { ...usr } : {}
  for (const key of [HISTORY_KEY, LINK_APPLIED_KEY]) {
    if (!(key in entry)) continue
    if (!(key in merged)) merged[key] = entry[key]
    delete entry[key]
  }
  return { ...entry, usr: merged }
}

function replaceHistoryUsr(update: (usr: HistoryUsr) => HistoryUsr): void {
  const entry = historyEntry()
  window.history.replaceState({ ...entry, usr: update(entry.usr) }, '')
}

/** The router matches a path with or without a trailing slash. */
export const routePath = (pathname: string) => pathname.replace(/\/+$/, '')

// Chromium can lose history.state on reload, but the entry key survives URL replacements.
function currentEntryKey(): string | undefined {
  const { navigation } = window as Window & { navigation?: { currentEntry: NavigationHistoryEntry | null } }
  return navigation?.currentEntry?.key
}

let reloadTaskId: string | null = null

// The reload requests the note at beforeunload, but a push while it waits can change
// which entry the new document inherits at pagehide.
export function rememberEntryForReload(event: Event): void {
  if (event.type === 'beforeunload') {
    reloadTaskId = readHistoryLinkAppliedTask()
    return
  }
  const taskId = reloadTaskId
  reloadTaskId = null
  try {
    if (taskId) window.sessionStorage.setItem(RELOAD_KEY, `${taskId} ${currentEntryKey() ?? ''}`)
    else window.sessionStorage.removeItem(RELOAD_KEY)
  } catch {
    // The browser's history entry still works when sessionStorage is unavailable or full.
  }
}

export function restoreReloadedEntry(): void {
  let stored: string | null
  try {
    stored = window.sessionStorage.getItem(RELOAD_KEY)
    if (!stored) return
    window.sessionStorage.removeItem(RELOAD_KEY)
  } catch {
    return
  }
  // Without an entry key (a tab opened before keys were recorded, or no Navigation API) the note ID decides.
  const [taskId, entry] = stored.split(' ')
  const navigation = window.performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined
  if (navigation?.type !== 'reload' || readHistoryLinkAppliedTask()) return
  if (entry && entry !== currentEntryKey()) return
  if (new URLSearchParams(window.location.search).get('note') !== taskId) return

  const latest = loadReadingPosition(taskId)
  replaceHistoryUsr((usr) => {
    const marked = withHistoryLinkApplied(usr, taskId)
    return latest ? withHistoryReadingPosition(marked, taskId, latest) : marked
  })
}

/** The position fields worth remembering, including the Video panel position; scrolled frame `time` stays live. */
function rememberable(raw: unknown): NoteReadingPosition | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const position: NoteReadingPosition = {}
  if (typeof value.scrollTop === 'number' && Number.isFinite(value.scrollTop) && value.scrollTop >= 0) {
    position.scrollTop = value.scrollTop
  }
  if (typeof value.headingId === 'string' && value.headingId) position.headingId = value.headingId
  const anchor = value.anchor as Partial<ReadingAnchor> | undefined
  if (
    anchor &&
    typeof anchor === 'object' &&
    Number.isInteger(anchor.index) &&
    (anchor.index as number) >= 0 &&
    typeof anchor.key === 'string' &&
    typeof anchor.offset === 'number' &&
    Number.isFinite(anchor.offset)
  ) {
    position.anchor = { index: anchor.index as number, key: anchor.key, offset: anchor.offset }
  }
  if (typeof value.page === 'number' && Number.isInteger(value.page) && value.page >= 1) position.page = value.page
  if (typeof value.hash === 'string' && value.hash) position.hash = value.hash
  if (typeof value.videoTime === 'number' && Number.isInteger(value.videoTime) && value.videoTime >= 0) {
    position.videoTime = value.videoTime
  }
  return Object.keys(position).length > 0 ? position : null
}

export function saveReadingPosition(taskId: string, position: NoteReadingPosition): void {
  const value = rememberable(position)
  if (!value) return
  try {
    window.sessionStorage.setItem(STORAGE_PREFIX + taskId, JSON.stringify(value))
  } catch {
    // sessionStorage can be unavailable or full; the history entry still holds the position.
  }
}

export function loadReadingPosition(taskId: string): NoteReadingPosition | null {
  try {
    const stored = window.sessionStorage.getItem(STORAGE_PREFIX + taskId)
    return stored ? rememberable(JSON.parse(stored)) : null
  } catch {
    return null
  }
}

/** Copy of the current entry's React Router state (`history.state.usr`) to extend for a navigation. */
export function readHistoryState(): HistoryUsr {
  return historyEntry().usr
}

/** Router state carrying the reading position for `taskId`. */
export function withHistoryReadingPosition(
  state: HistoryUsr,
  taskId: string,
  position: NoteReadingPosition,
): HistoryUsr {
  const value = rememberable(position)
  return value ? { ...state, [HISTORY_KEY]: { taskId, ...value } } : state
}

/** Router state recording that the entry's URL link has been applied for `taskId`. */
export function withHistoryLinkApplied(state: HistoryUsr, taskId: string): HistoryUsr {
  return taskId ? { ...state, [LINK_APPLIED_KEY]: taskId } : state
}

/** Put the position into the current history entry, next to the router's own state. */
export function writeHistoryReadingPosition(taskId: string, position: NoteReadingPosition): void {
  const value = rememberable(position)
  if (!value) return
  replaceHistoryUsr((usr) => ({ ...usr, [HISTORY_KEY]: { taskId, ...value } }))
}

export function readHistoryReadingPosition(taskId: string): NoteReadingPosition | null {
  const stored = readHistoryState()[HISTORY_KEY]
  if (!stored || typeof stored !== 'object') return null
  return (stored as HistoryUsr).taskId === taskId ? rememberable(stored) : null
}

/** Record that the current history entry's URL link has been applied (or judged) for this note. */
export function writeHistoryLinkApplied(taskId: string): void {
  if (!taskId) return
  replaceHistoryUsr((usr) => ({ ...usr, [LINK_APPLIED_KEY]: taskId }))
}

/** The note whose URL link the current history entry already applied, if any. */
export function readHistoryLinkAppliedTask(): string | null {
  const value = readHistoryState()[LINK_APPLIED_KEY]
  return typeof value === 'string' && value ? value : null
}
