import { ContentText } from '@/components/ContentText'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowDown,
  ArrowUp,
  FileText,
  ImageIcon,
  LocateFixed,
  Maximize2,
  NotebookPen,
  Pin,
  PinOff,
  Tag,
  Trash2,
  X,
} from 'lucide-react'
import DOMPurify from 'dompurify'
import { controlButton, controlField, controlIconButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { AuthImage } from '../../components/AuthImage'
import { ImagePreviewDialog, type ImagePreviewSource } from '../../components/ImagePreviewDialog'
import {
  applyImagePreviewTrigger,
  clearImageLoadFailure,
  hasImageFailed,
  imagePreviewLabel,
  removeImagePreviewTrigger,
  showImageLoadFailure,
} from '../../lib/imagePreviewTrigger'
import { PdfFigureImage } from '../../components/PdfFigureImage'
import type { PdfFigureCropper, PdfFigurePageSize } from '../../lib/pdfFigureCropper'
import { API_BASE_URL, authFetch } from '../../services/api'
import type { MineruLayoutBlock } from '../../services/api/types'
import type {
  PaperReaderArtifactItem,
  PaperReaderBoardItem,
  PaperReaderHandoffCard,
  PaperReaderOutlineItem,
  PaperReaderSelectionAnnotation,
} from '../../lib/paperReaderLensWorkspace'
import { parsePaperReaderHandoffTags } from '../../lib/paperReaderLensWorkspace'
import { mergeLensText } from '../../lib/paperReaderLensMerge'
import { isAnnotationPositionLost } from '../../lib/paperReaderAnnotationsExport'
import type { HighlightColor } from '../../lib/highlightColors'
import { contentLabel } from '@/lib/contentLabel'

export type PaperReaderLensView = 'outline' | 'figures' | 'notes' | 'board'

interface PaperReaderLensPanelProps {
  view: PaperReaderLensView
  outlineItems: PaperReaderOutlineItem[]
  artifacts: PaperReaderArtifactItem[]
  blocks: MineruLayoutBlock[]
  notes: Record<string, string>
  annotations: PaperReaderSelectionAnnotation[]
  /** Annotations whose anchor no longer matches the open paper's text. */
  lostAnnotationIds?: ReadonlySet<string>
  onRemoveAnnotation?: (annotationId: string) => void
  boardItems: PaperReaderBoardItem[]
  handoffCard: PaperReaderHandoffCard
  baseImagePath: string
  pdfFigureCropper?: PdfFigureCropper | null
  mineruPageSizes?: Record<number, PdfFigurePageSize>
  pdfPending?: boolean
  onJumpToBlock: (blockId: string) => void
  onSaveNote: (blockId: string, text: string) => void
  onAddToBoard: (blockId: string, noteText?: string) => void
  onRemoveFromBoard: (itemId: string) => void
  onPreviewImage?: (image: ImagePreviewSource) => void
  dismissOverlaySignal?: number
  onMoveBoardItem: (itemId: string, direction: -1 | 1) => void
  onUpdateHandoffCard: (card: PaperReaderHandoffCard) => void
}

/** Marks an annotation whose text can no longer be found in the paper. */
export function PositionLostLabel(): JSX.Element {
  const { t } = useTranslation()
  return (
    <span className="inline-flex shrink-0 items-center rounded-md bg-card px-1.5 py-0.5 text-[11px] font-medium text-foreground/80 ring-1 ring-inset ring-foreground/15">
      {t('Position lost')}
    </span>
  )
}

function AnnotationDeleteButton({
  label,
  onRemove,
}: {
  label: string
  onRemove: () => void
}): JSX.Element {
  return (
    <Tooltip>
      <button
        type="button"
        onClick={onRemove}
        className={cn(controlButton, 'h-7 px-2 text-xs hover:text-destructive')}
        aria-label={label}
      >
        <Trash2 />
      </button>
    </Tooltip>
  )
}

function blockLabel(block: MineruLayoutBlock, fallback: string): string {
  return block.text.replace(/\s+/g, ' ').trim().slice(0, 80) || fallback
}

function noteBlocks(blocks: MineruLayoutBlock[], notes: Record<string, string>): MineruLayoutBlock[] {
  return blocks.filter((block) => Boolean(notes[block.id]?.trim()))
}

function isTrustedSelectionImageSource(url: string): boolean {
  try {
    const sourceOrigin = new URL(url).origin
    const apiOrigin = new URL(API_BASE_URL, window.location.origin).origin
    return sourceOrigin !== window.location.origin && sourceOrigin === apiOrigin
  } catch {
    return false
  }
}

function parsePdfCropAttributes(
  image: HTMLImageElement,
): { pageIndex: number; bbox: [number, number, number, number] } | null {
  const pageAttr = image.getAttribute('data-pdf-crop-page')
  const bboxAttr = image.getAttribute('data-pdf-crop-bbox')
  if (pageAttr === null || !bboxAttr) return null
  const pageIndex = Number(pageAttr)
  const coords = bboxAttr.split(',').map((part) => Number(part.trim()))
  if (
    !Number.isInteger(pageIndex) ||
    pageIndex < 0 ||
    coords.length !== 4 ||
    !coords.every((coord) => Number.isFinite(coord)) ||
    coords[2] <= coords[0] ||
    coords[3] <= coords[1]
  ) {
    return null
  }
  return {
    pageIndex,
    bbox: [coords[0], coords[1], coords[2], coords[3]],
  }
}

function AuthenticatedSelectionHtml({
  html,
  className,
  pdfFigureCropper,
  mineruPageSizes,
  pdfPending = false,
  onPreviewImage,
}: {
  html: string
  className: string
  pdfFigureCropper?: PdfFigureCropper | null
  mineruPageSizes?: Record<number, PdfFigurePageSize>
  pdfPending?: boolean
  onPreviewImage?: (image: ImagePreviewSource) => void
}): JSX.Element {
  const { t } = useTranslation()
  const containerRef = useRef<HTMLDivElement>(null)
  const sanitizedHtml = useMemo(() => DOMPurify.sanitize(html), [html])

  useEffect(() => {
    const root = containerRef.current
    if (!root) return undefined
    const controllers: AbortController[] = []
    const objectUrls: string[] = []
    const pendingImages = new Set<HTMLImageElement>()
    const failureMessage = t('Failed to load image')
    let disposed = false

    const openPreview = (opener: HTMLElement): void => {
      if (!onPreviewImage || !(opener instanceof HTMLImageElement)) return
      const src = opener.currentSrc || opener.src
      if (!src) return
      const sourceUrl = opener.dataset.imagePreviewSource || undefined
      onPreviewImage({
        src,
        alt: opener.alt || undefined,
        blockId: opener.closest<HTMLElement>('[data-mineru-block-id]')?.dataset.mineruBlockId ?? null,
        opener,
        sourceUrl,
      })
    }

    const markPreviewable = (image: HTMLImageElement): void => {
      if (!onPreviewImage) {
        removeImagePreviewTrigger(image)
        image.classList.remove('cursor-zoom-in')
        return
      }
      applyImagePreviewTrigger(image, imagePreviewLabel(image.alt || undefined, t), openPreview)
      image.classList.add('cursor-zoom-in')
    }

    const failImage = (image: HTMLImageElement): void => {
      removeImagePreviewTrigger(image)
      image.classList.remove('cursor-zoom-in')
      const alert = showImageLoadFailure(image, failureMessage)
      alert.className = 'mt-1 block text-xs text-destructive'
    }

    const handleLoad = (event: Event): void => {
      const target = event.target
      if (disposed || !(target instanceof HTMLImageElement)) return
      clearImageLoadFailure(target)
      markPreviewable(target)
    }

    const handleError = (event: Event): void => {
      const target = event.target
      if (disposed || !(target instanceof HTMLImageElement)) return
      if (pendingImages.has(target)) return
      failImage(target)
    }

    const loadOriginal = (image: HTMLImageElement): void => {
      const canonicalSrc = image.dataset.imagePreviewSource || image.getAttribute('src')?.trim()
      if (!canonicalSrc) {
        failImage(image)
        return
      }
      if (!isTrustedSelectionImageSource(canonicalSrc)) {
        if (hasImageFailed(image)) failImage(image)
        return
      }
      const controller = new AbortController()
      controllers.push(controller)
      pendingImages.add(image)

      void authFetch(canonicalSrc, { signal: controller.signal })
        .then((response) => {
          if (!response.headers.get('Content-Type')?.startsWith('image/')) {
            throw new Error('Authenticated selection image failed to load')
          }
          return response.blob()
        })
        .then((blob) => {
          pendingImages.delete(image)
          if (disposed) return
          if (typeof URL.createObjectURL !== 'function') return
          clearImageLoadFailure(image)
          markPreviewable(image)
          const objectUrl = URL.createObjectURL(blob)
          objectUrls.push(objectUrl)
          image.src = objectUrl
        })
        .catch(() => {
          pendingImages.delete(image)
          if (disposed) return
          if (image.naturalWidth > 0) {
            clearImageLoadFailure(image)
            markPreviewable(image)
            return
          }
          failImage(image)
        })
    }

    root.addEventListener('load', handleLoad, true)
    root.addEventListener('error', handleError, true)

    root.querySelectorAll<HTMLImageElement>('img').forEach((image) => {
      const canonicalSource = image.dataset.imagePreviewSource || image.getAttribute('src')?.trim()
      if (canonicalSource && !image.dataset.imagePreviewSource) {
        image.dataset.imagePreviewSource = canonicalSource
      }
      markPreviewable(image)
      const cropAttrs = parsePdfCropAttributes(image)
      if (cropAttrs && pdfFigureCropper) {
        pendingImages.add(image)
        void pdfFigureCropper
          .cropFigure({
            pageIndex: cropAttrs.pageIndex,
            bbox: cropAttrs.bbox,
            pageSize: mineruPageSizes?.[cropAttrs.pageIndex],
          })
          .then((croppedSrc) => {
            pendingImages.delete(image)
            if (disposed) return
            clearImageLoadFailure(image)
            markPreviewable(image)
            image.src = croppedSrc
          })
          .catch(() => {
            pendingImages.delete(image)
            if (disposed) return
            loadOriginal(image)
          })
        return
      }
      if (cropAttrs && pdfPending) {
        pendingImages.add(image)
        return
      }
      loadOriginal(image)
    })

    return () => {
      disposed = true
      root.removeEventListener('load', handleLoad, true)
      root.removeEventListener('error', handleError, true)
      controllers.forEach((controller) => controller.abort())
      if (typeof URL.revokeObjectURL === 'function') {
        objectUrls.forEach((objectUrl) => URL.revokeObjectURL(objectUrl))
      }
    }
  }, [mineruPageSizes, onPreviewImage, pdfFigureCropper, pdfPending, sanitizedHtml, t])

  return (
    <div
      {...contentLabel(html)}
      role="presentation"
      ref={containerRef}
      data-paper-lens-image-root="true"
      className={className}
      onClick={(event) => {
        if (onPreviewImage && event.target instanceof HTMLImageElement) {
          event.preventDefault()
          event.stopPropagation()
          const image = event.target
          if (image.getAttribute('role') !== 'button') return
          const src = image.currentSrc || image.src
          if (!src) return
          onPreviewImage({
            src,
            alt: image.alt || undefined,
            blockId: image.closest<HTMLElement>('[data-mineru-block-id]')?.dataset.mineruBlockId ?? null,
            opener: image,
            sourceUrl: image.dataset.imagePreviewSource || undefined,
          })
        }
      }}
      dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
    />
  )
}

function resolvePaperReaderImageSrc(imagePath: string | undefined, baseImagePath: string): string | undefined {
  if (!imagePath) return undefined
  if (/^(https?:)?\/\//.test(imagePath) || imagePath.startsWith('data:') || imagePath.startsWith('blob:')) {
    return imagePath
  }
  const basePath = baseImagePath.endsWith('/') ? baseImagePath : `${baseImagePath}/`
  try {
    return new URL(imagePath, new URL(basePath, window.location.origin)).toString()
  } catch {
    return `${basePath}${imagePath.replace(/^\.?\//, '')}`
  }
}

function PaperReaderArtifactPreview({
  artifact,
  title,
  baseImagePath,
  pdfFigureCropper,
  mineruPageSizes,
  onPreview,
}: {
  artifact: PaperReaderArtifactItem
  title: string
  baseImagePath: string
  pdfFigureCropper?: PdfFigureCropper | null
  mineruPageSizes?: Record<number, PdfFigurePageSize>
  onPreview: (image: ImagePreviewSource) => void
}): JSX.Element {
  const { t } = useTranslation()
  const [imageFailed, setImageFailed] = useState(false)
  const [croppedSrc, setCroppedSrc] = useState<string | null>(null)
  const imageSrc = resolvePaperReaderImageSrc(artifact.imagePath, baseImagePath)
  const fallbackText = artifact.text || title
  const previewLabel = t('Preview {{title}}', { title })

  useEffect(() => {
    setImageFailed(false)
    setCroppedSrc(null)
  }, [artifact.id, imageSrc, pdfFigureCropper])

  if ((artifact.kind === 'figure' || Boolean(artifact.imagePath)) && pdfFigureCropper && artifact.bbox && !imageFailed) {
    const previewSrc = croppedSrc || imageSrc
    return (
      <button
        type="button"
        data-image-preview-block={artifact.id}
        onClick={(event) => {
          if (previewSrc) {
            onPreview({
              src: previewSrc,
              alt: title,
              blockId: artifact.id,
              opener: event.currentTarget,
              sourceUrl: imageSrc,
            })
          }
        }}
        className="block w-full cursor-zoom-in rounded-md border border-border bg-card transition-colors hover:border-foreground/40"
        aria-label={previewLabel}
      >
        <PdfFigureImage
          cropper={pdfFigureCropper}
          pageIndex={artifact.pageIndex}
          bbox={artifact.bbox}
          pageSize={mineruPageSizes?.[artifact.pageIndex]}
          blockId={artifact.id}
          alt={title}
          className="max-h-36 w-full rounded object-contain"
          fallbackSrc={imageSrc}
          onLoadSrc={setCroppedSrc}
          onError={() => setImageFailed(true)}
        />
      </button>
    )
  }

  if (imageSrc && !imageFailed) {
    return (
      <button
        type="button"
        data-image-preview-block={artifact.id}
        onClick={(event) =>
          onPreview({
            src: imageSrc,
            alt: title,
            blockId: artifact.id,
            opener: event.currentTarget,
            sourceUrl: imageSrc,
          })
        }
        className="block w-full cursor-zoom-in rounded-md border border-border bg-card transition-colors hover:border-foreground/40"
        aria-label={previewLabel}
      >
        <AuthImage
          src={imageSrc}
          alt={title}
          className="max-h-36 w-full rounded object-contain"
          loading="lazy"
          onError={() => setImageFailed(true)}
          onAuthError={() => setImageFailed(true)}
        />
      </button>
    )
  }

  if (imageFailed) {
    return (
      <p
        role="alert"
        className="rounded-md border border-destructive/30 bg-destructive/5 px-2 py-3 text-xs text-destructive"
      >
        {t('Failed to load image')}
        {fallbackText.trim() && (
          <span {...contentLabel(fallbackText)} className="mt-1 block text-muted-foreground">
            <ContentText text={fallbackText} />
          </span>
        )}
      </p>
    )
  }

  return (
    <div className="rounded-md border border-border bg-card px-2 py-3 text-xs text-muted-foreground">
      <p {...contentLabel(fallbackText)} className="line-clamp-4 whitespace-pre-wrap">
        <ContentText text={fallbackText} />
      </p>
    </div>
  )
}

function PaperReaderNoteEditor({
  block,
  note,
  onSaveNote,
}: {
  block: MineruLayoutBlock
  note: string
  onSaveNote: (blockId: string, text: string) => void
}): JSX.Element {
  const { t } = useTranslation()
  const [draft, setDraft] = useState(note)
  const previousNoteRef = useRef(note)

  useEffect(() => {
    const previousNote = previousNoteRef.current
    previousNoteRef.current = note
    setDraft((current) => mergeLensText(previousNote, current, note))
  }, [note])

  const rows = draft.split('\n').reduce((total, line) => total + Math.max(1, Math.ceil(line.length / 72)), 0)
  const label = t('Edit note for {{label}}', {
    label: blockLabel(block, t('Block on page {{page}}', { page: block.pageIndex + 1 })),
  })

  return (
    <textarea
      {...contentLabel(draft)}
      name={`lens-note-${block.id}`}
      aria-label={label}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={(event) => onSaveNote(block.id, event.currentTarget.value)}
      rows={Math.min(Math.max(rows, 1), 3)}
      className={cn(controlField, 'resize-y py-2 text-xs')}
    />
  )
}

export function PaperReaderLensPanel({
  view,
  outlineItems,
  artifacts,
  blocks,
  notes,
  annotations,
  lostAnnotationIds,
  onRemoveAnnotation,
  boardItems,
  handoffCard,
  baseImagePath,
  pdfFigureCropper,
  mineruPageSizes,
  pdfPending,
  onJumpToBlock,
  onSaveNote,
  onAddToBoard,
  onRemoveFromBoard,
  onMoveBoardItem,
  onUpdateHandoffCard,
  onPreviewImage,
  dismissOverlaySignal,
}: PaperReaderLensPanelProps): JSX.Element {
  const { t } = useTranslation()
  const persistedTagText = useMemo(() => handoffCard.tags.join(', '), [handoffCard.tags])
  const [tagDraft, setTagDraft] = useState(persistedTagText)
  const [previewImage, setPreviewImage] = useState<ImagePreviewSource | null>(null)
  const openPreview = onPreviewImage ?? setPreviewImage
  const [maximizedNote, setMaximizedNote] = useState<{
    block?: MineruLayoutBlock
    html?: string
    noteText: string
    color?: HighlightColor
  } | null>(null)

  useEffect(() => {
    const draftTagText = parsePaperReaderHandoffTags(tagDraft).join(', ')
    if (persistedTagText !== draftTagText) setTagDraft(persistedTagText)
  }, [persistedTagText, tagDraft])

  useEffect(() => {
    if (dismissOverlaySignal === undefined) return
    setMaximizedNote(null)
  }, [dismissOverlaySignal])

  const artifactTitle = (artifact: PaperReaderArtifactItem): string => {
    const kind = artifact.kind === 'table' ? 'Table' : 'Figure'
    if (artifact.title === `${kind} on page ${artifact.pageIndex + 1}`) {
      return t(kind === 'Table' ? 'Table on page {{page}}' : 'Figure on page {{page}}', {
        page: artifact.pageIndex + 1,
      })
    }
    return artifact.title
  }

  const pinnedItemsForBlock = (blockId: string | undefined): PaperReaderBoardItem[] =>
    blockId ? boardItems.filter((item) => item.blockId === blockId) : []

  if (view === 'outline') {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-3" data-testid="paper-reader-outline-panel">
        {outlineItems.length === 0 ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">{t('No outline detected.')}</p>
        ) : (
          <div className="space-y-1">
            {outlineItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onJumpToBlock(item.id)}
                className={`flex w-full items-start gap-2 rounded-md px-2 py-2 text-left text-xs transition-colors hover:bg-foreground/[0.06] hover:text-foreground ${
                  item.level === 2 ? 'pl-6 text-muted-foreground' : 'text-foreground'
                }`}
              >
                <FileText className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 flex-1">
                  <span {...contentLabel(item.title)} className="line-clamp-2">
                    {item.title}
                  </span>
                  <span className="mt-1 block text-[11px] text-muted-foreground">
                    {t('p. {{page}}', { page: item.pageIndex + 1 })}
                  </span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    )
  }

  if (view === 'figures') {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-3" data-testid="paper-reader-figures-panel">
        {artifacts.length === 0 ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">{t('No figures or tables detected.')}</p>
        ) : (
          <div className="space-y-3">
            {artifacts.map((artifact) => {
              const title = artifactTitle(artifact)
              const pinnedItems = pinnedItemsForBlock(artifact.id)
              return (
                <div key={artifact.id} className="rounded-md border border-border bg-card p-2">
                  <button
                    type="button"
                    onClick={() => onJumpToBlock(artifact.id)}
                    className="mb-2 flex w-full items-start gap-2 rounded-md text-left text-xs text-foreground transition-colors hover:bg-foreground/[0.06]"
                    aria-label={t('Locate {{title}}', { title })}
                  >
                    <ImageIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span {...contentLabel(title)} className="line-clamp-2">
                        {title}
                      </span>
                      <span className="mt-1 block text-[11px] text-muted-foreground">
                        {t(artifact.kind === 'table' ? 'Table' : 'Figure')} ·{' '}
                        {t('p. {{page}}', { page: artifact.pageIndex + 1 })}
                      </span>
                    </span>
                  </button>
                  <PaperReaderArtifactPreview
                    artifact={artifact}
                    title={title}
                    baseImagePath={baseImagePath}
                    pdfFigureCropper={pdfFigureCropper}
                    mineruPageSizes={mineruPageSizes}
                    onPreview={openPreview}
                  />
                  <div className="mt-2 flex gap-2">
                    {pinnedItems.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => pinnedItems.forEach((item) => onRemoveFromBoard(item.id))}
                        className={cn(controlButton, 'h-7 text-xs')}
                      >
                        <PinOff />
                        {t('Unpin from paper')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onAddToBoard(artifact.id)}
                        className={cn(controlButton, 'h-7 text-xs')}
                      >
                        <Pin />
                        {t('Pin')}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onJumpToBlock(artifact.id)}
                      className={cn(controlButton, 'h-7 text-xs')}
                    >
                      {t('Locate')}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {!onPreviewImage && <ImagePreviewDialog image={previewImage} onClose={() => setPreviewImage(null)} />}
      </div>
    )
  }

  if (view === 'notes') {
    const savedNoteBlocks = noteBlocks(blocks, notes)
    return (
      <>
        <div className="min-h-0 flex-1 overflow-y-auto p-3" data-testid="paper-reader-notes-panel">
          <div className="space-y-3">
            {savedNoteBlocks.length === 0 && annotations.length === 0 ? (
              <p className="px-2 py-3 text-xs text-muted-foreground">{t('No saved notes yet.')}</p>
            ) : (
              <>
                {annotations.map((annotation) => {
                  const positionLost = isAnnotationPositionLost(annotation, lostAnnotationIds)
                  const label = annotation.selectedText.replace(/\s+/g, ' ').trim().slice(0, 80)
                  const pinnedItems = pinnedItemsForBlock(annotation.blockIds[0])
                  return (
                    <div
                      key={annotation.id}
                      data-testid="paper-reader-selection-annotation"
                      className={`relative rounded-md border border-border p-2 pr-9 ${
                        annotation.color ? `highlight-${annotation.color}` : 'bg-card'
                      }`}
                    >
                      <Tooltip>
                        <button
                          type="button"
                          aria-label={t('Maximize selection note')}
                          onClick={() =>
                            setMaximizedNote({
                              html: annotation.selectedHtml,
                              noteText: annotation.noteText,
                              color: annotation.color,
                            })
                          }
                          className={cn(controlIconButton, 'absolute right-1.5 top-1.5 size-6')}
                        >
                          <Maximize2 />
                        </button>
                      </Tooltip>
                      <AuthenticatedSelectionHtml
                        className="paper-reader-selection-preview max-h-28 overflow-y-auto text-xs leading-5 text-foreground"
                        html={annotation.selectedHtml}
                        pdfFigureCropper={pdfFigureCropper}
                        mineruPageSizes={mineruPageSizes}
                        pdfPending={pdfPending}
                        onPreviewImage={openPreview}
                      />
                      {annotation.noteText && (
                        <p
                          {...contentLabel(annotation.noteText)}
                          className="mt-2 max-h-24 overflow-y-auto whitespace-pre-wrap border-t border-border pt-2 text-xs"
                        >
                          <ContentText text={annotation.noteText} />
                        </p>
                      )}
                      {positionLost && (
                        <div className="mt-2 flex items-center gap-2">
                          <PositionLostLabel />
                          <p className="min-w-0 flex-1 text-[11px] leading-4 text-foreground/70">
                            {t(
                              'This text cannot be found in the current parse result or translation. Please annotate the text again.',
                            )}
                          </p>
                          {onRemoveAnnotation && (
                            // The eraser works on text in the paper, so a lost annotation is deleted from here.
                            <AnnotationDeleteButton
                              label={t('Delete annotation {{label}}', { label })}
                              onRemove={() => onRemoveAnnotation(annotation.id)}
                            />
                          )}
                        </div>
                      )}
                      {!positionLost && (annotation.blockIds[0] || onRemoveAnnotation) && (
                        <div className="mt-2 flex items-center justify-end gap-1">
                          {annotation.blockIds[0] && (
                            <button
                              type="button"
                              onClick={() => onJumpToBlock(annotation.blockIds[0])}
                              className={cn(controlButton, 'h-7 text-xs')}
                              aria-label={t('Locate selection note')}
                            >
                              <LocateFixed />
                              {t('Locate')}
                            </button>
                          )}
                          {pinnedItems.length > 0 && (
                            <button
                              type="button"
                              onClick={() => pinnedItems.forEach((item) => onRemoveFromBoard(item.id))}
                              className={cn(controlButton, 'h-7 text-xs')}
                            >
                              <PinOff />
                              {t('Unpin from paper')}
                            </button>
                          )}
                          {onRemoveAnnotation && (
                            <AnnotationDeleteButton
                              label={t(
                                annotation.color
                                  ? 'Delete annotation and highlight {{label}}'
                                  : 'Delete annotation {{label}}',
                                { label },
                              )}
                              onRemove={() => onRemoveAnnotation(annotation.id)}
                            />
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
                {savedNoteBlocks.map((block) => {
                  const note = notes[block.id]?.trim() ?? ''
                  const label = blockLabel(
                    block,
                    t('Block on page {{page}}', { page: block.pageIndex + 1 }),
                  )
                  const pinnedItems = pinnedItemsForBlock(block.id)
                  return (
                    <div key={block.id} className="relative rounded-md border border-border bg-card p-2 pr-9">
                      <Tooltip>
                        <button
                          type="button"
                          aria-label={t('Maximize note for {{label}}', { label })}
                          onClick={() => setMaximizedNote({ block, noteText: note })}
                          className={cn(controlIconButton, 'absolute right-1.5 top-1.5 size-6')}
                        >
                          <Maximize2 />
                        </button>
                      </Tooltip>
                      <button
                        type="button"
                        onClick={() => onJumpToBlock(block.id)}
                        className="mb-2 flex w-full items-start gap-2 rounded-md text-left text-xs text-foreground transition-colors hover:bg-foreground/[0.06]"
                      >
                        <NotebookPen className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1">
                          <span {...contentLabel(block.text)} className="line-clamp-2">
                            {label}
                          </span>
                          <span className="mt-1 block text-[11px] text-muted-foreground">
                            {t('p. {{page}}', { page: block.pageIndex + 1 })}
                          </span>
                        </span>
                      </button>
                      <PaperReaderNoteEditor block={block} note={note} onSaveNote={onSaveNote} />
                      <div className="mt-2 flex justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => onJumpToBlock(block.id)}
                          className={cn(controlButton, 'h-7 text-xs')}
                        >
                          <LocateFixed />
                          {t('Locate')}
                        </button>
                        {pinnedItems.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => pinnedItems.forEach((item) => onRemoveFromBoard(item.id))}
                            className={cn(controlButton, 'h-7 text-xs')}
                          >
                            <PinOff />
                            {t('Unpin from paper')}
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onAddToBoard(block.id, note)}
                            className={cn(controlButton, 'h-7 text-xs')}
                          >
                            <Pin />
                            {t('Pin')}
                          </button>
                        )}
                        <Tooltip>
                          <button
                            type="button"
                            onClick={() => onSaveNote(block.id, '')}
                            className={cn(controlButton, 'h-7 px-2 text-xs hover:text-destructive')}
                            aria-label={t('Delete note for {{label}}', { label })}
                          >
                            <Trash2 />
                          </button>
                        </Tooltip>
                      </div>
                    </div>
                  )
                })}
              </>
            )}
          </div>
        </div>
        {maximizedNote && (
          <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/25 p-4" role="presentation">
            <div
              role="dialog"
              aria-modal="true"
              aria-label={t('Selection note')}
              className={`max-h-[70vh] w-full max-w-lg overflow-y-auto rounded-lg bg-popover p-4 text-popover-foreground shadow-lg ring-1 ring-border ${
                maximizedNote.color
                  ? `highlight-${maximizedNote.color} highlight-surface`
                  : ''
              }`}
            >
              <div className="sticky top-0 z-10 mb-3 flex items-center justify-between gap-3 bg-inherit pb-2">
                <h3 {...contentLabel(maximizedNote.block?.text)} className="truncate text-sm font-medium">
                  {maximizedNote.block
                    ? blockLabel(maximizedNote.block, t('Block on page {{page}}', { page: maximizedNote.block.pageIndex + 1 }))
                    : t('Selection note')}
                </h3>
                <Tooltip>
                  <button
                    type="button"
                    aria-label={t('Close selection note preview')}
                    onClick={() => setMaximizedNote(null)}
                    className={controlIconButton}
                  >
                    <X />
                  </button>
                </Tooltip>
              </div>
              {maximizedNote.html ? (
                <AuthenticatedSelectionHtml
                  className="paper-reader-selection-preview text-sm leading-6"
                  html={maximizedNote.html}
                  pdfFigureCropper={pdfFigureCropper}
                  mineruPageSizes={mineruPageSizes}
                  pdfPending={pdfPending}
                  onPreviewImage={openPreview}
                />
              ) : (
                <p {...contentLabel(maximizedNote.block?.text)} className="whitespace-pre-wrap text-sm leading-6">
                  <ContentText text={maximizedNote.block?.text ?? ''} />
                </p>
              )}
              {maximizedNote.noteText && (
                <p
                  {...contentLabel(maximizedNote.noteText)}
                  className="mt-4 whitespace-pre-wrap border-t border-border pt-3 text-sm"
                >
                  <ContentText text={maximizedNote.noteText} />
                </p>
              )}
            </div>
          </div>
        )}
        {!onPreviewImage && <ImagePreviewDialog image={previewImage} onClose={() => setPreviewImage(null)} />}
      </>
    )
  }

  if (view === 'board') {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-3" data-testid="paper-reader-board-panel">
        <div className="mb-3 rounded-md border border-border bg-card p-2">
          <div className="mb-2 flex items-center gap-2 text-xs font-medium">
            <Tag className="size-3.5 text-muted-foreground" />
            AI handoff card
          </div>
          <input
            {...contentLabel(tagDraft)}
            aria-label="AI handoff tags"
            value={tagDraft}
            onChange={(event) => {
              const nextValue = event.target.value
              setTagDraft(nextValue)
              onUpdateHandoffCard({
                ...handoffCard,
                tags: parsePaperReaderHandoffTags(nextValue),
              })
            }}
            className={cn(controlField, 'mb-2 h-8 text-xs')}
            placeholder="tags"
          />
          <textarea
            {...contentLabel(handoffCard.remarks)}
            aria-label="AI handoff remarks"
            value={handoffCard.remarks}
            onChange={(event) => onUpdateHandoffCard({ ...handoffCard, remarks: event.target.value })}
            rows={3}
            className={cn(controlField, 'resize-y py-1.5 text-xs')}
            placeholder="remarks"
          />
        </div>
        {boardItems.length === 0 ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">No pinned blocks yet.</p>
        ) : (
          <div className="space-y-2">
            {boardItems.map((item, index) => (
              <div key={item.id} className="rounded-md border border-border bg-card p-2">
                <button
                  type="button"
                  onClick={() => onJumpToBlock(item.blockId)}
                  className="mb-2 w-full rounded-md text-left text-xs text-foreground transition-colors hover:bg-foreground/[0.06]"
                >
                  <span {...contentLabel(item.title)} className="line-clamp-2">
                    {item.title}
                  </span>
                  <span className="mt-1 block text-[11px] text-muted-foreground">
                    {item.kind} · p. {item.pageIndex + 1}
                  </span>
                </button>
                {item.text && (
                  <p {...contentLabel(item.text)} className="mb-2 line-clamp-4 text-xs text-muted-foreground">
                    <ContentText text={item.text} />
                  </p>
                )}
                <div className="flex justify-end gap-1">
                  <Tooltip>
                    <button
                      type="button"
                      onClick={() => onMoveBoardItem(item.id, -1)}
                      disabled={index === 0}
                      className={cn(controlIconButton, 'size-7')}
                      aria-label={t('Move {{title}} up', { title: item.title })}
                    >
                      <ArrowUp />
                    </button>
                  </Tooltip>
                  <Tooltip>
                    <button
                      type="button"
                      onClick={() => onMoveBoardItem(item.id, 1)}
                      disabled={index === boardItems.length - 1}
                      className={cn(controlIconButton, 'size-7')}
                      aria-label={t('Move {{title}} down', { title: item.title })}
                    >
                      <ArrowDown />
                    </button>
                  </Tooltip>
                  <Tooltip>
                    <button
                      type="button"
                      onClick={() => onRemoveFromBoard(item.id)}
                      className={cn(controlIconButton, 'size-7 hover:text-destructive')}
                      aria-label={t('Remove {{title}}', { title: item.title })}
                    >
                      <Trash2 />
                    </button>
                  </Tooltip>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  return <div className="min-h-0 flex-1" />
}
