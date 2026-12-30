import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { AuthImage } from './AuthImage'
import { Tooltip } from './ui/Tooltip'
import { computeCitationPreviewPosition } from './TiptapEditor/extensions/citationPreviewPosition'
import { dispatchVideoJump, frameImageSrc, type VideoReference } from '@/lib/videoCitations'
import { contentLanguage } from '@/lib/contentLanguage'
import { runtimeLanguage, useInterfaceLanguage } from '@/lib/interfaceLanguage'

interface VideoCitationPillProps {
  reference: VideoReference
  /** Task file base path used to load the referenced frame image for hover preview. */
  basePath?: string
  /** Explicit citations preview their referenced frame on hover; frame-image capsules sit under the image. */
  showPreview?: boolean
}

/**
 * Clickable time capsule for a video reference. Dispatches `video-jump` on activation and
 * optionally previews the referenced frame image on hover. Keyboard activation matches click.
 */
export function VideoCitationPill({ reference, basePath, showPreview = true }: VideoCitationPillProps): JSX.Element {
  const { t } = useTranslation()
  const interfaceLanguage = useInterfaceLanguage()
  const jumpLabel = t('Jump to {{label}} in video', { label: reference.label })
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewPosition, setPreviewPosition] = useState({ x: 0, y: 0 })
  const [cursorPoint, setCursorPoint] = useState<{ x: number; y: number } | null>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const hideTimeoutRef = useRef<ReturnType<typeof setTimeout>>()

  const previewSrc = basePath ? `${basePath}${frameImageSrc(reference.time)}` : ''
  const canPreview = showPreview && Boolean(previewSrc)

  const updatePreviewPosition = useCallback((x: number, y: number) => {
    const nextCursor = { x, y }
    setCursorPoint(nextCursor)
    setPreviewPosition(
      computeCitationPreviewPosition(
        nextCursor,
        { width: 240, height: 170 },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    )
  }, [])

  const handleClick = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
      dispatchVideoJump(reference)
    },
    [reference],
  )

  const handleMouseEnter = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      if (!canPreview) return
      if (hideTimeoutRef.current) clearTimeout(hideTimeoutRef.current)
      updatePreviewPosition(event.clientX, event.clientY)
      setPreviewOpen(true)
    },
    [canPreview, updatePreviewPosition],
  )

  const handleMouseMove = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      if (!canPreview) return
      updatePreviewPosition(event.clientX, event.clientY)
    },
    [canPreview, updatePreviewPosition],
  )

  const handleMouseLeave = useCallback(() => {
    if (!canPreview) return
    hideTimeoutRef.current = setTimeout(() => setPreviewOpen(false), 200)
  }, [canPreview])

  useEffect(() => {
    return () => {
      if (hideTimeoutRef.current) clearTimeout(hideTimeoutRef.current)
    }
  }, [])

  useEffect(() => {
    if (!previewOpen || !cursorPoint || !previewRef.current) return
    const rect = previewRef.current.getBoundingClientRect()
    setPreviewPosition(
      computeCitationPreviewPosition(
        cursorPoint,
        { width: rect.width || 240, height: rect.height || 170 },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    )
  }, [previewOpen, cursorPoint])

  const preview = previewOpen && canPreview && (
    <div
      ref={previewRef}
      className="citation-preview"
      style={{ top: `${previewPosition.y}px`, left: `${previewPosition.x}px` }}
      onMouseEnter={() => {
        if (hideTimeoutRef.current) clearTimeout(hideTimeoutRef.current)
      }}
      onMouseLeave={handleMouseLeave}
    >
      <AuthImage
        src={previewSrc}
        alt={`Video frame at ${reference.label}`}
        className="citation-preview-image"
        onError={(event) => {
          ;(event.target as HTMLElement).style.display = 'none'
        }}
      />
      <div className="citation-preview-label">{reference.label}</div>
    </div>
  )

  return (
    <>
      <Tooltip>
        <button
          {...interfaceLanguage}
          type="button"
          className="citation-pill video-citation-pill align-baseline"
          data-video-citation-pill=""
          data-video-time={reference.time}
          data-video-label={reference.label}
          data-video-file={reference.fileName || undefined}
          aria-label={jumpLabel}
          onClick={handleClick}
          onMouseEnter={handleMouseEnter}
          onMouseMove={handleMouseMove}
          onMouseLeave={handleMouseLeave}
        >
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M8 5.5v13l11-6.5-11-6.5Z" />
          </svg>
          <span {...runtimeLanguage(contentLanguage(reference.label))}>{reference.label}</span>
        </button>
      </Tooltip>
      {preview && typeof document !== 'undefined' && createPortal(preview, document.body)}
    </>
  )
}
