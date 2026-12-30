import { useCallback, useEffect, useMemo, useRef, type MutableRefObject } from 'react'
import type { Editor } from '@tiptap/react'
import type { Transaction } from '@tiptap/pm/state'
import type { NoteEditResult, ReadingAnchor, SelectedParagraph } from '../../../types/noteWriteback'
import type { CitationPdfEntry } from '../extensions/CitationNode'
import type { NoteSaveSource } from './useAutoSave'
import {
  applyInsertBelow,
  applyParagraphReplacement,
  mapParagraphTarget,
  selectedParagraphAt,
  type ParagraphTarget,
} from '../utils/noteEdits'

function newTargetId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

export interface UseNoteEditsOptions {
  editor: Editor | null
  /** Edits are accepted only while the editor autosaves, so every accepted edit reaches the versioned save. */
  enabled: boolean
  /** `useAutoSave().save`: the one entry through which note edits are persisted. */
  save: (source?: NoteSaveSource, beforeSnapshot?: string) => Promise<boolean>
  /** True while an unresolved version conflict is showing. */
  hasConflict: boolean
  /** Set by the editor's `onConflict` handler when a save meets a newer server version. */
  conflictSeenRef: MutableRefObject<boolean>
  imageBaseUrl?: string
  pdfEntries?: CitationPdfEntry[]
}

export interface NoteEdits {
  insertBelowSelection(markdown: string, label: string, anchor?: ReadingAnchor): Promise<NoteEditResult>
  selectedParagraph(): SelectedParagraph | null
  replaceParagraph(original: string, replacement: string, target?: string): Promise<NoteEditResult>
}

/**
 * Edits Chat makes to the note. Each one is a single editor transaction followed by
 * `save()`, so insert and accept-edit persist through the same versioned path as typing.
 */
export function useNoteEdits({
  editor,
  enabled,
  save,
  hasConflict,
  conflictSeenRef,
  imageBaseUrl,
  pdfEntries,
}: UseNoteEditsOptions): NoteEdits {
  // A freshly loaded editor holds its cursor at the top; only a selection the user made counts as a place.
  const userPlacedRef = useRef(false)
  useEffect(() => {
    userPlacedRef.current = false
    if (!editor) return
    const onSelectionUpdate = () => {
      if (editor.isFocused || !editor.state.selection.empty) userPlacedRef.current = true
    }
    editor.on('selectionUpdate', onSelectionUpdate)
    return () => {
      editor.off('selectionUpdate', onSelectionUpdate)
    }
  }, [editor])

  // Targets are registered per editor instance; every edit transaction maps them to the new document.
  const targetsRef = useRef(new Map<string, ParagraphTarget>())
  const targetsEditorRef = useRef<Editor | null>(null)
  useEffect(() => {
    if (targetsEditorRef.current !== editor) {
      targetsRef.current = new Map()
      targetsEditorRef.current = editor
    }
    if (!editor) return
    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (targetsEditorRef.current !== editor) return
      const mapped = new Map<string, ParagraphTarget>()
      for (const [id, target] of targetsRef.current) mapped.set(id, mapParagraphTarget(transaction.mapping, target))
      targetsRef.current = mapped
    }
    editor.on('transaction', onTransaction)
    return () => {
      editor.off('transaction', onTransaction)
    }
  }, [editor])

  const hasConflictRef = useRef(hasConflict)
  hasConflictRef.current = hasConflict

  const persist = useCallback(
    async (beforeSnapshot?: string): Promise<NoteEditResult> => {
      conflictSeenRef.current = false
      const saved = await save('replace', beforeSnapshot)
      return { status: saved ? 'saved' : conflictSeenRef.current ? 'conflict' : 'error' }
    },
    [save, conflictSeenRef],
  )

  const insertBelowSelection = useCallback(
    async (markdown: string, label: string, anchor?: ReadingAnchor): Promise<NoteEditResult> => {
      if (!editor || editor.isDestroyed || !enabled) return { status: 'unavailable' }
      if (hasConflictRef.current) return { status: 'conflict' }
      const placement = { selected: userPlacedRef.current || !editor.state.selection.empty, anchor }
      const beforeSnapshot = editor.getHTML()
      if (!applyInsertBelow(editor, placement, markdown, label, imageBaseUrl, pdfEntries)) {
        return { status: 'unavailable' }
      }
      return persist(beforeSnapshot)
    },
    [editor, enabled, imageBaseUrl, pdfEntries, persist],
  )

  const selectedParagraph = useCallback((): SelectedParagraph | null => {
    if (!editor || editor.isDestroyed) return null
    const selected = selectedParagraphAt(editor, imageBaseUrl)
    if (!selected) return null
    if (targetsEditorRef.current !== editor) {
      targetsRef.current = new Map()
      targetsEditorRef.current = editor
    }
    const target = newTargetId()
    targetsRef.current.set(target, { from: selected.from, to: selected.to, deleted: false })
    return { markdown: selected.markdown, target }
  }, [editor, imageBaseUrl])

  const replaceParagraph = useCallback(
    async (original: string, replacement: string, target?: string): Promise<NoteEditResult> => {
      if (!editor || editor.isDestroyed || !enabled) return { status: 'unavailable' }
      if (hasConflictRef.current) return { status: 'conflict' }
      const registered =
        target !== undefined && targetsEditorRef.current === editor ? targetsRef.current.get(target) : undefined
      if (!registered && !userPlacedRef.current) return { status: 'unlocated' }
      const beforeSnapshot = editor.getHTML()
      const applied = applyParagraphReplacement(editor, original, replacement, registered ?? null, imageBaseUrl)
      if (applied !== 'applied') return { status: applied }
      return persist(beforeSnapshot)
    },
    [editor, enabled, imageBaseUrl, persist],
  )

  return useMemo(
    () => ({ insertBelowSelection, selectedParagraph, replaceParagraph }),
    [insertBelowSelection, selectedParagraph, replaceParagraph],
  )
}
