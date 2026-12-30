import { useRef, useState, type DragEvent } from 'react'

interface DragLike {
  dataTransfer: Pick<DataTransfer, 'types' | 'dropEffect'> | null
  isDefaultPrevented: () => boolean
  preventDefault: () => void
}

/**
 * A drag that carries files from the operating system. In-page drags (outline chapter handles, links, images)
 * carry no `Files` type, and dnd-kit sorting uses pointer events, so neither reaches a file drop zone.
 */
export function isFileDrag(event: Pick<DragLike, 'dataTransfer'>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files')
}

/**
 * Page-level `dragover`/`drop` handler: a file dragged outside every drop zone is refused, so releasing it keeps
 * the page instead of letting the browser open the file. A drop zone that accepted the drag prevented the default
 * first, and its drop effect stays.
 */
export function refuseStrayFileDrop(event: DragLike): void {
  if (!isFileDrag(event) || event.isDefaultPrevented()) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'
}

/** Drop zone for files from the system: `isOver` while files hover it, `onFiles` with the dropped files and their target. */
export function useFileDropZone<T extends HTMLElement>(
  onFiles?: (files: File[], target: EventTarget | null) => void,
) {
  const [isOver, setIsOver] = useState(false)
  // dragenter/dragleave fire for every child element; the depth tells when the pointer really leaves the zone.
  const depth = useRef(0)
  const accepts = (event: DragEvent<T>) => onFiles !== undefined && isFileDrag(event)

  const dropProps = {
    onDragEnter: (event: DragEvent<T>) => {
      if (!accepts(event)) return
      event.preventDefault()
      depth.current += 1
      setIsOver(true)
    },
    onDragLeave: (event: DragEvent<T>) => {
      if (!accepts(event)) return
      depth.current = Math.max(0, depth.current - 1)
      if (depth.current === 0) setIsOver(false)
    },
    onDragOver: (event: DragEvent<T>) => {
      if (!accepts(event)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    },
    onDrop: (event: DragEvent<T>) => {
      if (!accepts(event)) return
      event.preventDefault()
      depth.current = 0
      setIsOver(false)
      onFiles?.(Array.from(event.dataTransfer.files), event.target)
    },
  }
  return { isOver, dropProps }
}
