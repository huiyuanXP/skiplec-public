import { Node, mergeAttributes } from '@tiptap/core'
import { NodeViewWrapper, NodeViewProps, ReactNodeViewRenderer } from '@tiptap/react'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { AuthImage } from '../../AuthImage'
import { ImagePreviewDialog, type ImagePreviewSource } from '../../ImagePreviewDialog'
import { VideoCitationPill } from '../../VideoCitationPill'
import { videoReferenceFromFrameSrc } from '@/lib/videoCitations'
import { contentLanguage } from '@/lib/contentLanguage'
import { useInterfaceLanguage } from '@/lib/interfaceLanguage'
import {
  failedImageReplacementAttributes,
  imagePreviewTriggerProps,
  imageReplacementAttributes,
} from '@/lib/imagePreviewTrigger'
import { createVideoCitationVisibility, type VideoCitationVisibility } from './videoCitationVisibility'

/**
 * LazyImageView - React node view that lazy-loads images via IntersectionObserver.
 * Images display a lightweight placeholder until they scroll into the viewport.
 */
interface LazyImageOptions {
  /** Live switch for a clickable frame time capsule below frame screenshots. */
  videoCitationVisibility: VideoCitationVisibility
  /** Lets the note page own the single image preview dialog and its toolbar actions. */
  onPreviewImage?: (image: ImagePreviewSource) => void
}

function LazyImageView({ node, extension }: NodeViewProps) {
  const options = extension.options as LazyImageOptions
  const { t } = useTranslation()
  const interfaceLanguage = useInterfaceLanguage()
  const videoCitationsEnabled = useSyncExternalStore(
    options.videoCitationVisibility.subscribe,
    options.videoCitationVisibility.getSnapshot,
    options.videoCitationVisibility.getSnapshot,
  )
  const { src, alt, title, width, height } = node.attrs
  const imageAttrs = {
    src: typeof src === 'string' ? src : undefined,
    alt: typeof alt === 'string' ? alt : '',
    title: typeof title === 'string' ? title : undefined,
  }
  const frameReference = videoReferenceFromFrameSrc(imageAttrs.src ?? null)
  const containerRef = useRef<HTMLDivElement>(null)
  const [isVisible, setIsVisible] = useState(false)
  const [isLoaded, setIsLoaded] = useState(false)
  const [hasError, setHasError] = useState(false)
  const [previewImage, setPreviewImage] = useState<ImagePreviewSource | null>(null)
  const externalPreview = options.onPreviewImage
  const altText = imageAttrs.alt || undefined
  const trigger = imagePreviewTriggerProps(altText, t, (opener) => {
    const target = opener instanceof HTMLImageElement ? opener : null
    const previewSrc = target?.currentSrc || target?.src || imageAttrs.src
    if (!previewSrc) return
    const image: ImagePreviewSource = {
      src: previewSrc,
      alt: altText,
      opener,
      sourceUrl: imageAttrs.src,
    }
    if (externalPreview) externalPreview(image)
    else setPreviewImage(image)
  })

  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setIsVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: '200px' },
    )

    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  return (
    <NodeViewWrapper as="span" className="lazy-image-wrapper inline-block">
      <div ref={containerRef} className="relative">
        {!isVisible && (
          <div
            {...imageReplacementAttributes(imageAttrs)}
            className="bg-gray-100 dark:bg-gray-800 rounded-lg animate-pulse flex items-center justify-center"
            style={{
              width: width ? `${width}px` : '100%',
              height: height ? `${height}px` : '200px',
              maxWidth: '100%',
            }}
          >
            <svg className="h-8 w-8 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1.5}
                d="M2.25 15.75l5.159-5.159a2.25 2.25 0 013.182 0l5.159 5.159m-1.5-1.5l1.409-1.409a2.25 2.25 0 013.182 0l2.909 2.909M3.75 21h16.5A2.25 2.25 0 0022.5 18.75V5.25A2.25 2.25 0 0020.25 3H3.75A2.25 2.25 0 001.5 5.25v13.5A2.25 2.25 0 003.75 21z"
              />
            </svg>
          </div>
        )}

        {isVisible && !hasError && (
          <AuthImage
            {...imageAttrs}
            width={width || undefined}
            height={height || undefined}
            className={`max-w-full h-auto rounded-lg shadow-md my-4 transition-opacity duration-300 ${
              isLoaded ? 'opacity-100' : 'opacity-0'
            }`}
            {...trigger}
            onLoad={() => setIsLoaded(true)}
            onError={() => setHasError(true)}
            onAuthError={() => setHasError(true)}
          />
        )}

        {hasError && (
          <div
            {...interfaceLanguage}
            role="alert"
            {...failedImageReplacementAttributes(imageAttrs)}
            className="select-none bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-4 text-center text-sm text-red-600 dark:text-red-400"
          >
            {t('Failed to load image')}
            {alt && (
              <span lang={contentLanguage(alt)} className="block text-xs mt-1">
                {alt}
              </span>
            )}
          </div>
        )}
        {frameReference && videoCitationsEnabled && (
          <VideoCitationPill reference={frameReference} showPreview={false} />
        )}
      </div>
      {!externalPreview && <ImagePreviewDialog image={previewImage} onClose={() => setPreviewImage(null)} />}
    </NodeViewWrapper>
  )
}

/**
 * LazyImage - Tiptap extension for lazy-loading images via IntersectionObserver.
 *
 * Replaces the default Image extension. Images are loaded only when they
 * enter the viewport (with 200px margin), showing a placeholder skeleton
 * during loading.
 */
export const LazyImage = Node.create<LazyImageOptions>({
  name: 'image',
  group: 'inline',
  inline: true,
  draggable: true,

  addOptions() {
    return {
      videoCitationVisibility: createVideoCitationVisibility(false),
    }
  },

  addAttributes() {
    return {
      src: { default: null },
      alt: { default: null },
      title: { default: null },
      width: { default: null },
      height: { default: null },
    }
  },

  parseHTML() {
    return [{ tag: 'img[src]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['img', mergeAttributes(HTMLAttributes)]
  },

  addNodeView() {
    return ReactNodeViewRenderer(LazyImageView)
  },
})
