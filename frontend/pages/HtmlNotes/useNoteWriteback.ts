import { useMemo, useRef, type RefObject } from 'react'
import type { TiptapEditorRef } from '../../components/TiptapEditor'
import type { NoteWriteback } from '../../types/noteWriteback'
import type { NoteReadingPosition } from './noteReadingPosition'

/**
 * The handle Chat uses to write into the open note: the note editor's own edit methods, with the
 * reader's current slide page or video moment as the place to insert when nothing is selected.
 * Undefined while no editable markdown note is open.
 */
export function useNoteWriteback(
  editorRef: RefObject<TiptapEditorRef>,
  readingPosition: NoteReadingPosition,
  enabled: boolean,
): NoteWriteback | undefined {
  const readingPositionRef = useRef(readingPosition)
  readingPositionRef.current = readingPosition

  return useMemo(
    () =>
      enabled
        ? {
            insertBelowSelection: async (markdown, label) =>
              (await editorRef.current?.insertBelowSelection(markdown, label, readingPositionRef.current)) ?? {
                status: 'unavailable',
              },
            selectedParagraph: () => editorRef.current?.selectedParagraph() ?? null,
            replaceParagraph: async (original, replacement, target) =>
              (await editorRef.current?.replaceParagraph(original, replacement, target)) ?? { status: 'unavailable' },
          }
        : undefined,
    [editorRef, enabled],
  )
}
