import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { PdfFigureCropper, PdfFigurePageSize } from '../lib/pdfFigureCropper'
import { failedImageReplacementAttributes, type ImagePreviewTriggerProps } from '../lib/imagePreviewTrigger'
import { AuthImage } from './AuthImage'
import { contentLabel } from '@/lib/contentLabel'
import { useInterfaceLanguage } from '../lib/interfaceLanguage'

export interface PdfFigureImageProps {
  cropper: PdfFigureCropper
  pageIndex: number
  bbox: [number, number, number, number]
  pageSize?: PdfFigurePageSize
  blockId?: string
  alt?: string
  className?: string
  fallbackSrc?: string
  onClick?: (event: MouseEvent<HTMLImageElement>) => void
  onError?: () => void
  onLoadSrc?: (src: string) => void
  triggerProps?: Omit<ImagePreviewTriggerProps, 'onClick'>
}

function getUsableFallbackSrc(fallbackSrc?: string): string | undefined {
  const trimmed = fallbackSrc?.trim()
  if (!trimmed || trimmed.startsWith('#')) return undefined
  return trimmed
}

export function PdfFigureImage({
  cropper,
  pageIndex,
  bbox,
  pageSize,
  blockId,
  alt,
  className,
  fallbackSrc,
  onClick,
  onError,
  onLoadSrc,
  triggerProps,
}: PdfFigureImageProps): JSX.Element | null {
  const { t } = useTranslation()
  const interfaceLanguage = useInterfaceLanguage()
  const [x1, y1, x2, y2] = bbox
  const pageWidth = pageSize?.width
  const pageHeight = pageSize?.height
  const usableFallbackSrc = getUsableFallbackSrc(fallbackSrc)

  const [shouldLoad, setShouldLoad] = useState(() => typeof IntersectionObserver === 'undefined')
  const [croppedSrc, setCroppedSrc] = useState<string | null>(null)
  const [cropFailed, setCropFailed] = useState(false)
  const [fallbackFailed, setFallbackFailed] = useState(false)

  const placeholderRef = useRef<HTMLDivElement>(null)
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  const onLoadSrcRef = useRef(onLoadSrc)
  onLoadSrcRef.current = onLoadSrc

  useEffect(() => {
    setCroppedSrc(null)
    setCropFailed(false)
    setFallbackFailed(false)

    if (typeof IntersectionObserver === 'undefined') {
      setShouldLoad(true)
      return
    }

    setShouldLoad(false)
    const element = placeholderRef.current
    if (!element) {
      setShouldLoad(true)
      return
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setShouldLoad(true)
          observer.disconnect()
        }
      },
      { rootMargin: '250px' },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [cropper, pageIndex, x1, y1, x2, y2, pageWidth, pageHeight])

  useEffect(() => {
    if (!shouldLoad) return
    let cancelled = false

    const resolvedPageSize =
      pageWidth !== undefined && pageHeight !== undefined
        ? { width: pageWidth, height: pageHeight }
        : undefined

    void cropper
      .cropFigure({
        pageIndex,
        bbox: [x1, y1, x2, y2],
        pageSize: resolvedPageSize,
      })
      .then((src) => {
        if (cancelled) return
        setCroppedSrc(src)
        setCropFailed(false)
        onLoadSrcRef.current?.(src)
      })
      .catch(() => {
        if (cancelled) return
        setCroppedSrc(null)
        setCropFailed(true)
        if (!usableFallbackSrc) onErrorRef.current?.()
      })

    return () => {
      cancelled = true
    }
  }, [shouldLoad, cropper, pageIndex, x1, y1, x2, y2, pageWidth, pageHeight, usableFallbackSrc])

  const failureAlert = (
    <span
      {...interfaceLanguage}
      role="alert"
      {...failedImageReplacementAttributes({
        src: usableFallbackSrc,
        alt,
        blockId,
        cropPage: pageIndex,
        cropBbox: `${x1},${y1},${x2},${y2}`,
      })}
      className="my-4 block select-none rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
    >
      {t('Failed to load image')}
      {alt?.trim() && (
        <span {...contentLabel(alt)} className="mt-1 block text-xs opacity-80">
          {alt}
        </span>
      )}
    </span>
  )

  if (croppedSrc) {
    return (
      <img
        src={croppedSrc}
        alt={alt ?? ''}
        className={className}
        data-mineru-block-id={blockId}
        data-pdf-crop-page={String(pageIndex)}
        data-pdf-crop-bbox={`${x1},${y1},${x2},${y2}`}
        {...triggerProps}
        onClick={onClick}
        onError={() => {
          setCroppedSrc(null)
          setCropFailed(true)
          if (!usableFallbackSrc) onErrorRef.current?.()
        }}
      />
    )
  }

  if (cropFailed) {
    if (usableFallbackSrc && !fallbackFailed) {
      return (
        <AuthImage
          src={usableFallbackSrc}
          alt={alt}
          className={className}
          loading="lazy"
          data-mineru-block-id={blockId}
          {...triggerProps}
          onClick={onClick}
          onError={() => {
            setFallbackFailed(true)
            onErrorRef.current?.()
          }}
          onAuthError={() => {
            setFallbackFailed(true)
            onErrorRef.current?.()
          }}
        />
      )
    }
    return failureAlert
  }

  const bboxWidth = x2 - x1
  const bboxHeight = y2 - y1
  const aspectRatio = bboxWidth > 0 && bboxHeight > 0 ? `${bboxWidth} / ${bboxHeight}` : undefined

  return (
    <div
      ref={placeholderRef}
      {...interfaceLanguage}
      data-pdf-figure-placeholder="true"
      aria-label={alt ? `Loading ${alt}` : 'Loading figure'}
      className="my-4 w-full animate-pulse rounded-lg bg-foreground/[0.06]"
      style={aspectRatio ? { aspectRatio } : { minHeight: '6rem' }}
    />
  )
}
