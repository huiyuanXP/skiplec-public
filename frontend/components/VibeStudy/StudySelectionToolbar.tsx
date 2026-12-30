import { useMemo, type RefObject } from 'react'
import { ReadingSelectionToolbar } from '@/components/ReadingSelectionToolbar'
import { useReadingSelection } from '@/hooks/useReadingSelection'
import { useToolbarPreferences } from '@/hooks/useToolbarPreferences'
import type { ReadingActionCommands, ReadingActionId } from '@/lib/actions/types'
import { studyPassageFromRange, type StudyPassage } from '../../pages/HtmlNotes/renderedText'

interface Props {
  root?: RefObject<HTMLElement | null>
  iframe?: RefObject<HTMLIFrameElement | null>
  /** Only a selection inside one matching body can create a child of that answer. */
  selector?: string
  onAsk: (passage: StudyPassage, owner: HTMLElement) => void
  enabled?: boolean
}

/** Vibe Study answer selections use the shared floating toolbar with only the Ask Vibe action. */
export function StudySelectionToolbar({ root, iframe, selector, onAsk, enabled = true }: Props) {
  const { selection, clearSelection } = useReadingSelection({ root, iframe, selector, enabled })
  const { preferences } = useToolbarPreferences()
  const capabilities = useMemo(() => new Set<ReadingActionId>(['ask-vibe']), [])
  const commands = useMemo<ReadingActionCommands>(
    () => ({
      askVibe: () => {
        if (!selection) return
        const passage = studyPassageFromRange(selection.surface, selection.range)
        selection.ownerDocument.getSelection()?.removeAllRanges()
        clearSelection()
        if (passage.text) onAsk(passage, selection.surface)
      },
    }),
    [clearSelection, onAsk, selection],
  )
  return (
    <ReadingSelectionToolbar
      selection={selection}
      panel="note"
      capabilities={capabilities}
      commands={commands}
      preferences={preferences}
      onDismiss={clearSelection}
    />
  )
}
