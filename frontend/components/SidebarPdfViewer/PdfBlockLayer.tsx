import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { MutableRefObject } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Tooltip } from '@/components/ui/Tooltip'
import type { MineruLayoutBlock, MineruLayoutPage } from '../../services/api/types'
import {
  flashMineruBlockClick,
  getCurrentMineruBlockSelection,
  MINERU_BLOCK_SELECTED_CLASS,
  type MineruBlockEventSource,
} from '../../lib/mineruBlockEvents'

/** Pages on each side of the current page whose overlays stay mounted; long papers carry thousands of blocks. */
const PAGE_WINDOW = 6

interface PdfBlockLayerProps {
  pageElements: HTMLElement[]
  mineruPages: MineruLayoutPage[]
  /** 1-based page on screen. */
  currentPage: number
  onBlockHover?: (blockId: string | null, source: MineruBlockEventSource) => void
  onBlockClick?: (blockId: string, source: MineruBlockEventSource) => void
  /** Set after a drag pans the page so the click that ends the drag selects no block. */
  suppressClickRef: MutableRefObject<boolean>
}

function blockAtPoint(
  pageElement: HTMLElement,
  mineruPage: MineruLayoutPage,
  clientX: number,
  clientY: number,
): string | null {
  const rect = pageElement.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  const x = ((clientX - rect.left) / rect.width) * mineruPage.width
  const y = ((clientY - rect.top) / rect.height) * mineruPage.height
  let match: MineruLayoutBlock | null = null
  let matchArea = Number.POSITIVE_INFINITY
  for (const block of mineruPage.blocks) {
    const [x1, y1, x2, y2] = block.bbox
    if (x < x1 || x > x2 || y < y1 || y > y2) continue
    const area = (x2 - x1) * (y2 - y1)
    if (area < matchArea) {
      match = block
      matchArea = area
    }
  }
  return match?.id ?? null
}

function blockIdFromEvent(pageElement: HTMLElement, mineruPage: MineruLayoutPage, event: MouseEvent): string | null {
  const target = event.target
  if (target instanceof Element) {
    const box = target.closest<HTMLElement>('[data-mineru-block-id]')
    if (box) return box.dataset.mineruBlockId ?? null
  }
  return blockAtPoint(pageElement, mineruPage, event.clientX, event.clientY)
}

interface PdfPageBlocksProps {
  pageElement: HTMLElement
  mineruPage: MineruLayoutPage
  onBlockHover?: (blockId: string | null, source: MineruBlockEventSource) => void
  onBlockClick?: (blockId: string, source: MineruBlockEventSource) => void
  suppressClickRef: MutableRefObject<boolean>
}

function PdfPageBlocks({ pageElement, mineruPage, onBlockHover, onBlockClick, suppressClickRef }: PdfPageBlocksProps) {
  const { t } = useTranslation()
  const hoveredBlockRef = useRef<string | null>(null)
  const host = useMemo(() => {
    const element = document.createElement('div')
    element.className = 'pointer-events-none absolute inset-0 z-[1]'
    return element
  }, [])

  useLayoutEffect(() => {
    pageElement.appendChild(host)
    // PDFPageView redraws remove every child it does not own, so put the host back as soon as it disappears.
    const observer = new MutationObserver(() => {
      if (!pageElement.contains(host)) pageElement.appendChild(host)
    })
    observer.observe(pageElement, { childList: true })
    return () => {
      observer.disconnect()
      host.remove()
    }
  }, [host, pageElement])

  useEffect(() => {
    const selectedBlockId = getCurrentMineruBlockSelection()
    if (!selectedBlockId || !mineruPage.blocks.some((block) => block.id === selectedBlockId)) return
    // The block may render one frame after its page, so flash on the next frame.
    const animationFrame = requestAnimationFrame(() => flashMineruBlockClick(host, selectedBlockId))
    return () => cancelAnimationFrame(animationFrame)
  }, [host, mineruPage])

  useEffect(() => {
    const reportHover = (blockId: string | null) => {
      if (hoveredBlockRef.current === blockId) return
      hoveredBlockRef.current = blockId
      onBlockHover?.(blockId, 'pdf')
    }
    // The text layer sits above the block buttons, so pointer coordinates over the page pick the block.
    const handleMouseMove = (event: MouseEvent) => {
      reportHover(blockIdFromEvent(pageElement, mineruPage, event))
    }
    const handleMouseLeave = () => reportHover(null)
    const handleClick = (event: MouseEvent) => {
      if (suppressClickRef.current) {
        suppressClickRef.current = false
        return
      }
      const selection = window.getSelection()
      if (selection && selection.rangeCount > 0 && !selection.isCollapsed && selection.toString().length > 0) return
      if (event.target instanceof Element && event.target.closest('a')) return
      const blockId = blockIdFromEvent(pageElement, mineruPage, event)
      if (blockId) onBlockClick?.(blockId, 'pdf')
    }
    pageElement.addEventListener('mousemove', handleMouseMove)
    pageElement.addEventListener('mouseleave', handleMouseLeave)
    pageElement.addEventListener('click', handleClick)
    return () => {
      pageElement.removeEventListener('mousemove', handleMouseMove)
      pageElement.removeEventListener('mouseleave', handleMouseLeave)
      pageElement.removeEventListener('click', handleClick)
    }
  }, [mineruPage, onBlockClick, onBlockHover, pageElement, suppressClickRef])

  return createPortal(
    mineruPage.blocks.map((block) => {
      const [x1, y1, x2, y2] = block.bbox
      const left = (x1 / mineruPage.width) * 100
      const top = (y1 / mineruPage.height) * 100
      const width = ((x2 - x1) / mineruPage.width) * 100
      const height = ((y2 - y1) / mineruPage.height) * 100
      const isSelected = getCurrentMineruBlockSelection() === block.id
      return (
        <Tooltip key={block.id}>
          <button
            type="button"
            data-testid={`mineru-box-${block.id}`}
            data-mineru-block-id={block.id}
            aria-label={block.text || t('{{type}} block', { type: block.type })}
            className={`mineru-box pointer-events-auto absolute ${isSelected ? MINERU_BLOCK_SELECTED_CLASS : ''}`}
            style={{
              left: `${left}%`,
              top: `${top}%`,
              width: `${width}%`,
              height: `${height}%`,
            }}
          />
        </Tooltip>
      )
    }),
    host,
  )
}

export function PdfBlockLayer({
  pageElements,
  mineruPages,
  currentPage,
  onBlockHover,
  onBlockClick,
  suppressClickRef,
}: PdfBlockLayerProps) {
  const mineruPageByIndex = useMemo(() => new Map(mineruPages.map((page) => [page.pageIndex, page])), [mineruPages])
  const currentIndex = Math.max(currentPage - 1, 0)
  const firstIndex = Math.max(currentIndex - PAGE_WINDOW, 0)
  const lastIndex = Math.min(currentIndex + PAGE_WINDOW, pageElements.length - 1)
  const visiblePages: Array<{ pageIndex: number; pageElement: HTMLElement; mineruPage: MineruLayoutPage }> = []
  for (let pageIndex = firstIndex; pageIndex <= lastIndex; pageIndex += 1) {
    const pageElement = pageElements[pageIndex]
    const mineruPage = mineruPageByIndex.get(pageIndex)
    if (pageElement && mineruPage) visiblePages.push({ pageIndex, pageElement, mineruPage })
  }
  return (
    <>
      {visiblePages.map(({ pageIndex, pageElement, mineruPage }) => (
        <PdfPageBlocks
          key={pageIndex}
          pageElement={pageElement}
          mineruPage={mineruPage}
          onBlockHover={onBlockHover}
          onBlockClick={onBlockClick}
          suppressClickRef={suppressClickRef}
        />
      ))}
    </>
  )
}
