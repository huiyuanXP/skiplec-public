import type { MineruLayoutBlock } from '../services/api/types'
import { isHighlightColor, type HighlightColor } from './highlightColors'
import { isPaperAnchor, isPaperReaderFigureBlock, type PaperReaderSelectionAnchor } from './paperReaderAnchor'

export { isPaperReaderFigureBlock }
export type { PaperReaderSelectionAnchor }

export interface PaperReaderOutlineItem {
  id: string
  title: string
  level: 1 | 2
  pageIndex: number
}

export interface PaperReaderArtifactItem {
  id: string
  kind: 'figure' | 'table'
  title: string
  pageIndex: number
  text: string
  bbox?: [number, number, number, number]
  imagePath?: string
  html?: string
}

export interface PaperReaderBoardItem {
  id: string
  blockId: string
  kind: 'text' | 'figure' | 'table' | 'note'
  title: string
  text: string
  pageIndex: number
  createdAt: number
}

export interface PaperReaderHandoffCard {
  tags: string[]
  remarks: string
}

export interface PaperReaderSelectionAnnotation {
  id: string
  /** Null when the place in the paper is unknown; the selected text and the note stay readable. */
  anchor: PaperReaderSelectionAnchor | null
  blockIds: string[]
  selectedText: string
  selectedHtml: string
  noteText: string
  color?: HighlightColor
  createdAt: number
}

/** An annotation from an older browser copy; its anchor stays opaque until the server locates it. */
export interface PaperReaderLegacySelectionAnnotation extends Omit<PaperReaderSelectionAnnotation, 'anchor'> {
  anchor: unknown
}

/** A workspace from an older browser copy whose anchors are not in the current format yet. */
export interface PaperReaderLegacyLensWorkspace extends Omit<PaperReaderLensWorkspace, 'annotations'> {
  annotations: PaperReaderLegacySelectionAnnotation[]
}

export interface PaperReaderLensWorkspace {
  notes: Record<string, string>
  annotations: PaperReaderSelectionAnnotation[]
  board: PaperReaderBoardItem[]
  handoff: PaperReaderHandoffCard
}

export const PAPER_READER_LENS_LIMITS = {
  MAX_TEXT_CHARS: 20_000,
  MAX_HTML_CHARS: 100_000,
  MAX_ID_CHARS: 200,
  MAX_BLOCK_IDS: 200,
  MAX_NOTES: 2_000,
  MAX_ANNOTATIONS: 3_000,
  MAX_BOARD_ITEMS: 1_000,
  MAX_BOARD_TITLE_CHARS: 500,
  MAX_HANDOFF_TAGS: 12,
  MAX_HANDOFF_TAG_CHARS: 100,
  MAX_ANCHOR_TEXT_CHARS: 48,
  MAX_WORKSPACE_BYTES: 2_000_000,
} as const

export type PaperReaderLensLimitKind = 'annotation' | 'workspace'

const PAPER_READER_BOARD_KINDS = new Set<PaperReaderBoardItem['kind']>(['figure', 'table', 'note', 'text'])

function fitsCodePoints(text: string, max: number): boolean {
  if (text.length <= max) return true
  return Array.from(text).length <= max
}

function anchorPointFits(point: unknown): boolean {
  if (!point || typeof point !== 'object') return false
  const { blockId, part, offset, text } = point as {
    blockId?: unknown
    part?: unknown
    offset?: unknown
    text?: unknown
  }
  return (
    typeof blockId === 'string' &&
    blockId.length > 0 &&
    fitsCodePoints(blockId, PAPER_READER_LENS_LIMITS.MAX_ID_CHARS) &&
    (part === 'source' || part === 'translation') &&
    typeof offset === 'number' &&
    Number.isInteger(offset) &&
    offset >= 0 &&
    typeof text === 'string' &&
    fitsCodePoints(text, PAPER_READER_LENS_LIMITS.MAX_ANCHOR_TEXT_CHARS)
  )
}

/** `annotation`: the selection itself is too long. `workspace`: the text written about it is. */
export function paperReaderLensAnnotationLimitKind(
  annotation: PaperReaderSelectionAnnotation,
): PaperReaderLensLimitKind | null {
  if (!selectionFits(annotation)) return 'annotation'
  return fitsCodePoints(annotation.noteText ?? '', PAPER_READER_LENS_LIMITS.MAX_TEXT_CHARS) ? null : 'workspace'
}

function selectionFits(annotation: PaperReaderSelectionAnnotation): boolean {
  const limits = PAPER_READER_LENS_LIMITS
  if (!annotation.id || !fitsCodePoints(annotation.id, limits.MAX_ID_CHARS)) return false
  if ((annotation.blockIds ?? []).length > limits.MAX_BLOCK_IDS) return false
  if (!fitsCodePoints(annotation.selectedText ?? '', limits.MAX_TEXT_CHARS)) return false
  if (!fitsCodePoints(annotation.selectedHtml ?? '', limits.MAX_HTML_CHARS)) return false
  if (annotation.color != null && !isHighlightColor(annotation.color)) return false
  if (annotation.anchor) {
    const { start, end } = annotation.anchor
    if (!anchorPointFits(start) || !anchorPointFits(end)) return false
  }
  return true
}

function lensWorkspaceForSize(workspace: PaperReaderLensWorkspace): unknown {
  return {
    notes: workspace.notes,
    annotations: workspace.annotations.map((annotation) => ({
      id: annotation.id,
      anchor: annotation.anchor
        ? {
            start: {
              blockId: annotation.anchor.start.blockId,
              part: annotation.anchor.start.part,
              offset: annotation.anchor.start.offset,
              text: annotation.anchor.start.text,
            },
            end: {
              blockId: annotation.anchor.end.blockId,
              part: annotation.anchor.end.part,
              offset: annotation.anchor.end.offset,
              text: annotation.anchor.end.text,
            },
          }
        : null,
      blockIds: annotation.blockIds ?? [],
      selectedText: annotation.selectedText,
      selectedHtml: annotation.selectedHtml,
      noteText: annotation.noteText ?? '',
      color: annotation.color ?? null,
      createdAt: annotation.createdAt,
    })),
    board: workspace.board.map((item) => ({
      id: item.id,
      blockId: item.blockId,
      kind: item.kind,
      title: item.title,
      text: item.text ?? '',
      pageIndex: item.pageIndex,
      createdAt: item.createdAt,
    })),
    handoff: {
      tags: workspace.handoff?.tags ?? [],
      remarks: workspace.handoff?.remarks ?? '',
    },
  }
}

/** Python's json.dumps writes ", " and ": ", one byte more per separator than JSON.stringify. */
function separatorCount(value: unknown): number {
  if (value === null || typeof value !== 'object') return 0
  const children = Object.values(value)
  const own = Array.isArray(value) ? children.length - 1 : children.length * 2 - 1
  return children.reduce<number>((total, child) => total + separatorCount(child), Math.max(0, own))
}

/** Exact, because an estimate would refuse an erase in a workspace the server already holds. */
export function paperReaderLensStoredBytes(workspace: PaperReaderLensWorkspace): number {
  const stored = lensWorkspaceForSize(workspace)
  // The server keeps createdAt as a float and writes a whole number with a trailing ".0".
  const floats = [...workspace.annotations, ...workspace.board].filter((item) => Number.isInteger(item.createdAt))
  return new TextEncoder().encode(JSON.stringify(stored)).length + separatorCount(stored) + floats.length * 2
}

/**
 * Mirrors the server's LensWorkspace validation so an edit that cannot be stored is refused before it
 * joins the save queue. Returns null when the workspace fits.
 */
export function paperReaderLensLimitKind(workspace: PaperReaderLensWorkspace): PaperReaderLensLimitKind | null {
  const limits = PAPER_READER_LENS_LIMITS
  for (const annotation of workspace.annotations) {
    const kind = paperReaderLensAnnotationLimitKind(annotation)
    if (kind) return kind
  }
  const noteEntries = Object.entries(workspace.notes)
  if (noteEntries.length > limits.MAX_NOTES) return 'workspace'
  if (
    noteEntries.some(
      ([blockId, text]) =>
        !blockId || !fitsCodePoints(blockId, limits.MAX_ID_CHARS) || !fitsCodePoints(text, limits.MAX_TEXT_CHARS),
    )
  ) {
    return 'workspace'
  }
  if (workspace.annotations.length > limits.MAX_ANNOTATIONS) return 'workspace'
  if (workspace.board.length > limits.MAX_BOARD_ITEMS) return 'workspace'
  if (
    workspace.board.some(
      (item) =>
        !item.id ||
        !fitsCodePoints(item.id, limits.MAX_ID_CHARS) ||
        !item.blockId ||
        !fitsCodePoints(item.blockId, limits.MAX_ID_CHARS) ||
        !PAPER_READER_BOARD_KINDS.has(item.kind) ||
        !item.title ||
        !fitsCodePoints(item.title, limits.MAX_BOARD_TITLE_CHARS) ||
        !fitsCodePoints(item.text ?? '', limits.MAX_TEXT_CHARS),
    )
  ) {
    return 'workspace'
  }
  const tags = workspace.handoff?.tags ?? []
  if (
    tags.length > limits.MAX_HANDOFF_TAGS ||
    tags.some((tag) => !fitsCodePoints(tag, limits.MAX_HANDOFF_TAG_CHARS)) ||
    !fitsCodePoints(workspace.handoff?.remarks ?? '', limits.MAX_TEXT_CHARS)
  ) {
    return 'workspace'
  }
  return paperReaderLensStoredBytes(workspace) > limits.MAX_WORKSPACE_BYTES ? 'workspace' : null
}

const LEGACY_WORKSPACE_STORAGE_PREFIX = 'paper-reader-lens-workspace:v1:'
const MAX_TITLE_LENGTH = 96

export function getLegacyPaperReaderLensWorkspaceStorageKey(documentId: string): string {
  return `${LEGACY_WORKSPACE_STORAGE_PREFIX}${documentId}`
}

export function emptyPaperReaderLensWorkspace(): PaperReaderLensWorkspace {
  return {
    notes: {},
    annotations: [],
    board: [],
    handoff: {
      tags: [],
      remarks: '',
    },
  }
}

export interface LegacyPaperReaderLensWorkspaceCopy {
  workspace: PaperReaderLegacyLensWorkspace
  paperCreatedAt: string
}

/**
 * Reads a workspace the browser kept in localStorage before workspaces moved to the server,
 * together with the upload time of the paper it came from. A copy without a recorded time
 * takes `paperCreatedAt` and records it on the key.
 */
export function readLegacyPaperReaderLensWorkspace(
  documentId: string,
  paperCreatedAt: string,
): LegacyPaperReaderLensWorkspaceCopy | null {
  if (typeof window === 'undefined') return null
  try {
    const key = getLegacyPaperReaderLensWorkspaceStorageKey(documentId)
    const raw = window.localStorage.getItem(key)
    if (!raw) return null
    const value: unknown = JSON.parse(raw)
    const recorded = (value as { paperCreatedAt?: unknown } | null)?.paperCreatedAt
    if (typeof recorded !== 'string') {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        try {
          window.localStorage.setItem(key, JSON.stringify({ ...value, paperCreatedAt }))
        } catch {
          // The upload time is retried on the next migration attempt.
        }
      }
      return { workspace: normalizeLegacyWorkspace(value), paperCreatedAt }
    }
    return { workspace: normalizeLegacyWorkspace(value), paperCreatedAt: recorded }
  } catch {
    return null
  }
}

export function hasLegacyPaperReaderLensWorkspace(documentId: string): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(getLegacyPaperReaderLensWorkspaceStorageKey(documentId)) !== null
  } catch {
    return false
  }
}

export function clearLegacyPaperReaderLensWorkspace(documentId: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(getLegacyPaperReaderLensWorkspaceStorageKey(documentId))
  } catch {
    // The server copy is authoritative; a key that cannot be removed is retried on the next visit.
  }
}

export function isEmptyPaperReaderLensWorkspace(
  workspace: Omit<PaperReaderLensWorkspace, 'annotations'> & { annotations: readonly unknown[] },
): boolean {
  return (
    Object.keys(workspace.notes).length === 0 &&
    workspace.annotations.length === 0 &&
    workspace.board.length === 0 &&
    workspace.handoff.tags.length === 0 &&
    !workspace.handoff.remarks
  )
}

/** Keeps everything on the server and adds what only the browser copy holds (matched by id or block). */
export function mergePaperReaderLensWorkspaces(
  server: PaperReaderLensWorkspace,
  local: PaperReaderLensWorkspace,
): PaperReaderLensWorkspace {
  const annotationIds = new Set(server.annotations.map((annotation) => annotation.id))
  const boardIds = new Set(server.board.map((item) => item.id))
  const handoffIsEmpty = server.handoff.tags.length === 0 && !server.handoff.remarks
  return {
    notes: { ...local.notes, ...server.notes },
    annotations: [
      ...server.annotations,
      ...local.annotations.filter((annotation) => !annotationIds.has(annotation.id)),
    ],
    board: [...server.board, ...local.board.filter((item) => !boardIds.has(item.id))],
    handoff: handoffIsEmpty ? local.handoff : server.handoff,
  }
}

export function buildPaperReaderOutline(blocks: MineruLayoutBlock[]): PaperReaderOutlineItem[] {
  const headings: PaperReaderOutlineItem[] = []
  for (const block of blocks) {
    const title = normalizeBlockTitle(block.text)
    if (!title || !isLikelyOutlineBlock(block, title)) continue
    headings.push({
      id: block.id,
      title,
      level: getOutlineLevel(block, title),
      pageIndex: block.pageIndex,
    })
  }
  return headings
}

export function buildPaperReaderArtifacts(blocks: MineruLayoutBlock[]): PaperReaderArtifactItem[] {
  return blocks
    .filter((block) => isPaperReaderFigureBlock(block) || block.type === 'table')
    .map((block) => {
      const kind = block.type === 'table' ? 'table' : 'figure'
      const title =
        normalizeBlockTitle(block.text) || `${kind === 'table' ? 'Table' : 'Figure'} on page ${block.pageIndex + 1}`
      return {
        id: block.id,
        kind,
        title,
        pageIndex: block.pageIndex,
        text: block.text,
        bbox: block.bbox,
        imagePath: block.imagePath,
        html: block.html,
      }
    })
}

export function createPaperReaderBoardItem(block: MineruLayoutBlock, noteText?: string): PaperReaderBoardItem {
  const kind = isPaperReaderFigureBlock(block)
    ? 'figure'
    : block.type === 'table'
      ? 'table'
      : noteText
        ? 'note'
        : 'text'
  const text = noteText?.trim() || block.text.trim()
  return {
    id: `${block.id}-${Date.now()}`,
    blockId: block.id,
    kind,
    title:
      normalizeBlockTitle(block.text) ||
      `${kind === 'table' ? 'Table' : kind === 'figure' ? 'Figure' : 'Block'} on page ${block.pageIndex + 1}`,
    text,
    pageIndex: block.pageIndex,
    createdAt: Date.now(),
  }
}

export function parsePaperReaderHandoffTags(value: string): string[] {
  return value
    .split(/[,\n，]/)
    .map((tag) => tag.trim())
    .filter(Boolean)
    .slice(0, 12)
}

function normalizeAnnotationFields(item: unknown): Omit<PaperReaderSelectionAnnotation, 'anchor'> | null {
  const annotation = item as Partial<PaperReaderSelectionAnnotation> | null
  if (!annotation?.id || typeof annotation.selectedText !== 'string' || typeof annotation.selectedHtml !== 'string') {
    return null
  }
  const color = isHighlightColor(annotation.color) ? annotation.color : undefined
  const noteText = typeof annotation.noteText === 'string' ? annotation.noteText.trim() : ''
  if (!color && !noteText) return null
  return {
    id: String(annotation.id),
    blockIds: Array.isArray(annotation.blockIds) ? annotation.blockIds.map(String).filter(Boolean) : [],
    selectedText: annotation.selectedText.trim(),
    selectedHtml: annotation.selectedHtml,
    noteText,
    color,
    createdAt: Number.isFinite(annotation.createdAt) ? Number(annotation.createdAt) : Date.now(),
  }
}

function normalizeLegacyWorkspace(value: unknown): PaperReaderLegacyLensWorkspace {
  const candidate = value as Partial<PaperReaderLensWorkspace> | null
  const notes =
    candidate?.notes && typeof candidate.notes === 'object'
      ? Object.fromEntries(
          Object.entries(candidate.notes)
            .filter(([key, note]) => key && typeof note === 'string' && note.trim())
            .map(([key, note]) => [key, note.trim()]),
        )
      : {}
  const board = Array.isArray(candidate?.board)
    ? candidate.board
        .filter((item): item is PaperReaderBoardItem => Boolean(item?.id && item.blockId && item.title))
        .map((item) => ({
          id: String(item.id),
          blockId: String(item.blockId),
          kind: PAPER_READER_BOARD_KINDS.has(item.kind) ? item.kind : 'text',
          title: String(item.title),
          text: String(item.text ?? ''),
          pageIndex: Number.isFinite(item.pageIndex) ? item.pageIndex : 0,
          createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
        }))
    : []
  const annotations = Array.isArray(candidate?.annotations)
    ? candidate.annotations.flatMap((item) => {
        const fields = normalizeAnnotationFields(item)
        if (!fields) return []
        const anchor = (item as { anchor?: unknown } | null)?.anchor
        return [{ ...fields, anchor: anchor ?? null }]
      })
    : []
  return {
    notes,
    annotations,
    board,
    handoff: {
      tags: Array.isArray(candidate?.handoff?.tags)
        ? candidate.handoff.tags
            .map(String)
            .map((tag) => tag.trim())
            .filter(Boolean)
            .slice(0, 12)
        : [],
      remarks: typeof candidate?.handoff?.remarks === 'string' ? candidate.handoff.remarks : '',
    },
  }
}

export function normalizePaperReaderLensWorkspace(value: unknown): PaperReaderLensWorkspace {
  const workspace = normalizeLegacyWorkspace(value)
  return {
    ...workspace,
    annotations: workspace.annotations.map((annotation) => ({
      ...annotation,
      anchor: isPaperAnchor(annotation.anchor) ? annotation.anchor : null,
    })),
  }
}

function normalizeBlockTitle(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH)
}

function isLikelyOutlineBlock(block: MineruLayoutBlock, title: string): boolean {
  const type = block.type.toLowerCase()
  if (type.includes('title') || type.includes('heading')) return true
  if (title.length > 120) return false
  return (
    /^(abstract|introduction|related work|method|methodology|experiment|evaluation|discussion|conclusion|references)\b/i.test(
      title,
    ) || /^(\d+(?:\.\d+){0,2}|[IVX]+)\s+[\p{L}\p{N}]/u.test(title)
  )
}

function getOutlineLevel(block: MineruLayoutBlock, title: string): 1 | 2 {
  const type = block.type.toLowerCase()
  if (type.includes('sub')) return 2
  return /^\d+\.\d+/.test(title) ? 2 : 1
}
