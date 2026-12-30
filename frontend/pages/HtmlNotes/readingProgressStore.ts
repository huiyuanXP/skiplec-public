import { createContext } from 'react'
import type { Node as PMNode } from '@tiptap/pm/model'
import { chapterHeadings } from '@/lib/chapterHeadings'
import { MAX_CHAPTERS } from '@/lib/chapterProgress'
import type { ReadingMeasurement } from './readingProgress'

/** An edit keeps every untouched node, so typing serializes only the block it changes. */
const nodeJson = new WeakMap<PMNode, string>()
const jsonOf = (node: PMNode) => {
  const json = nodeJson.get(node) ?? JSON.stringify(node)
  nodeJson.set(node, json)
  return json
}

/** The editor document is stable while asynchronous renderers change the DOM. */
export function chapterIds(doc: PMNode): string[] {
  const headings = chapterHeadings(doc)
  if (!headings.length) return [jsonOf(doc)]
  return headings.slice(0, MAX_CHAPTERS).map(({ start, end }) => doc.cut(start, end).children.map(jsonOf).join('\n'))
}

function occurrences(ids: string[]) {
  const groups = new Map<string, number[]>()
  ids.forEach((id, index) => {
    const group = groups.get(id) ?? []
    group.push(index)
    groups.set(id, group)
  })
  return groups
}

/** Previous index of each current chapter. Equal multiplicity preserves occurrence order. */
export function matchChapters(before: string[], after: string[]): Map<number, number> {
  const previous = occurrences(before)
  const matches = new Map<number, number>()
  for (const [id, indices] of occurrences(after)) {
    const old = previous.get(id)
    if (old?.length === indices.length) indices.forEach((index, i) => matches.set(index, old[i]))
  }
  // A single chapter being typed in can change both its heading and its text.
  if (before.length === after.length && matches.size === after.length - 1) {
    const index = after.findIndex((_, i) => !matches.has(i))
    if (![...matches.values()].includes(index)) matches.set(index, index)
  }
  return matches
}

export interface SavedChapters {
  digest: string
  /** Count in the document identified by digest, before any draft edits. */
  count: number
  /** Index in the saved document for each chapter on screen, including during edits. */
  indices: Array<number | undefined>
}

type ChapterListener = (chapters: SavedChapters | null, reportedDigest?: string) => void

/** What the progress views draw: the scroll position and how much of each chapter has been read. */
export interface ReadingProgressSnapshot {
  taskId: string | null
  /** Scroll position of the note, 0-1, in whole percents. */
  position: number
  /** Furthest read of each chapter, 0-1, in whole percents; empty until the note has been measured. */
  reads: number[]
}

const EMPTY: ReadingProgressSnapshot = { taskId: null, position: 0, reads: [] }
const percent = (value: number) => Math.round(value * 100) / 100

/**
 * Holds the reader's progress outside React so the scroll tracker can feed it every
 * frame while only the views that draw it re-render, and only when a percent changes.
 * Only a confirmed document can supply reads and chapter numbers to later edits.
 */
export function createReadingProgressStore() {
  let snapshot = EMPTY
  let doc: PMNode | undefined
  let ids: string[] = []
  let count = 0
  let baseline: { digest: string; ids: string[]; reads: number[] } | null = null
  let matches = new Map<number, number>()
  let saved: SavedChapters | null = null
  const chapterListeners = new Set<ChapterListener>()
  let digest: string | null = null
  const listeners = new Set<() => void>()

  const publish = (next: ReadingProgressSnapshot) => {
    const same =
      next.taskId === snapshot.taskId &&
      next.position === snapshot.position &&
      next.reads.length === snapshot.reads.length &&
      next.reads.every((read, index) => read === snapshot.reads[index])
    if (same) return
    snapshot = next
    listeners.forEach((listener) => listener())
  }

  return {
    subscribeChapters(taskId: string, listener: ChapterListener) {
      const notify: ChapterListener = (chapters, reportedDigest) => {
        if (taskId === snapshot.taskId) listener(chapters, reportedDigest)
      }
      chapterListeners.add(notify)
      notify(saved)
      return () => chapterListeners.delete(notify)
    },
    reported(taskId: string, reportedDigest: string) {
      if (taskId === snapshot.taskId) chapterListeners.forEach((listener) => listener(saved, reportedDigest))
    },
    get: () => snapshot,
    getDigest: () => digest,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    /** Start over for `taskId` (null: no note). */
    reset(taskId: string | null) {
      doc = undefined
      ids = []
      count = 0
      baseline = null
      matches.clear()
      saved = null
      digest = null
      publish(taskId === null ? EMPTY : { taskId, position: 0, reads: [] })
      chapterListeners.forEach((listener) => listener(null))
    },
    /** Replace every chapter read with what the server holds for the note, leaving the position in place. */
    replace(taskId: string, reads: number[], savedDigest: string) {
      if (snapshot.taskId !== taskId || digest !== savedDigest) return
      const confirmed = reads.map(percent)
      baseline = { digest: savedDigest, ids: ids.length === count && count === confirmed.length ? ids : [], reads: confirmed }
      publish({ ...snapshot, reads: confirmed })
    },
    /** Fold in one look at the viewport. */
    measure(taskId: string, measurement: ReadingMeasurement, nextDigest: string | null = null) {
      if (snapshot.taskId !== taskId) return
      const length = measurement.titles.length
      const docChanged = doc !== measurement.doc
      if (docChanged) {
        doc = measurement.doc
        ids = doc ? chapterIds(doc) : []
      }
      const base = doc || baseline?.digest === nextDigest ? baseline : null
      const projecting = base && nextDigest !== base.digest
      const changed = digest !== nextDigest || length !== count || (docChanged && (nextDigest === null || projecting))
      if (changed) {
        matches = projecting && ids.length === length ? matchChapters(base.ids, ids) : new Map()
        const savedDigest = nextDigest ?? base?.digest
        const indices = Array.from({ length }, (_, index) => nextDigest === null ? matches.get(index) : index)
        const savedCount = nextDigest === null && base ? base.reads.length : length
        saved = savedDigest ? { digest: savedDigest, count: savedCount, indices } : null
        count = length
        digest = nextDigest
        chapterListeners.forEach((listener) => listener(saved))
      }

      // A different number of headings makes every local chapter index ambiguous.
      if (base && !projecting && base.reads.length !== length) {
        publish({ taskId, position: percent(measurement.position), reads: base.reads })
        return
      }

      // A draft viewport can raise a matched read for this frame only.
      const source = base?.reads ?? (changed ? [] : snapshot.reads)
      const reads = Array.from({ length }, (_, index) => {
        const previous = projecting ? matches.get(index) : index
        return previous === undefined ? 0 : source[previous] ?? 0
      })
      for (const chapter of measurement.chapters) {
        if (projecting && !matches.has(chapter.index)) continue
        if (chapter.index >= 0 && chapter.index < reads.length) {
          reads[chapter.index] = Math.max(reads[chapter.index], percent(chapter.read))
        }
      }
      if (base && !projecting) base.reads = reads
      publish({ taskId, position: percent(measurement.position), reads })
    },
  }
}

export type ReadingProgressStore = ReturnType<typeof createReadingProgressStore>

export const ReadingProgressContext = createContext<ReadingProgressStore | undefined>(undefined)
