/** Outcome of writing Chat content into the open note. */
export type NoteEditStatus =
  /** The edit is in the note body and the versioned save accepted it. */
  | 'saved'
  /** The versioned save met a newer server version; the editor's conflict banner offers the resolution. */
  | 'conflict'
  /** The edit is in the body but the save failed; the editor's save status offers a retry. */
  | 'error'
  /** The paragraph to replace no longer matches what the suggestion was made for; the body is unchanged. */
  | 'changed'
  /** No tracked location or placed selection identifies the paragraph to replace; the body is unchanged. */
  | 'unlocated'
  /** No editable note is open or the edit could not be applied; the body is unchanged. */
  | 'unavailable'

export interface NoteEditResult {
  status: NoteEditStatus
}

/** The text paragraph around the selection and the handle that follows it through later edits. */
export interface SelectedParagraph {
  /** Note markdown of the paragraph holding the selection. */
  markdown: string
  /** Follows this paragraph through later edits; valid while this editor is open. */
  target: string
}

/** Where the reader is when nothing is selected in the note: slide page and/or video moment. */
export interface ReadingAnchor {
  page?: number
  hash?: string
  time?: number
}

/**
 * What Chat can do to the open note. The implementation applies each edit as one editor
 * transaction and persists it through the editor's versioned save, so every write shares one path.
 */
export interface NoteWriteback {
  /** Insert note-markdown below the paragraph at the selection (reading position, then note end, as fallbacks). */
  insertBelowSelection(markdown: string, label: string): Promise<NoteEditResult>
  /** The paragraph holding the selection with its target, or null when no paragraph is selected. */
  selectedParagraph(): SelectedParagraph | null
  /** Replace the paragraph at `target` (or the selected paragraph when no tracked target applies), only while it is still unchanged. */
  replaceParagraph(original: string, replacement: string, target?: string): Promise<NoteEditResult>
}
