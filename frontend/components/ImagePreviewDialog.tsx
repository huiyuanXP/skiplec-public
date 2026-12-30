import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import Panzoom from '@panzoom/panzoom'
import type { PanzoomObject } from '@panzoom/panzoom'
import { useTranslation } from 'react-i18next'
import { ReadingActionButton } from '@/components/ReadingActionButton'
import { useToolbarRoving } from '@/hooks/useToolbarRoving'
import { useToolbarPreferences } from '@/hooks/useToolbarPreferences'
import { lightboxActionsFor } from '@/lib/actions/registry'
import type {
  ReadingActionCommands,
  ReadingActionContext,
  ReadingActionId,
  ReadingPanel,
} from '@/lib/actions/types'
import type { ToolbarPreferences } from '@/lib/toolbarPreferences'
import {
  copyImageSource,
  downloadImageSource,
  imageActionErrorMessage,
  runImageSourceAction,
} from '../lib/imageActions'
import { contentLabel } from '@/lib/contentLabel'

export interface ImagePreviewSource {
  src: string
  alt?: string
  /** MinerU block that produced the image when opened from a paper figure. */
  blockId?: string | null
  /** Element that opened the preview; focus returns to it on close. */
  opener?: HTMLElement | null
  /** Stable address used to find the opener again after a re-render replaces it. */
  sourceUrl?: string
}

interface ImagePreviewDialogProps {
  image: ImagePreviewSource | null
  onClose: () => void
  panel?: ReadingPanel
  capabilities?: ReadonlySet<ReadingActionId>
  commands?: Partial<ReadingActionCommands>
  preferences?: ToolbarPreferences
  resolveOpener?: (image: ImagePreviewSource) => HTMLElement | null
}

const DEFAULT_LIGHTBOX_CAPABILITIES: readonly ReadingActionId[] = [
  'zoom-in',
  'zoom-out',
  'copy-image',
  'download-image',
  'close-image',
]

export function ImagePreviewDialog(props: ImagePreviewDialogProps): JSX.Element | null {
  return props.preferences ? (
    <ImagePreviewDialogContent {...props} preferences={props.preferences} />
  ) : (
    <ImagePreviewDialogWithPreferences {...props} />
  )
}

function ImagePreviewDialogWithPreferences(
  props: Omit<ImagePreviewDialogProps, 'preferences'>,
): JSX.Element | null {
  if (!props.image) return null
  const image = props.image
  return <OpenImagePreviewDialogWithPreferences {...props} image={image} />
}

function OpenImagePreviewDialogWithPreferences(
  props: Omit<ImagePreviewDialogProps, 'preferences'> & { image: ImagePreviewSource },
): JSX.Element | null {
  const { preferences } = useToolbarPreferences()
  return <ImagePreviewDialogContent {...props} preferences={preferences} />
}

function ImagePreviewDialogContent({
  image,
  onClose,
  panel = 'note',
  capabilities,
  commands,
  preferences,
  resolveOpener,
}: ImagePreviewDialogProps & { preferences: ToolbarPreferences }): JSX.Element | null {
  const { t } = useTranslation()
  const dialogRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const panzoomRef = useRef<PanzoomObject | null>(null)
  const resolveOpenerRef = useRef(resolveOpener)
  resolveOpenerRef.current = resolveOpener
  const currentImageRef = useRef(image)
  currentImageRef.current = image
  const backdropPointerRef = useRef<{ x: number; y: number; target: EventTarget } | null>(null)
  const [actionError, setActionError] = useState<{ cause: unknown } | null>(null)
  const [imageFailed, setImageFailed] = useState(false)

  useLayoutEffect(() => {
    if (!image) return undefined
    const fallback = document.activeElement instanceof HTMLElement ? document.activeElement : null
    returnFocusRef.current = image.opener ?? fallback
    toolbarRef.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus({ preventScroll: true })
    return () => {
      if (currentImageRef.current && currentImageRef.current !== image) return
      let target = returnFocusRef.current
      returnFocusRef.current = null
      if (!target?.isConnected) target = resolveOpenerRef.current?.(image) ?? null
      if (target?.isConnected) target.focus({ preventScroll: true })
    }
  }, [image])

  useEffect(() => {
    if (!image) return undefined

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key !== 'Tab') return
      const dialog = dialogRef.current
      if (!dialog) return
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.tabIndex >= 0 && element.getAttribute('aria-hidden') !== 'true')
      if (focusable.length === 0) {
        event.preventDefault()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || !dialog.contains(active)) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last || !dialog.contains(active)) {
        event.preventDefault()
        first.focus()
      }
    }

    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    window.addEventListener('keydown', handleKeyDown, true)

    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [image, onClose])

  useEffect(() => {
    const element = canvasRef.current
    const viewport = viewportRef.current
    if (!image || !element || !viewport) return undefined

    let panzoom: PanzoomObject | null = Panzoom(element, {
      cursor: 'grab',
      maxScale: 8,
      minScale: 0.2,
      panOnlyWhenZoomed: true,
      step: 0.18,
    })
    panzoomRef.current = panzoom
    const zoomWithWheel = (event: WheelEvent) => panzoom?.zoomWithWheel(event)
    viewport.addEventListener('wheel', zoomWithWheel, { passive: false })

    return () => {
      viewport.removeEventListener('wheel', zoomWithWheel)
      panzoom?.destroy()
      panzoomRef.current = null
      panzoom = null
    }
  }, [image])

  useEffect(() => {
    setActionError(null)
    setImageFailed(false)
  }, [image])

  const resolvedCapabilities = useMemo(() => {
    const set = new Set<ReadingActionId>(DEFAULT_LIGHTBOX_CAPABILITIES)
    capabilities?.forEach((id) => set.add(id))
    return set
  }, [capabilities])

  const resolvedCommands = useMemo<ReadingActionCommands>(() => {
    const zoomIn = () => {
      const zoom = panzoomRef.current as unknown as { zoomIn?: () => void } | null
      zoom?.zoomIn?.()
    }
    const zoomOut = () => {
      const zoom = panzoomRef.current as unknown as { zoomOut?: () => void } | null
      zoom?.zoomOut?.()
    }
    const copyImage = async () => {
      if (!image) return
      await runImageSourceAction(image.src, image.sourceUrl, copyImageSource)
    }
    const downloadImage = async () => {
      if (!image) return
      const fileName = image.alt?.trim() || 'image'
      await runImageSourceAction(image.src, image.sourceUrl, (source) => downloadImageSource(source, fileName))
    }
    return {
      zoomIn,
      zoomOut,
      copyImage,
      downloadImage,
      closeImage: onClose,
      ...commands,
    }
  }, [commands, image, onClose])

  const context: ReadingActionContext = {
    panel,
    surface: 'lightbox',
    target: 'image',
    capabilities: resolvedCapabilities,
    commands: resolvedCommands,
    targetBlockId: image?.blockId ?? null,
  }
  const actions = lightboxActionsFor(context, preferences.hidden)
  const roving = useToolbarRoving(actions.length)

  if (!image) return null

  const run = (action: (typeof actions)[number]) => {
    const target = image
    setActionError(null)
    const reportFailure = (failure: unknown) => {
      if (currentImageRef.current !== target) return
      setActionError({ cause: failure })
    }
    try {
      void Promise.resolve(action.run(context)).catch(reportFailure)
    } catch (failure) {
      reportFailure(failure)
    }
  }

  const backdropClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const start = backdropPointerRef.current
    backdropPointerRef.current = null
    if (!start || start.target !== event.target) return
    if (event.target !== event.currentTarget && event.target !== canvasRef.current) return
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return
    onClose()
  }

  return createPortal(
    <div
      ref={dialogRef}
      className="fixed inset-0 z-[90] bg-black/85"
      role="dialog"
      aria-modal="true"
      aria-label={t('Image preview')}
    >
      <div
        ref={viewportRef}
        className="relative h-full w-full overflow-hidden"
        role="presentation"
        onPointerDownCapture={(event) => {
          backdropPointerRef.current = { x: event.clientX, y: event.clientY, target: event.target }
        }}
        onClick={backdropClick}
      >
        <div
          ref={canvasRef}
          data-testid="image-preview-panzoom-canvas"
          className="flex h-full w-full items-center justify-center p-8 pb-24 md:p-12 md:pb-24"
        >
          {imageFailed ? (
            <p
              role="alert"
              className="rounded-md bg-popover px-4 py-3 text-sm text-destructive shadow-lg ring-1 ring-border"
            >
              {t('Failed to load image')}
              {image.alt?.trim() && (
                <span {...contentLabel(image.alt)} className="mt-1 block text-xs text-muted-foreground">
                  {image.alt}
                </span>
              )}
            </p>
          ) : (
            <img
              src={image.src}
              alt={image.alt ?? ''}
              className="block max-h-[calc(100vh-96px)] max-w-[calc(100vw-96px)] select-none rounded-md object-contain shadow-2xl"
              draggable={false}
              onError={() => {
                if (currentImageRef.current === image) setImageFailed(true)
              }}
            />
          )}
        </div>
        <div className="pointer-events-none absolute inset-x-0 bottom-5 flex flex-col items-center gap-2 px-4">
          {actionError && (
            <p role="alert" className="pointer-events-auto rounded-md bg-popover px-3 py-1.5 text-xs text-destructive shadow-lg ring-1 ring-border">
              {imageActionErrorMessage(actionError.cause, t)}
            </p>
          )}
          <div
            ref={toolbarRef}
            role="toolbar"
            aria-label={t('Image actions')}
            data-testid="image-preview-toolbar"
            className="pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-0.5 rounded-xl bg-popover/95 p-1 text-popover-foreground shadow-lg ring-1 ring-border backdrop-blur"
            onKeyDown={roving.onKeyDown}
          >
            {actions.map((action, index) => {
              const isClose = action.id === 'close-image'
              return (
                <ReadingActionButton
                  key={action.id}
                  action={action}
                  context={context}
                  variant="lightbox"
                  onActivate={isClose ? onClose : () => run(action)}
                  rovingProps={roving.itemProps(index)}
                  showShortcut={false}
                />
              )
            })}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
