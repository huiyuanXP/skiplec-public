import { describe, expect, it, vi } from 'vitest'
import { cloneNoteContents } from './noteOverlay'
import {
  applyImagePreviewTrigger,
  cleanImageLoadFailures,
  clearImageLoadFailure,
  failedImageReplacementAttributes,
  findPreviewImageInRoot,
  hasImageFailed,
  imagePreviewLabel,
  removeImagePreviewTrigger,
  removeImageLoadFailures,
  restoreReplacedImages,
  showImageLoadFailure,
  textWithoutAlerts,
} from './imagePreviewTrigger'

describe('image preview trigger helpers', () => {
  it('composes an offline-safe label when i18next only returns the defaultValue', () => {
    const t = (key: string, options?: Record<string, unknown>) =>
      typeof options?.defaultValue === 'string' ? options.defaultValue : key
    expect(imagePreviewLabel('Lecture chart', t)).toBe('Zoom image: Lecture chart')
    expect(imagePreviewLabel('', t)).toBe('Zoom image')
  })

  it('finds the reopened image by canonical source or its dataset attribute', () => {
    const root = document.createElement('div')
    root.innerHTML =
      '<img src="blob:previous" data-auth-image-src="/api/figure.png"><img src="blob:other" data-image-preview-source="/api/other.png">'
    expect(findPreviewImageInRoot(root, { src: 'blob:new', sourceUrl: '/api/figure.png' })?.dataset.authImageSrc).toBe(
      '/api/figure.png',
    )
    expect(findPreviewImageInRoot(root, { src: '/api/other.png' })).toBe(root.querySelectorAll('img')[1])
    expect(findPreviewImageInRoot(root, { src: '/api/missing.png' })).toBeNull()
  })

  it('applies button semantics and keyboard opening to non-React iframe images', () => {
    const image = document.createElement('img')
    const onOpen = vi.fn()
    applyImagePreviewTrigger(image, 'Zoom image: chart', onOpen)
    expect(image.getAttribute('role')).toBe('button')
    expect(image.tabIndex).toBe(0)
    expect(image.getAttribute('aria-haspopup')).toBe('dialog')
    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
    image.dispatchEvent(space)
    expect(space.defaultPrevented).toBe(true)
    expect(onOpen).toHaveBeenCalledWith(image)
  })
})

describe('image load failure helpers', () => {
  it('removes button semantics and stops keyboard opening', () => {
    const image = document.createElement('img')
    const onOpen = vi.fn()
    applyImagePreviewTrigger(image, 'Zoom image: chart', onOpen)
    removeImagePreviewTrigger(image)

    expect(image.hasAttribute('role')).toBe(false)
    expect(image.hasAttribute('tabindex')).toBe(false)
    expect(image.hasAttribute('aria-haspopup')).toBe(false)
    expect(image.hasAttribute('aria-label')).toBe(false)
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    image.dispatchEvent(enter)
    expect(enter.defaultPrevented).toBe(false)
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('shows one translated alert after the image and clears it', () => {
    const container = document.createElement('div')
    container.innerHTML = '<img src="/missing.png" alt="diagram"><p>After</p>'
    const image = container.querySelector('img') as HTMLImageElement

    showImageLoadFailure(image, 'Failed to load image')
    showImageLoadFailure(image, '图片加载失败')

    const alerts = container.querySelectorAll('[data-image-load-failure]')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toHaveAttribute('role', 'alert')
    expect(alerts[0].textContent).toBe('图片加载失败')
    expect(image.getAttribute('alt')).toBe('diagram')
    expect(alerts[0].previousElementSibling).toBe(image)

    clearImageLoadFailure(image)
    expect(container.querySelector('[data-image-load-failure]')).toBeNull()
    expect(container.querySelector('p')?.textContent).toBe('After')
  })

  it('treats only complete images with a source and no natural width as failed', () => {
    const image = document.createElement('img')
    let complete = true
    let naturalWidth = 0
    Object.defineProperty(image, 'complete', { configurable: true, get: () => complete })
    Object.defineProperty(image, 'naturalWidth', { configurable: true, get: () => naturalWidth })

    expect(hasImageFailed(image)).toBe(false)
    image.setAttribute('src', '/missing.png')
    expect(hasImageFailed(image)).toBe(true)
    naturalWidth = 120
    expect(hasImageFailed(image)).toBe(false)
    naturalWidth = 0
    complete = false
    expect(hasImageFailed(image)).toBe(false)
  })
})

describe('cloneNoteContents', () => {
  it('keeps note images and trailing breaks while dropping overlays and caret images', () => {
    const note = document.createElement('div')
    note.innerHTML =
      '<p><img src="frame.jpg"><img class="ProseMirror-separator"><br class="ProseMirror-trailingBreak"></p><aside data-note-overlay>Translation</aside>'
    const range = document.createRange()
    range.selectNodeContents(note)

    const fragment = cloneNoteContents(range)
    expect(fragment.querySelectorAll('img')).toHaveLength(1)
    expect(fragment.querySelector('img')).toHaveAttribute('src', 'frame.jpg')
    expect(fragment.querySelector('br.ProseMirror-trailingBreak')).not.toBeNull()
    expect(fragment.textContent).toBe('')
    expect(note.querySelector('img.ProseMirror-separator')).not.toBeNull()
  })
})

describe('image DOM cleanup', () => {
  it('restores placeholders alongside authenticated images and preserves adjacent frame times', () => {
    const container = document.createElement('div')
    container.innerHTML =
      '<div><div data-image-replacement data-image-src="/frame.jpg" data-image-alt="" data-image-title="Frame"></div><span>02:01</span></div><img src="blob:chart" data-auth-image-src="/chart.png" alt="Chart">'

    cleanImageLoadFailures(container)

    expect(container.innerHTML).toBe(
      '<div><img src="/frame.jpg" alt="" title="Frame"><span>02:01</span></div><img src="/chart.png" alt="Chart">',
    )
  })

  it('restores replacement alerts into images with their source, alt and crop metadata', () => {
    const container = document.createElement('div')
    const attrs = failedImageReplacementAttributes({
      src: 'https://api.example.test/file/diagram.png',
      alt: 'Cropped diagram',
      title: 'Figure 1',
      blockId: 'p1-fig1',
      cropPage: 2,
      cropBbox: '10,20,110,120',
    })
    const alert = document.createElement('span')
    alert.setAttribute('role', 'alert')
    for (const [name, value] of Object.entries(attrs)) alert.setAttribute(name, value)
    alert.textContent = 'Failed to load image'
    container.append(alert)

    restoreReplacedImages(container)

    const image = container.querySelector('img')
    expect(image).toHaveAttribute('src', 'https://api.example.test/file/diagram.png')
    expect(image).toHaveAttribute('alt', 'Cropped diagram')
    expect(image).toHaveAttribute('title', 'Figure 1')
    expect(image).toHaveAttribute('data-mineru-block-id', 'p1-fig1')
    expect(image).toHaveAttribute('data-pdf-crop-page', '2')
    expect(image).toHaveAttribute('data-pdf-crop-bbox', '10,20,110,120')
    expect(container.querySelector('[data-image-load-failure]')).toBeNull()
  })

  it('cleans selection fragments and keeps alert-free text extraction shared', () => {
    const container = document.createElement('div')
    container.innerHTML =
      '<p>Before <span role="alert" data-image-load-failure="" data-image-replacement="" data-image-src="/chart.png" data-image-alt="chart">Failed to load image</span> after</p>'

    cleanImageLoadFailures(container)
    expect(container.innerHTML).toBe('<p>Before <img src="/chart.png" alt="chart"> after</p>')

    const withAlerts = document.createElement('p')
    withAlerts.innerHTML =
      '<span role="alert">Failed to load image</span><span role="alert">Error</span><span>Figure caption</span>'
    expect(textWithoutAlerts(withAlerts)).toBe('Figure caption')

    const sibling = document.createElement('div')
    sibling.innerHTML = '<img src="/a.png"><span role="alert" data-image-load-failure="">Failed to load image</span>'
    removeImageLoadFailures(sibling)
    expect(sibling.querySelector('[data-image-load-failure]')).toBeNull()
    expect(sibling.querySelector('img')).not.toBeNull()
  })
})
