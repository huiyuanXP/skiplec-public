import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TiptapEditorRef } from '../../components/TiptapEditor'

interface OpenNoteDraftOptions {
  selectedNoteId: string | null
  editorRef: { current: TiptapEditorRef | null }
}

/**
 * Saves the open note's draft before an action that depends on it, keeping editor input
 * locked until the save and the action settle.
 */
export function useOpenNoteDraft({ selectedNoteId, editorRef }: OpenNoteDraftOptions) {
  const { t } = useTranslation()
  const [locks, setLocks] = useState(0)
  const selectedNoteIdRef = useRef(selectedNoteId)
  selectedNoteIdRef.current = selectedNoteId
  const tRef = useRef(t)
  tRef.current = t

  const withSavedDraft = useCallback(
    async <T,>(targets: string[] | 'open', action: () => Promise<T>): Promise<T> => {
      const openId = selectedNoteIdRef.current
      const affectsOpen = targets === 'open' ? openId !== null : openId !== null && targets.includes(openId)
      const editor = editorRef.current
      if (!affectsOpen || !editor) return action()

      setLocks((count) => count + 1)
      try {
        if (!(await editor.save())) {
          throw new Error(tRef.current('Could not save the open note. Save it, then try again.'))
        }
        return await action()
      } finally {
        setLocks((count) => count - 1)
      }
    },
    [editorRef],
  )

  return { locked: locks > 0, withSavedDraft }
}
