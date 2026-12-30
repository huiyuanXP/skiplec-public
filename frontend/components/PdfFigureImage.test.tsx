import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PdfFigureCropper } from '../lib/pdfFigureCropper'
import { PdfFigureImage } from './PdfFigureImage'

interface MockObserverRecord {
  callback: IntersectionObserverCallback
  options?: IntersectionObserverInit
  observe: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
}

function stubIntersectionObserver() {
  const records: MockObserverRecord[] = []
  class MockIntersectionObserver {
    observe = vi.fn()
    unobserve = vi.fn()
    disconnect = vi.fn()
    takeRecords = vi.fn(() => [])
    root = null
    rootMargin = ''
    thresholds: number[] = []

    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      records.push({
        callback,
        options,
        observe: this.observe,
        disconnect: this.disconnect,
      })
    }
  }
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)
  return {
    records,
    triggerIntersect(index = 0, isIntersecting = true) {
      const record = records[index]
      record.callback(
        [{ isIntersecting } as IntersectionObserverEntry],
        record as unknown as IntersectionObserver,
      )
    },
  }
}

function createMockCropper(impl?: PdfFigureCropper['cropFigure']): PdfFigureCropper {
  return {
    cropFigure: vi.fn(impl ?? (async () => 'blob:cropped-figure')),
    destroy: vi.fn(),
  }
}

describe('PdfFigureImage', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('defers cropping until near viewport via IntersectionObserver and renders cropped img with metadata', async () => {
    const io = stubIntersectionObserver()
    const cropper = createMockCropper(async () => 'blob:cropped-fig-1')
    const onLoadSrc = vi.fn()
    const onClick = vi.fn()

    const { container } = render(
      <PdfFigureImage
        cropper={cropper}
        pageIndex={2}
        bbox={[40, 80, 240, 180]}
        pageSize={{ width: 600, height: 800 }}
        blockId="p2-fig1"
        alt="Figure 1"
        className="custom-figure-class"
        onLoadSrc={onLoadSrc}
        onClick={onClick}
      />,
    )

    expect(cropper.cropFigure).not.toHaveBeenCalled()
    expect(io.records).toHaveLength(1)
    expect(io.records[0].options).toEqual({ rootMargin: '250px' })
    const placeholder = container.querySelector('[data-pdf-figure-placeholder="true"]') as HTMLElement
    expect(placeholder).toBeInTheDocument()
    expect(placeholder.style.aspectRatio).toBe('200 / 100')

    act(() => {
      io.triggerIntersect(0, true)
    })

    const img = await screen.findByRole('img', { name: 'Figure 1' })
    expect(img).toHaveAttribute('src', 'blob:cropped-fig-1')
    expect(img).toHaveClass('custom-figure-class')
    expect(img).toHaveAttribute('data-mineru-block-id', 'p2-fig1')
    expect(img).toHaveAttribute('data-pdf-crop-page', '2')
    expect(img).toHaveAttribute('data-pdf-crop-bbox', '40,80,240,180')
    expect(cropper.cropFigure).toHaveBeenCalledWith({
      pageIndex: 2,
      bbox: [40, 80, 240, 180],
      pageSize: { width: 600, height: 800 },
    })
    expect(io.records[0].disconnect).toHaveBeenCalled()
    expect(onLoadSrc).toHaveBeenCalledWith('blob:cropped-fig-1')

    fireEvent.click(img)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('crops immediately when IntersectionObserver is unavailable', async () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const cropper = createMockCropper(async () => 'blob:immediate-crop')

    render(<PdfFigureImage cropper={cropper} pageIndex={0} bbox={[0, 0, 100, 50]} alt="Immediate figure" />)

    const img = await screen.findByRole('img', { name: 'Immediate figure' })
    expect(img).toHaveAttribute('src', 'blob:immediate-crop')
    expect(cropper.cropFigure).toHaveBeenCalledTimes(1)
  })

  it('falls back to AuthImage when cropping fails and a valid fallbackSrc is provided', async () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const cropper = createMockCropper(async () => {
      throw new Error('pdf render failed')
    })
    const onError = vi.fn()

    render(
      <PdfFigureImage
        cropper={cropper}
        pageIndex={0}
        bbox={[0, 0, 100, 100]}
        alt="Fallback figure"
        className="fallback-class"
        fallbackSrc="/api/paper_reader/task/t1/file/images/fig.jpg"
        onError={onError}
      />,
    )

    const fallbackImg = await screen.findByRole('img', { name: 'Fallback figure' })
    expect(fallbackImg).toHaveAttribute('src', '/api/paper_reader/task/t1/file/images/fig.jpg')
    expect(fallbackImg).toHaveClass('fallback-class')
    expect(onError).not.toHaveBeenCalled()

    fireEvent.error(fallbackImg)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('keeps the original image and crop metadata on the failure alert when both crop and fallback fail', async () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const cropper = createMockCropper(async () => {
      throw new Error('pdf render failed')
    })
    const onError = vi.fn()

    render(
      <PdfFigureImage
        cropper={cropper}
        pageIndex={2}
        bbox={[10, 20, 110, 120]}
        blockId="p2-fig1"
        alt="Cropped figure"
        fallbackSrc="/api/paper_reader/task/t1/file/images/fig.jpg"
        onError={onError}
      />,
    )

    const fallbackImg = await screen.findByRole('img', { name: 'Cropped figure' })
    fireEvent.error(fallbackImg)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveAttribute('data-image-load-failure')
    expect(alert).toHaveAttribute('data-image-replacement')
    expect(alert).toHaveAttribute('data-image-src', '/api/paper_reader/task/t1/file/images/fig.jpg')
    expect(alert).toHaveAttribute('data-image-alt', 'Cropped figure')
    expect(alert).toHaveAttribute('data-mineru-block-id', 'p2-fig1')
    expect(alert).toHaveAttribute('data-pdf-crop-page', '2')
    expect(alert).toHaveAttribute('data-pdf-crop-bbox', '10,20,110,120')
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('shows an alert and invokes onError when cropping fails without a usable fallbackSrc', async () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const cropper = createMockCropper(async () => {
      throw new Error('pdf render failed')
    })
    const onError = vi.fn()

    const { container } = render(
      <PdfFigureImage
        cropper={cropper}
        pageIndex={0}
        bbox={[0, 0, 100, 100]}
        alt="Missing fallback"
        fallbackSrc="#pdf-figure"
        onError={onError}
      />,
    )

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Failed to load image')
    expect(alert).toHaveClass('select-none')
    expect(container.querySelector('img')).toBeNull()
  })
})
