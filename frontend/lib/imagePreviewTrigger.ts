import type { KeyboardEvent, MouseEvent } from 'react'
import { currentInterfaceLanguageTag, setRuntimeLanguage } from './interfaceLanguage'
import { NOTE_OVERLAY_SELECTOR } from './noteOverlay'

type Translate = (key: string, options?: Record<string, unknown>) => string

export function imagePreviewLabel(alt: string | undefined, t: Translate): string {
  const trimmed = alt?.trim()
  if (!trimmed) return t('Zoom image', { defaultValue: 'Zoom image' })
  return t('Zoom image: {{alt}}', { alt: trimmed, defaultValue: `Zoom image: ${trimmed}` })
}

export function isImagePreviewKey(key: string): boolean {
  return key === 'Enter' || key === ' '
}

export interface ImagePreviewTriggerProps {
  role: 'button'
  tabIndex: number
  'aria-haspopup': 'dialog'
  'aria-label': string
  onClick: (event: MouseEvent<HTMLElement>) => void
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void
}

/** Shared button semantics for images that open the preview dialog. */
export function imagePreviewTriggerProps(
  alt: string | undefined,
  t: Translate,
  onOpen: (opener: HTMLElement) => void,
): ImagePreviewTriggerProps {
  return {
    role: 'button',
    tabIndex: 0,
    'aria-haspopup': 'dialog',
    'aria-label': imagePreviewLabel(alt, t),
    onClick: (event) => {
      event.preventDefault()
      event.stopPropagation()
      onOpen(event.currentTarget)
    },
    onKeyDown: (event) => {
      if (!isImagePreviewKey(event.key)) return
      event.preventDefault()
      event.stopPropagation()
      onOpen(event.currentTarget)
    },
  }
}

/** Apply the same trigger semantics to an image element inside a non-React document (the HTML note iframe). */
export function applyImagePreviewTrigger(
  image: HTMLElement,
  label: string,
  onOpen: (opener: HTMLElement) => void,
): void {
  image.setAttribute('role', 'button')
  image.tabIndex = 0
  image.setAttribute('aria-haspopup', 'dialog')
  image.setAttribute('aria-label', label)
  const host = image as HTMLElement & { __imagePreviewOpen?: (opener: HTMLElement) => void }
  host.__imagePreviewOpen = onOpen
  if (image.dataset.imagePreviewTrigger === 'true') return
  image.dataset.imagePreviewTrigger = 'true'
  image.addEventListener('keydown', (event) => {
    if (!isImagePreviewKey(event.key)) return
    const open = host.__imagePreviewOpen
    if (!open) return
    event.preventDefault()
    event.stopPropagation()
    open(image)
  })
}

/** Remove preview button semantics without detaching the shared keydown listener. */
export function removeImagePreviewTrigger(image: HTMLElement): void {
  image.removeAttribute('role')
  image.removeAttribute('tabindex')
  image.removeAttribute('aria-haspopup')
  image.removeAttribute('aria-label')
  const host = image as HTMLElement & { __imagePreviewOpen?: (opener: HTMLElement) => void }
  delete host.__imagePreviewOpen
}

/** Image metadata carried by placeholders and failure alerts for selection serialization. */
export interface ImageReplacement {
  src?: string
  alt?: string
  title?: string
  blockId?: string | null
  cropPage?: number
  cropBbox?: string
}

export function imageReplacementAttributes(info: ImageReplacement): Record<string, string> {
  const attributes: Record<string, string> = { 'data-image-replacement': '' }
  if (info.src) attributes['data-image-src'] = info.src
  if (info.alt !== undefined) attributes['data-image-alt'] = info.alt
  if (info.title !== undefined) attributes['data-image-title'] = info.title
  if (info.blockId) attributes['data-mineru-block-id'] = info.blockId
  if (info.cropPage !== undefined) attributes['data-pdf-crop-page'] = String(info.cropPage)
  if (info.cropBbox) attributes['data-pdf-crop-bbox'] = info.cropBbox
  return attributes
}

export function failedImageReplacementAttributes(info: ImageReplacement): Record<string, string> {
  return { 'data-image-load-failure': '', ...imageReplacementAttributes(info) }
}

/** Restore the original image elements and URLs in a DOM clone. */
export function restoreReplacedImages(root: ParentNode): void {
  root.querySelectorAll('[data-image-replacement]').forEach((replacement) => {
    const image = replacement.ownerDocument.createElement('img')
    for (const name of ['src', 'alt', 'title']) {
      const value = replacement.getAttribute(`data-image-${name}`)
      if (value !== null) image.setAttribute(name, value)
    }
    for (const name of ['data-mineru-block-id', 'data-pdf-crop-page', 'data-pdf-crop-bbox']) {
      const value = replacement.getAttribute(name)
      if (value !== null) image.setAttribute(name, value)
    }
    replacement.replaceWith(image)
  })
  root.querySelectorAll<HTMLImageElement>('img[data-auth-image-src]').forEach((image) => {
    const canonicalSrc = image.dataset.authImageSrc?.trim()
    if (canonicalSrc) image.setAttribute('src', canonicalSrc)
    image.removeAttribute('data-auth-image-src')
  })
}

/** Remove every runtime image failure alert (sibling hints and unreplaced alerts). */
export function removeImageLoadFailures(root: ParentNode): void {
  root.querySelectorAll('[data-image-load-failure]').forEach((alert) => alert.remove())
}

/** Restore images in every loading state to <img> with their original URLs and remove failure hints from the clone. */
export function cleanImageLoadFailures(root: ParentNode): void {
  restoreReplacedImages(root)
  removeImageLoadFailures(root)
}

const NOT_BLOCK_TEXT = `[role="alert"], ${NOTE_OVERLAY_SELECTOR}`

/** A note block's own text: without alert roles, and without a translation drawn inside a list item. */
export function textWithoutAlerts(element: Element | null | undefined): string | undefined {
  if (!element) return undefined
  if (!element.querySelector(NOT_BLOCK_TEXT)) return element.textContent?.trim()
  const clone = element.cloneNode(true) as Element
  clone.querySelectorAll(NOT_BLOCK_TEXT).forEach((part) => part.remove())
  return clone.textContent?.trim()
}

/** Place a translated failure alert directly after an image, updating it in place on repeat calls. */
export function showImageLoadFailure(image: HTMLElement, message: string): HTMLElement {
  const next = image.nextElementSibling
  if (next?.hasAttribute('data-image-load-failure')) {
    next.textContent = message
    setRuntimeLanguage(next, currentInterfaceLanguageTag())
    return next as HTMLElement
  }
  const alert = image.ownerDocument.createElement('span')
  alert.setAttribute('role', 'alert')
  alert.setAttribute('data-image-load-failure', '')
  alert.textContent = message
  setRuntimeLanguage(alert, currentInterfaceLanguageTag())
  image.insertAdjacentElement('afterend', alert)
  return alert
}

export function clearImageLoadFailure(image: HTMLElement): void {
  let next = image.nextElementSibling
  while (next?.hasAttribute('data-image-load-failure')) {
    const alert = next
    next = next.nextElementSibling
    alert.remove()
  }
}

export function hasImageFailed(image: HTMLImageElement): boolean {
  const hasSource = Boolean(image.getAttribute('src') || image.getAttribute('srcset') || image.currentSrc)
  return hasSource && image.complete && image.naturalWidth === 0
}

/** Finds the image element for a preview source again after a re-render replaced the opener. */
export function findPreviewImageInRoot(
  root: ParentNode | null | undefined,
  image: { src: string; sourceUrl?: string },
): HTMLImageElement | null {
  if (!root) return null
  const wanted = new Set([image.sourceUrl, image.src].filter((value): value is string => Boolean(value)))
  if (wanted.size === 0) return null
  for (const element of Array.from(root.querySelectorAll<HTMLImageElement>('img'))) {
    const candidates = [
      element.dataset.authImageSrc,
      element.dataset.imagePreviewSource,
      element.getAttribute('src'),
      element.currentSrc,
      element.src,
    ]
    if (candidates.some((value) => value && wanted.has(value))) return element
  }
  return null
}
