import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { NoteEditStatus, NoteWriteback } from '../../types/noteWriteback'
import { chatMarkdownToNoteMarkdown } from './noteWriteback'

export interface PendingEdit {
  /** Note markdown of the paragraph the suggestion was made for. */
  original: string
  /** Note markdown of the suggested replacement. */
  replacement: string
  /** Tracked location of that paragraph in the open editor, when the suggestion came from one. */
  target?: string
  /** True once the suggestion can no longer be applied as-is; the dialog then only closes. */
  stale: boolean
  /** Why the last accept did not apply. */
  message: string | null
}

/**
 * Chat-side flow of writing answers back into the note: insert an answer, review a rewrite
 * suggestion, and report each outcome. The note write itself is `noteWriteback`'s.
 */
export function useChatWriteback(noteWriteback: NoteWriteback | undefined, resetKey: string | null | undefined) {
  const { t } = useTranslation()
  const [notice, setNotice] = useState<string | null>(null)
  const [pending, setPending] = useState<PendingEdit | null>(null)
  const [accepting, setAccepting] = useState(false)
  const available = noteWriteback !== undefined

  useEffect(() => {
    setNotice(null)
    setPending(null)
  }, [resetKey, available])

  const describe = useCallback(
    (status: NoteEditStatus, savedText: string): string => {
      switch (status) {
        case 'saved':
          return savedText
        case 'conflict':
          return t(
            'The note has a version conflict. Choose Keep my version or Load the saved version in the editor, then try again.',
          )
        case 'error':
          return t('The change is in the note, but saving failed. Use Retry in the editor.')
        case 'changed':
          return t(
            'This paragraph changed since the suggestion was made, so nothing was replaced. Select it again and ask for a new rewrite.',
          )
        case 'unlocated':
          return t('Select this paragraph in the note, then apply the suggestion again.')
        case 'unavailable':
          return t("The note can't be edited right now.")
      }
    },
    [t],
  )

  const insertAnswer = useCallback(
    async (answer: string) => {
      if (!noteWriteback) return
      const result = await noteWriteback.insertBelowSelection(chatMarkdownToNoteMarkdown(answer), t('From Chat'))
      setNotice(describe(result.status, t('Inserted into the note and saved.')))
    },
    [noteWriteback, describe, t],
  )

  const openSuggestion = useCallback((original: string, answer: string, target?: string) => {
    setPending({ original, replacement: chatMarkdownToNoteMarkdown(answer), target, stale: false, message: null })
  }, [])

  const reject = useCallback(() => setPending(null), [])

  const accept = useCallback(async () => {
    if (!noteWriteback || !pending) return
    setAccepting(true)
    try {
      const { status } =
        pending.target !== undefined
          ? await noteWriteback.replaceParagraph(pending.original, pending.replacement, pending.target)
          : await noteWriteback.replaceParagraph(pending.original, pending.replacement)
      if (status === 'changed' || status === 'unlocated' || status === 'unavailable') {
        setPending({
          ...pending,
          stale: status === 'changed' || status === 'unlocated',
          message: describe(status, ''),
        })
        return
      }
      setPending(null)
      setNotice(describe(status, t('Edit applied and saved.')))
    } finally {
      setAccepting(false)
    }
  }, [noteWriteback, pending, describe, t])

  const noParagraphSelected = useCallback(() => setNotice(t('Select text inside a paragraph in the note first.')), [t])

  return {
    enabled: available,
    notice,
    pending: noteWriteback ? pending : null,
    accepting,
    insertAnswer,
    openSuggestion,
    accept,
    reject,
    noParagraphSelected,
  }
}
