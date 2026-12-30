import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { QuickCheckCard } from './QuickCheckCard'
import { useQuickCheck } from './quickCheckContext'
import { useChapterEnds } from './useChapterEnds'

export interface QuickCheckLayerProps {
  /** The open note; quiz state comes from the note body's Quick Check context. */
  taskId: string
  scrollerRef: RefObject<HTMLElement | null>
}

/** Draws a Quick Check panel into the container at the end of every chapter while it is open. */
export function QuickCheckLayer({ taskId, scrollerRef }: QuickCheckLayerProps) {
  const quickCheck = useQuickCheck()
  const ends = useChapterEnds(scrollerRef)
  const saveRef = useRef(quickCheck?.save)
  useEffect(() => {
    saveRef.current = quickCheck?.save
  })
  const save = useCallback(() => (saveRef.current ? saveRef.current() : Promise.resolve(false)), [])
  if (!quickCheck) return null
  return ends.map((end) =>
    createPortal(
      <QuickCheckCard
        store={quickCheck.store}
        taskId={taskId}
        chapterKey={end.key}
        chapterIndex={end.index}
        chapterEnd={end.element}
        scrollerRef={scrollerRef}
        save={save}
      />,
      end.element,
      end.key,
    ),
  )
}
