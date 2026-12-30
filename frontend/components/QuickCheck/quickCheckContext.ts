import { createContext, useContext } from 'react'
import type { QuickCheckStore } from './quickCheckStore'

export interface QuickCheckContextValue {
  store: QuickCheckStore
  /** Saves unsaved editor changes before questions are written; false when the save failed. */
  save: () => Promise<boolean>
  /** Opens one chapter's quiz from the outline, closing any other open chapter. */
  openChapter: (chapterKey: string) => void
  /** Returns keyboard focus to the note body after a quiz panel closes. */
  focusNote: () => void
}

export const QuickCheckContext = createContext<QuickCheckContextValue | undefined>(undefined)

export function useQuickCheck(): QuickCheckContextValue | undefined {
  return useContext(QuickCheckContext)
}
