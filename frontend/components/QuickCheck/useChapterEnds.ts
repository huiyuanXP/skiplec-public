import { useEffect, useState, type RefObject } from 'react'
import { CHAPTER_END_TAG, CHAPTER_INDEX_ATTRIBUTE, CHAPTER_KEY_ATTRIBUTE } from '@/lib/noteOverlay'

export interface ChapterEnd {
  element: HTMLElement
  key: string
  index: number
}

const readChapterEnds = (root: HTMLElement): ChapterEnd[] =>
  Array.from(root.querySelectorAll<HTMLElement>(CHAPTER_END_TAG), (element) => ({
    element,
    key: element.getAttribute(CHAPTER_KEY_ATTRIBUTE) ?? '',
    index: Number(element.getAttribute(CHAPTER_INDEX_ATTRIBUTE)),
  }))

const same = (a: ChapterEnd[], b: ChapterEnd[]) =>
  a.length === b.length &&
  a.every((end, i) => end.element === b[i].element && end.key === b[i].key && end.index === b[i].index)

/** The chapter-end containers the editor or the reader currently draws inside the note surface. */
export function useChapterEnds(scrollerRef: RefObject<HTMLElement | null>, enabled = true): ChapterEnd[] {
  const [ends, setEnds] = useState<ChapterEnd[]>([])
  useEffect(() => {
    if (!enabled) {
      setEnds([])
      return
    }
    const root = scrollerRef.current
    if (!root) return
    const update = () => {
      const next = readChapterEnds(root)
      setEnds((current) => (same(current, next) ? current : next))
    }
    update()
    const observer = new MutationObserver(update)
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [CHAPTER_KEY_ATTRIBUTE, CHAPTER_INDEX_ATTRIBUTE],
    })
    return () => observer.disconnect()
  }, [scrollerRef, enabled])
  return ends
}
