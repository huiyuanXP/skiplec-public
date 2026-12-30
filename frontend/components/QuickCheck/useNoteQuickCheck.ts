import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { RefObject } from 'react'
import type { ReadingProgressStore } from '@/pages/HtmlNotes/readingProgressStore'
import type { QuickCheckContextValue } from './quickCheckContext'
import { createQuickCheckStore, type QuickCheckStore, type ReloadNote } from './quickCheckStore'
import { useChapterEnds } from './useChapterEnds'

interface Options {
  /** The open note; a new note gets a new store. */
  taskId: string | null
  /** Whether the note body of this task is on screen. */
  active: boolean
  scrollerRef: RefObject<HTMLElement | null>
  readingStore?: ReadingProgressStore
  /** The saved version of the open note, once its content is loaded. */
  noteVersion?: number
  /** Saves unsaved editor changes; false when the note could not be saved. */
  saveNote: () => Promise<boolean>
  /** Loads the latest saved note after the server reports it changed elsewhere; false when it could not load. */
  reloadNote: ReloadNote
  /** Returns focus to the note body. */
  focusNote: () => void
}

/**
 * Holds the Quick Check store of the open note at the note body layer. The outline and
 * the chapter-end panels share it through context; a new note starts a new store.
 */
export function useNoteQuickCheck({
  taskId,
  active,
  scrollerRef,
  readingStore,
  noteVersion,
  saveNote,
  reloadNote,
  focusNote,
}: Options): { store: QuickCheckStore; value: QuickCheckContextValue | undefined } {
  const reloadRef = useRef(reloadNote)
  useEffect(() => {
    reloadRef.current = reloadNote
  })
  const store = useMemo(() => createQuickCheckStore(taskId ?? '', (signal) => reloadRef.current(signal)), [taskId])
  const ends = useChapterEnds(scrollerRef, active)

  useEffect(() => {
    if (!active || !taskId) return
    store.start(readingStore)
    return () => store.stop()
  }, [store, active, taskId, readingStore])

  // The first version read is the baseline; each later one is a save.
  const seenVersion = useRef<{ store: QuickCheckStore; version: number | undefined }>({
    store,
    version: noteVersion,
  })
  useEffect(() => {
    const seen = seenVersion.current
    if (!active || seen.store !== store) {
      seenVersion.current = { store, version: noteVersion }
      return
    }
    if (noteVersion === undefined || noteVersion === seen.version) return
    const previous = seen.version
    seenVersion.current = { store, version: noteVersion }
    if (previous !== undefined) store.noteSaved()
  }, [store, active, noteVersion])

  useEffect(() => {
    if (!active) return
    store.place(ends)
  }, [store, active, ends])

  const openChapter = useCallback(
    (chapterKey: string) => {
      store.setOpen(chapterKey, true)
      const card = store.getState().cards[chapterKey]
      if (!card?.working) {
        if (card?.failure && card.failure.reason !== 'replaced') {
          // A reload brought a set for this chapter: opening shows it until the reader asks for a new one.
          if (card.failure.reason === 'missing') void store.reload(chapterKey)
          else if (!(card.failure.reason === 'changed' && card.set)) void store.generate(chapterKey, saveNote)
        } else if (!card?.set) {
          void store.generate(chapterKey, saveNote)
        }
      }
      store.focus(chapterKey)
    },
    [store, saveNote],
  )

  const value = useMemo<QuickCheckContextValue | undefined>(() => {
    if (!taskId || !active) return undefined
    return { store, save: saveNote, openChapter, focusNote }
  }, [taskId, active, store, saveNote, openChapter, focusNote])

  return { store, value }
}
