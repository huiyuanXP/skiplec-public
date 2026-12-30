import { useCallback, useEffect, useMemo, useRef } from 'react'
import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex } from '@noble/hashes/utils'
import { ApiError, apiService } from '../../services/api'
import type { EarlierReadingReport, ReadingReport, ReadingSaved } from '../../services/api/progressApi'
import type { ReadingMeasurement } from './readingProgress'
import {
  isPermanentReadingRejection,
  REPORT_INTERVAL_MS,
  roundReadingFraction,
} from './readingProgressReport'
import { createReadingProgressStore, type ReadingProgressStore } from './readingProgressStore'

export { REPORT_INTERVAL_MS } from './readingProgressReport'

interface ReadingBatch {
  digest: string
  chapterCount: number
  /** A count mismatch suspends this batch until the measured headings agree. */
  blockedReads?: number[]
  /** Furthest read of each chapter measured on this body version. */
  reads: Map<number, number>
  /** Readings of this batch the server has processed (saved or discarded). */
  sentReads: Map<number, number>
  /** True until a report carrying this batch is answered. */
  pending: boolean
}

interface NoteState {
  visit: number
  taskId: string
  /** Body versions measured for this note, oldest first; the last one is the current body. */
  batches: ReadingBatch[]
  furthest: number
  sentFurthest: number
  /** The first successful report of the open note asks the server to read its chapters. */
  relink: boolean
  /** The server does not track this note (not Markdown, or not the user's). */
  untracked: boolean
  /** Number of ordinary reports currently out for this note. */
  inFlight: number
  timer: ReturnType<typeof setTimeout> | undefined
}

interface SentBatch {
  batch: ReadingBatch
  chapters: Array<{ index: number; read_fraction: number }>
}

interface SentReport {
  primary: ReadingBatch
  earlier: EarlierReadingReport[]
  batches: SentBatch[]
  chapters: Array<{ index: number; read_fraction: number }>
  furthest: number
  relink: boolean
}

const newBatch = (digest: string, chapterCount: number): ReadingBatch => ({
  digest,
  chapterCount,
  reads: new Map(),
  sentReads: new Map(),
  pending: true,
})

const newNote = (taskId: string): NoteState => ({
  taskId,
  visit: 0,
  batches: [],
  furthest: 0,
  sentFurthest: 0,
  relink: true,
  untracked: false,
  inFlight: 0,
  timer: undefined,
})

const unsentChapters = (batch: ReadingBatch) =>
  [...batch.reads]
    .filter(([index, read]) => read > (batch.sentReads.get(index) ?? 0))
    .map(([index, read]) => ({ index, read_fraction: read }))

export interface ReadingProgress {
  store: ReadingProgressStore
  /** Feed one measurement of the note being read (the scroll tracker calls this every frame). */
  onMeasure: (taskId: string, measurement: ReadingMeasurement, noteText: string | null) => void
}

/**
 * Turns the scroll tracker's measurements of the open Markdown note into the progress
 * views' store and into throttled, idempotent reports to the server. Each note keeps every
 * undelivered batch, oldest first, and sends them in one request so delivery order comes
 * from the server applying `earlier` before the current body, whatever the network does.
 * Each note has one ordinary request out at a time; switching notes or leaving keeps its
 * remaining readings retrying until delivered or rejected.
 */
export function useReadingProgress(taskId: string | null): ReadingProgress {
  const store = useMemo(createReadingProgressStore, [])
  const currentTaskId = useRef(taskId)
  currentTaskId.current = taskId

  const runner = useMemo(() => {
    const notes = new Map<string, NoteState>()
    let current: NoteState | null = null
    let disposed = false
    let lastDigest: { text: string; digest: string } | null = null

    const digestOf = (text: string) => {
      if (lastDigest?.text === text) return lastDigest.digest
      const digest = bytesToHex(sha256(new TextEncoder().encode(text)))
      lastDigest = { text, digest }
      return digest
    }

    const clearTimer = (note: NoteState) => {
      if (note.timer === undefined) return
      clearTimeout(note.timer)
      note.timer = undefined
    }

    const buildReport = (note: NoteState): SentReport | null => {
      if (note.batches.length === 0) return null
      const primary = note.batches[note.batches.length - 1]
      if (primary.blockedReads) return null
      const earlier: EarlierReadingReport[] = []
      const batches: SentBatch[] = []
      for (const batch of note.batches.slice(0, -1)) {
        const chapters = unsentChapters(batch)
        if (chapters.length === 0) continue
        earlier.push({ note_digest: batch.digest, chapter_count: batch.chapterCount, chapters })
        batches.push({ batch, chapters })
      }
      const chapters = unsentChapters(primary)
      batches.push({ batch: primary, chapters })
      const furthest = roundReadingFraction(note.furthest)
      const needed =
        primary.pending || chapters.length > 0 || earlier.length > 0 || furthest > note.sentFurthest
      if (!needed) return null
      return { primary, earlier, batches, chapters, furthest, relink: note.relink }
    }

    const settle = (note: NoteState, report: SentReport) => {
      note.relink = false
      // A replaced batch's viewport distance belongs to the layout before the headings changed.
      if (note.batches.includes(report.primary)) {
        note.sentFurthest = Math.max(note.sentFurthest, report.furthest)
      }
      for (const { batch, chapters } of report.batches) {
        batch.pending = false
        for (const chapter of chapters) {
          batch.sentReads.set(
            chapter.index,
            Math.max(batch.sentReads.get(chapter.index) ?? 0, chapter.read_fraction),
          )
        }
      }
    }

    const cleanup = (note: NoteState) => {
      if (note.batches.length <= 1) return
      const latest = note.batches[note.batches.length - 1]
      note.batches = note.batches.filter(
        (batch) => batch === latest || unsentChapters(batch).length > 0,
      )
    }

    // The request carries the 20 earliest earlier batches plus the current batch.
    const trim = (note: NoteState) => {
      if (note.batches.length <= 21) return
      note.batches = [...note.batches.slice(0, 20), note.batches[note.batches.length - 1]]
    }

    const applySaved = (note: NoteState, saved: ReadingSaved) => {
      const latest = note.batches[note.batches.length - 1]
      const reads = Array<number>(saved.chapters.length).fill(0)
      for (const { index, read_fraction } of saved.chapters) reads[index] = roundReadingFraction(read_fraction)
      for (const batch of note.batches) {
        if (batch.digest !== saved.note_digest || batch.chapterCount === reads.length) continue
        // Growth during the request used the same ambiguous indices, including in earlier batches.
        batch.reads.clear()
        batch.blockedReads = reads
        if (batch === latest) {
          clearTimer(note)
          note.furthest = note.sentFurthest = 0
        }
      }
      if (current !== note || latest.digest !== saved.note_digest) return
      for (const { index, read_fraction } of unsentChapters(latest)) {
        reads[index] = Math.max(reads[index], read_fraction)
      }
      store.replace(note.taskId, reads, saved.note_digest)
    }

    const schedule = (note: NoteState) => {
      if (disposed || note.untracked || note.timer !== undefined) return
      if (!buildReport(note)) return
      note.timer = setTimeout(() => {
        note.timer = undefined
        if (note.inFlight > 0) return
        flush(note)
      }, REPORT_INTERVAL_MS)
    }

    const send = (note: NoteState, report: SentReport, keepalive: boolean) => {
      const body: ReadingReport = {
        furthest_fraction: report.furthest,
        chapters: report.chapters,
        note_digest: report.primary.digest,
        chapter_count: report.primary.chapterCount,
        ...(report.earlier.length > 0 ? { earlier: report.earlier } : {}),
        ...(report.relink ? { relink: true } : {}),
      }
      const visit = note.visit
      if (!keepalive) note.inFlight += 1
      let outcome: 'saved' | 'permanent' | 'transient' | 'untracked' = 'transient'
      apiService
        .reportReading(note.taskId, body, keepalive ? { keepalive: true } : {})
        .then((saved) => {
          if (visit !== note.visit || note.untracked) return
          outcome = 'saved'
          settle(note, report)
          applySaved(note, saved)
          cleanup(note)
          if (current === note) store.reported(note.taskId, saved.note_digest)
        })
        .catch((error: unknown) => {
          if (visit !== note.visit) return
          if (error instanceof ApiError && error.statusCode === 404) {
            outcome = 'untracked'
            note.untracked = true
            clearTimer(note)
            return
          }
          console.warn('Reading progress could not be saved', error)
          if (isPermanentReadingRejection(error)) {
            outcome = 'permanent'
            settle(note, report)
            cleanup(note)
            return
          }
          outcome = 'transient'
        })
        .finally(() => {
          if (!keepalive) note.inFlight -= 1
          if (disposed || note.untracked || outcome === 'untracked') return
          if (visit === note.visit && outcome === 'transient') {
            schedule(note)
            return
          }
          const latest = note.batches[note.batches.length - 1]
          if (latest?.pending && note.inFlight === 0 && buildReport(note)) {
            flush(note)
            return
          }
          schedule(note)
        })
    }

    const flush = (note: NoteState, keepalive = false) => {
      clearTimer(note)
      if (note.untracked) return
      const report = buildReport(note)
      if (!report) return
      if (!keepalive && note.inFlight > 0) return
      send(note, report, keepalive)
    }

    const flushAll = (keepalive: boolean) => {
      for (const note of notes.values()) flush(note, keepalive)
    }

    const measure = (measuredTaskId: string, measurement: ReadingMeasurement, noteText: string | null) => {
      const digest = noteText === null ? null : digestOf(noteText)
      let forceReport = false
      if (current === null || current.taskId !== measuredTaskId) {
        if (current) flush(current, true)
        const note = notes.get(measuredTaskId) ?? newNote(measuredTaskId)
        notes.set(measuredTaskId, note)
        // Another tab may have reset the note. Only undelivered measurements survive a visit.
        note.visit += 1
        for (const batch of note.batches) {
          batch.reads = new Map(unsentChapters(batch).map(({ index, read_fraction }) => [index, read_fraction]))
          batch.sentReads.clear()
        }
        if (roundReadingFraction(note.furthest) <= note.sentFurthest) note.furthest = 0
        note.sentFurthest = 0
        note.relink = true
        note.untracked = false
        const latest = note.batches[note.batches.length - 1]
        if (latest) {
          latest.pending = true
          forceReport = true
        }
        current = note
        store.reset(measuredTaskId)
      }

      const note = current
      const previousDigest = store.getDigest()
      store.measure(measuredTaskId, measurement, digest)
      let appended = false
      if (digest !== null) {
        let batch = note.batches[note.batches.length - 1]
        const count = measurement.titles.length
        if (batch?.digest === digest && batch.blockedReads && count !== batch.blockedReads.length) {
          if (previousDigest === null) store.replace(note.taskId, batch.blockedReads, digest)
          return
        }
        if (!batch || batch.digest !== digest || batch.chapterCount !== count) {
          if (batch?.digest === digest) {
            // A late answer must settle only the measurements made before the headings changed.
            note.batches.pop()
            note.furthest = note.sentFurthest = 0
          }
          batch = newBatch(digest, count)
          note.batches.push(batch)
          appended = true
        }
        for (const chapter of measurement.chapters) {
          const read = roundReadingFraction(chapter.read)
          batch.reads.set(chapter.index, Math.max(batch.reads.get(chapter.index) ?? 0, read))
        }
        cleanup(note)
        trim(note)
      }
      const latest = note.batches[note.batches.length - 1]
      if (latest?.blockedReads) return
      note.furthest = Math.max(note.furthest, measurement.furthest)
      if (!latest || note.untracked || disposed) return
      if (digest !== null && previousDigest === null) {
        // Returning from unsaved edits needs the saved answer again to restore the display.
        latest.pending = true
        forceReport = true
      }
      // A first report, a new body version or a reopen goes at once; growth and retries wait for the interval.
      if (note.inFlight === 0 && (appended || forceReport || (latest.pending && note.timer === undefined))) {
        flush(note)
      } else {
        schedule(note)
      }
    }

    return {
      measure,
      select(nextTaskId: string | null) {
        if (nextTaskId === null) {
          if (current) flush(current, true)
          current = null
          store.reset(null)
          return
        }
        if (current?.taskId === nextTaskId) return
        if (current) flush(current, true)
        current = null
        store.reset(null)
      },
      pagehide() {
        flushAll(true)
      },
      resume() {
        disposed = false
      },
      dispose() {
        flushAll(true)
        disposed = true
        for (const note of notes.values()) clearTimer(note)
        notes.clear()
        current = null
      },
    }
  }, [store])

  const onMeasure = useCallback(
    (measuredTaskId: string, measurement: ReadingMeasurement, noteText: string | null) => {
      if (measuredTaskId !== currentTaskId.current) return
      runner.measure(measuredTaskId, measurement, noteText)
    },
    [runner],
  )

  // Leaving the note (switching, closing the page) sends what is still unsent.
  useEffect(() => {
    runner.resume()
    const onPageHide = () => runner.pagehide()
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      runner.dispose()
    }
  }, [runner])

  useEffect(() => {
    runner.select(taskId)
  }, [taskId, runner])

  return { store, onMeasure }
}
