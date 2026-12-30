import type { ComponentProps } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setTestLanguage } from '@/test/localeI18n'
import {
  buildPaperReaderArtifacts,
  type PaperReaderBoardItem,
  type PaperReaderSelectionAnchor,
  type PaperReaderSelectionAnnotation,
} from '../../lib/paperReaderLensWorkspace'
import { PaperReaderLensPanel } from './PaperReaderLensPanel'

const panzoomInstance = vi.hoisted(() => ({
  destroy: vi.fn(),
  zoomWithWheel: vi.fn(),
}))

vi.mock('@panzoom/panzoom', () => ({
  default: vi.fn(() => panzoomInstance),
}))

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

vi.mock('../../services/api', async () => {
  const client = await vi.importActual<typeof import('../../services/api/client')>('../../services/api/client')
  return { API_BASE_URL: 'https://api.example.test/api', ApiError: client.ApiError, authFetch: client.authFetch }
})

const imageAnchor: PaperReaderSelectionAnchor = {
  start: { blockId: 'image-1', part: 'source', offset: 0, text: '\uFFFC' },
  end: { blockId: 'image-1', part: 'source', offset: 1, text: '\uFFFC' },
}

describe('PaperReaderLensPanel selection images', () => {
  const fetchMock = vi.fn()
  const createObjectURL = vi.fn()
  const revokeObjectURL = vi.fn()

  beforeEach(() => {
    window.localStorage.setItem('auth_token', 'test-auth-token')
    let objectUrlIndex = 0
    createObjectURL.mockImplementation(() => `blob:restored-selection-${++objectUrlIndex}`)
    fetchMock.mockResolvedValue({
      ok: true,
      headers: { get: () => 'image/png' },
      blob: vi.fn().mockResolvedValue(new Blob(['image'], { type: 'image/png' })),
    })
    vi.stubGlobal('fetch', fetchMock)
    const NativeURL = URL
    vi.stubGlobal(
      'URL',
      class TestURL extends NativeURL {
        static createObjectURL = createObjectURL
        static revokeObjectURL = revokeObjectURL
      },
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('reloads a persisted cross-origin selection image through the authenticated image path', async () => {
    const canonicalSrc = 'https://api.example.test/api/paper_reader/task/task-1/file/diagram.png'
    const props = {
      view: 'notes' as const,
      outlineItems: [],
      artifacts: [],
      blocks: [],
      notes: {},
      annotations: [
        {
          id: 'selection-1',
          anchor: imageAnchor,
          blockIds: ['image-1'],
          selectedText: '[Image: diagram]',
          selectedHtml: `<img src="${canonicalSrc}" alt="diagram">`,
          noteText: '',
          color: 'yellow' as const,
          createdAt: 1,
        },
      ],
      boardItems: [],
      handoffCard: { tags: [], remarks: '' },
      baseImagePath: 'https://api.example.test/api/paper_reader/task/task-1/file/',
      onJumpToBlock: vi.fn(),
      onSaveNote: vi.fn(),
      onAddToBoard: vi.fn(),
      onRemoveFromBoard: vi.fn(),
      onMoveBoardItem: vi.fn(),
      onUpdateHandoffCard: vi.fn(),
    }

    const firstRender = render(<PaperReaderLensPanel {...props} />)
    const firstPreviewImage = screen.getByRole('button', { name: 'Zoom image: diagram' })
    await waitFor(() => expect(firstPreviewImage).toHaveAttribute('src', 'blob:restored-selection-1'))
    expect(fetchMock).toHaveBeenCalledWith(canonicalSrc, expect.objectContaining({ credentials: 'include' }))
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer test-auth-token')
    firstRender.unmount()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:restored-selection-1')

    render(<PaperReaderLensPanel {...props} />)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Zoom image: diagram' })).toHaveAttribute(
        'src',
        'blob:restored-selection-2',
      ),
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('uses an opaque highlight surface and previews images from an expanded selection note', async () => {
    const canonicalSrc = 'https://api.example.test/api/paper_reader/task/task-1/file/diagram.png'
    render(
      <PaperReaderLensPanel
        view="notes"
        outlineItems={[]}
        artifacts={[]}
        blocks={[]}
        notes={{}}
        annotations={[
          {
            id: 'selection-1',
            anchor: imageAnchor,
            blockIds: ['image-1'],
            selectedText: '[Image: diagram]',
            selectedHtml: `<img src="${canonicalSrc}" alt="diagram">`,
            noteText: 'Inspect this figure',
            color: 'yellow',
            createdAt: 1,
          },
        ]}
        boardItems={[]}
        handoffCard={{ tags: [], remarks: '' }}
        baseImagePath="https://api.example.test/api/paper_reader/task/task-1/file/"
        onJumpToBlock={vi.fn()}
        onSaveNote={vi.fn()}
        onAddToBoard={vi.fn()}
        onRemoveFromBoard={vi.fn()}
        onMoveBoardItem={vi.fn()}
        onUpdateHandoffCard={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Maximize selection note' }))

    const noteDialog = screen.getByRole('dialog', { name: 'Selection note' })
    expect(noteDialog).toHaveClass('highlight-surface')
    const expandedImage = within(noteDialog).getByRole('button', { name: 'Zoom image: diagram' })
    expect(expandedImage.tagName).toBe('IMG')
    await waitFor(() => expect(expandedImage.getAttribute('src')).toMatch(/^blob:restored-selection-/))
    const expandedImageSrc = expandedImage.getAttribute('src')

    fireEvent.click(expandedImage)

    const imageDialog = screen.getByRole('dialog', { name: 'Image preview' })
    expect(within(imageDialog).getByRole('img', { name: 'diagram' })).toHaveAttribute('src', expandedImageSrc)
    fireEvent.click(within(imageDialog).getByRole('button', { name: 'Close image preview' }))
    expect(screen.getByRole('dialog', { name: 'Selection note' })).toBeInTheDocument()
  })

  it('populates bbox in buildPaperReaderArtifacts and crops figures in the lens panel without stored imagePath', async () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const artifacts = buildPaperReaderArtifacts([
      {
        id: 'p1-fig1',
        pageIndex: 1,
        type: 'image',
        bbox: [40, 80, 440, 280],
        text: 'Figure 1 architecture',
      },
    ])
    expect(artifacts[0].bbox).toEqual([40, 80, 440, 280])

    const cropper = {
      cropFigure: vi.fn().mockResolvedValue('blob:lens-cropped-fig1'),
      destroy: vi.fn(),
    }

    render(
      <PaperReaderLensPanel
        view="figures"
        outlineItems={[]}
        artifacts={artifacts}
        blocks={[]}
        notes={{}}
        annotations={[]}
        boardItems={[]}
        handoffCard={{ tags: [], remarks: '' }}
        baseImagePath="/api/paper_reader/task/task-1/file/"
        pdfFigureCropper={cropper}
        mineruPageSizes={{ 1: { width: 612, height: 792 } }}
        onJumpToBlock={vi.fn()}
        onSaveNote={vi.fn()}
        onAddToBoard={vi.fn()}
        onRemoveFromBoard={vi.fn()}
        onMoveBoardItem={vi.fn()}
        onUpdateHandoffCard={vi.fn()}
      />,
    )

    const figImg = await screen.findByRole('img', { name: 'Figure 1 architecture' })
    expect(figImg).toHaveAttribute('src', 'blob:lens-cropped-fig1')
    expect(cropper.cropFigure).toHaveBeenCalledWith({
      pageIndex: 1,
      bbox: [40, 80, 440, 280],
      pageSize: { width: 612, height: 792 },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Preview Figure 1 architecture' }))
    const dialog = screen.getByRole('dialog', { name: 'Image preview' })
    expect(within(dialog).getByRole('img', { name: 'Figure 1 architecture' })).toHaveAttribute(
      'src',
      'blob:lens-cropped-fig1',
    )
  })

  it('re-crops saved selection images with data-pdf-crop attributes via pdfFigureCropper without revoking shared URLs', async () => {
    const cropper = {
      cropFigure: vi.fn().mockResolvedValue('blob:selection-cropped-fig'),
      destroy: vi.fn(),
    }

    const { unmount } = render(
      <PaperReaderLensPanel
        view="notes"
        outlineItems={[]}
        artifacts={[]}
        blocks={[]}
        notes={{}}
        annotations={[
          {
            id: 'selection-pdf-fig',
            anchor: imageAnchor,
            blockIds: ['p0-fig1'],
            selectedText: '[Image: Saved figure]',
            selectedHtml:
              '<img src="blob:stale-previous-session" alt="Saved figure" data-pdf-crop-page="0" data-pdf-crop-bbox="10,20,210,120">',
            noteText: 'Key chart',
            color: 'blue',
            createdAt: 2,
          },
        ]}
        boardItems={[]}
        handoffCard={{ tags: [], remarks: '' }}
        baseImagePath="/api/paper_reader/task/task-1/file/"
        pdfFigureCropper={cropper}
        mineruPageSizes={{ 0: { width: 600, height: 800 } }}
        onJumpToBlock={vi.fn()}
        onSaveNote={vi.fn()}
        onAddToBoard={vi.fn()}
        onRemoveFromBoard={vi.fn()}
        onMoveBoardItem={vi.fn()}
        onUpdateHandoffCard={vi.fn()}
      />,
    )

    const img = screen.getByRole('button', { name: 'Zoom image: Saved figure' })
    await waitFor(() => expect(img).toHaveAttribute('src', 'blob:selection-cropped-fig'))
    expect(cropper.cropFigure).toHaveBeenCalledWith({
      pageIndex: 0,
      bbox: [10, 20, 210, 120],
      pageSize: { width: 600, height: 800 },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Maximize selection note' }))
    const noteDialog = screen.getByRole('dialog', { name: 'Selection note' })
    const expandedImg = within(noteDialog).getByRole('button', { name: 'Zoom image: Saved figure' })
    await waitFor(() => expect(expandedImg).toHaveAttribute('src', 'blob:selection-cropped-fig'))

    unmount()
    expect(revokeObjectURL).not.toHaveBeenCalledWith('blob:selection-cropped-fig')
  })

  it('keeps the canonical selection image source when the crop effect reruns', async () => {
    const canonicalSrc = 'https://api.example.test/api/paper_reader/task/task-1/file/diagram.png'
    const onPreviewImage = vi.fn()
    const props = {
      view: 'notes' as const,
      outlineItems: [],
      artifacts: [],
      blocks: [],
      notes: {},
      annotations: [
        {
          id: 'selection-1',
          anchor: imageAnchor,
          blockIds: ['image-1'],
          selectedText: '[Image: diagram]',
          selectedHtml: `<img src="${canonicalSrc}" alt="diagram">`,
          noteText: '',
          color: 'yellow' as const,
          createdAt: 1,
        },
      ],
      boardItems: [],
      handoffCard: { tags: [], remarks: '' },
      baseImagePath: 'https://api.example.test/api/paper_reader/task/task-1/file/',
      onJumpToBlock: vi.fn(),
      onSaveNote: vi.fn(),
      onAddToBoard: vi.fn(),
      onRemoveFromBoard: vi.fn(),
      onMoveBoardItem: vi.fn(),
      onUpdateHandoffCard: vi.fn(),
      onPreviewImage,
    }

    const { rerender } = render(<PaperReaderLensPanel {...props} pdfFigureCropper={null} />)
    const firstImage = screen.getByRole('button', { name: 'Zoom image: diagram' })
    await waitFor(() => expect(firstImage).toHaveAttribute('src', 'blob:restored-selection-1'))

    rerender(
      <PaperReaderLensPanel
        {...props}
        pdfFigureCropper={{ cropFigure: vi.fn(), destroy: vi.fn() }}
      />,
    )
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Zoom image: diagram' })).toHaveAttribute(
        'src',
        'blob:restored-selection-2',
      ),
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:restored-selection-1')

    const reloadedImage = screen.getByRole('button', { name: 'Zoom image: diagram' })
    expect(reloadedImage).toHaveAttribute('data-image-preview-source', canonicalSrc)
    fireEvent.click(reloadedImage)
    expect(onPreviewImage).toHaveBeenCalledWith(
      expect.objectContaining({
        src: 'blob:restored-selection-2',
        sourceUrl: canonicalSrc,
      }),
    )
  })

  it('shows table text alongside the alert when a lens artifact image fails', () => {
    const tableBlocks = [
      {
        id: 'p1-t1',
        pageIndex: 1,
        type: 'table' as const,
        bbox: [70, 44, 525, 263] as [number, number, number, number],
        text: 'Model BLEU 28.4 full table text',
        imagePath: 'https://cdn.example.com/table.jpg',
      },
    ]

    render(
      <PaperReaderLensPanel
        view="figures"
        outlineItems={[]}
        artifacts={buildPaperReaderArtifacts(tableBlocks)}
        blocks={tableBlocks}
        notes={{}}
        annotations={[]}
        boardItems={[]}
        handoffCard={{ tags: [], remarks: '' }}
        baseImagePath="/api/paper_reader/task/task-1/file/"
        onJumpToBlock={vi.fn()}
        onSaveNote={vi.fn()}
        onAddToBoard={vi.fn()}
        onRemoveFromBoard={vi.fn()}
        onMoveBoardItem={vi.fn()}
        onUpdateHandoffCard={vi.fn()}
      />,
    )

    fireEvent.error(screen.getByRole('img', { name: 'Model BLEU 28.4 full table text' }))
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Failed to load image')
    expect(alert).toHaveTextContent('Model BLEU 28.4 full table text')
  })

  it('crops table artifacts with imagePath from the PDF instead of loading external CDN URLs', async () => {
    const cropper: PdfFigureCropper = {
      cropFigure: vi.fn().mockResolvedValue('blob:cropped-table'),
      destroy: vi.fn(),
    }
    const tableBlocks: MineruLayoutBlock[] = [
      {
        id: 'p6-t1',
        pageIndex: 6,
        type: 'table',
        bbox: [70, 44, 525, 263],
        text: 'Table 1 Results',
        imagePath: 'https://cdn-mineru.openxlab.org.cn/result/expired/table.jpg',
      },
    ]

    render(
      <PaperReaderLensPanel
        view="figures"
        outlineItems={[]}
        artifacts={buildPaperReaderArtifacts(tableBlocks)}
        blocks={tableBlocks}
        notes={{}}
        annotations={[]}
        boardItems={[]}
        handoffCard={{ tags: [], remarks: '' }}
        baseImagePath="/api/paper_reader/task/task-1/file/"
        pdfFigureCropper={cropper}
        mineruPageSizes={{ 6: { width: 595, height: 841 } }}
        onJumpToBlock={vi.fn()}
        onSaveNote={vi.fn()}
        onAddToBoard={vi.fn()}
        onRemoveFromBoard={vi.fn()}
        onMoveBoardItem={vi.fn()}
        onUpdateHandoffCard={vi.fn()}
      />,
    )

    const img = await screen.findByRole('img', { name: 'Table 1 Results' })
    expect(img).toHaveAttribute('src', 'blob:cropped-table')
    expect(cropper.cropFigure).toHaveBeenCalledWith({
      pageIndex: 6,
      bbox: [70, 44, 525, 263],
      pageSize: { width: 595, height: 841 },
    })
  })

  function renderAnnotation(
    selectedHtml: string,
    overrides: Record<string, unknown> = {},
  ): { onPreviewImage: ReturnType<typeof vi.fn>; unmount: () => void } {
    const onPreviewImage = vi.fn()
    const view = render(
      <PaperReaderLensPanel
        view="notes"
        outlineItems={[]}
        artifacts={[]}
        blocks={[]}
        notes={{}}
        annotations={[
          {
            id: 'selection-image',
            anchor: imageAnchor,
            blockIds: ['image-1'],
            selectedText: '[Image: diagram]',
            selectedHtml,
            noteText: '',
            color: 'yellow',
            createdAt: 1,
          },
        ]}
        boardItems={[]}
        handoffCard={{ tags: [], remarks: '' }}
        baseImagePath="/api/paper_reader/task/task-1/file/"
        onPreviewImage={onPreviewImage}
        onJumpToBlock={vi.fn()}
        onSaveNote={vi.fn()}
        onAddToBoard={vi.fn()}
        onRemoveFromBoard={vi.fn()}
        onMoveBoardItem={vi.fn()}
        onUpdateHandoffCard={vi.fn()}
        {...overrides}
      />,
    )
    return { onPreviewImage, unmount: view.unmount }
  }

  function expectFailedImage(image: HTMLImageElement, onPreviewImage: ReturnType<typeof vi.fn>): void {
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Failed to load image')
    expect(image).toHaveAttribute('alt', 'Cropped diagram')
    expect(image).not.toHaveAttribute('role')
    expect(image).not.toHaveAttribute('tabindex')
    expect(image).not.toHaveAttribute('aria-haspopup')
    expect(image).not.toHaveClass('cursor-zoom-in')
    fireEvent.click(image)
    fireEvent.keyDown(image, { key: 'Enter' })
    fireEvent.keyDown(image, { key: ' ' })
    expect(onPreviewImage).not.toHaveBeenCalled()
  }

  it('shows an alert and removes preview semantics when a crop fails with no fallback address', async () => {
    const cropper = {
      cropFigure: vi.fn().mockRejectedValue(new Error('PDF unavailable')),
      destroy: vi.fn(),
    }
    const { onPreviewImage } = renderAnnotation(
      '<img alt="Cropped diagram" data-pdf-crop-page="0" data-pdf-crop-bbox="10,20,210,120">',
      { pdfFigureCropper: cropper, mineruPageSizes: { 0: { width: 600, height: 800 } } },
    )

    const image = document.querySelector<HTMLImageElement>('[data-paper-lens-image-root] img')
    if (!image) throw new Error('selection image missing')
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expectFailedImage(image, onPreviewImage)
  })

  it('falls back to the original image address when cropping fails', async () => {
    const canonicalSrc = 'https://api.example.test/api/paper_reader/task/task-1/file/diagram.png'
    const cropper = {
      cropFigure: vi.fn().mockRejectedValue(new Error('PDF unavailable')),
      destroy: vi.fn(),
    }
    const { onPreviewImage } = renderAnnotation(
      `<img src="${canonicalSrc}" alt="Cropped diagram" data-pdf-crop-page="0" data-pdf-crop-bbox="10,20,210,120">`,
      { pdfFigureCropper: cropper, mineruPageSizes: { 0: { width: 600, height: 800 } } },
    )

    const image = document.querySelector<HTMLImageElement>('[data-paper-lens-image-root] img')
    if (!image) throw new Error('selection image missing')
    await waitFor(() => expect(image).toHaveAttribute('src', 'blob:restored-selection-1'))
    expect(fetchMock).toHaveBeenCalledWith(canonicalSrc, expect.objectContaining({ credentials: 'include' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    const trigger = screen.getByRole('button', { name: 'Zoom image: Cropped diagram' })
    fireEvent.click(trigger)
    expect(onPreviewImage).toHaveBeenCalledWith(expect.objectContaining({ src: 'blob:restored-selection-1' }))
  })

  it('shows an alert when both authenticated selection image requests return 503', async () => {
    const canonicalSrc = 'https://api.example.test/api/paper_reader/task/task-1/file/diagram.png'
    fetchMock.mockResolvedValue({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      headers: new Headers(),
      text: async () => '{"detail":"unavailable"}',
    })
    const { onPreviewImage } = renderAnnotation(`<img src="${canonicalSrc}" alt="Cropped diagram">`)

    const image = document.querySelector<HTMLImageElement>('[data-paper-lens-image-root] img')
    if (!image) throw new Error('selection image missing')
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expectFailedImage(image, onPreviewImage)
  })

  it('shows an alert when authenticated selection image fetch returns a non-image body', async () => {
    const canonicalSrc = 'https://api.example.test/api/paper_reader/task/task-1/file/diagram.png'
    fetchMock.mockResolvedValueOnce({
      ok: true,
      headers: { get: () => 'text/html' },
      blob: vi.fn().mockResolvedValue(new Blob(['<html></html>'], { type: 'text/html' })),
    })
    const { onPreviewImage } = renderAnnotation(`<img src="${canonicalSrc}" alt="Cropped diagram">`)

    const image = document.querySelector<HTMLImageElement>('[data-paper-lens-image-root] img')
    if (!image) throw new Error('selection image missing')
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expectFailedImage(image, onPreviewImage)
  })

  it('clears the failure alert and restores preview after a native error then load', async () => {
    const { onPreviewImage } = renderAnnotation('<img src="/file/diagram.png" alt="Cropped diagram">')
    const image = screen.getByRole('button', { name: 'Zoom image: Cropped diagram' }) as HTMLImageElement
    fireEvent.error(image)
    expectFailedImage(image, onPreviewImage)

    fireEvent.load(image)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Zoom image: Cropped diagram' })).toBe(image)
    fireEvent.click(image)
    expect(onPreviewImage).toHaveBeenCalledTimes(1)
  })

  it('waits while the PDF manifest is pending before falling back from a crop', async () => {
    const cropper = {
      cropFigure: vi.fn().mockRejectedValue(new Error('PDF unavailable')),
      destroy: vi.fn(),
    }
    const { rerender } = render(
      <PaperReaderLensPanel
        view="notes"
        outlineItems={[]}
        artifacts={[]}
        blocks={[]}
        notes={{}}
        annotations={[
          {
            id: 'selection-image',
            anchor: imageAnchor,
            blockIds: ['image-1'],
            selectedText: '[Image: diagram]',
            selectedHtml: '<img alt="Cropped diagram" data-pdf-crop-page="0" data-pdf-crop-bbox="10,20,210,120">',
            noteText: '',
            color: 'yellow',
            createdAt: 1,
          },
        ]}
        boardItems={[]}
        handoffCard={{ tags: [], remarks: '' }}
        baseImagePath="/api/paper_reader/task/task-1/file/"
        pdfFigureCropper={null}
        pdfPending
        onJumpToBlock={vi.fn()}
        onSaveNote={vi.fn()}
        onAddToBoard={vi.fn()}
        onRemoveFromBoard={vi.fn()}
        onMoveBoardItem={vi.fn()}
        onUpdateHandoffCard={vi.fn()}
      />,
    )

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(cropper.cropFigure).not.toHaveBeenCalled()

    rerender(
      <PaperReaderLensPanel
        view="notes"
        outlineItems={[]}
        artifacts={[]}
        blocks={[]}
        notes={{}}
        annotations={[
          {
            id: 'selection-image',
            anchor: imageAnchor,
            blockIds: ['image-1'],
            selectedText: '[Image: diagram]',
            selectedHtml: '<img alt="Cropped diagram" data-pdf-crop-page="0" data-pdf-crop-bbox="10,20,210,120">',
            noteText: '',
            color: 'yellow',
            createdAt: 1,
          },
        ]}
        boardItems={[]}
        handoffCard={{ tags: [], remarks: '' }}
        baseImagePath="/api/paper_reader/task/task-1/file/"
        pdfFigureCropper={null}
        pdfPending={false}
        onJumpToBlock={vi.fn()}
        onSaveNote={vi.fn()}
        onAddToBoard={vi.fn()}
        onRemoveFromBoard={vi.fn()}
        onMoveBoardItem={vi.fn()}
        onUpdateHandoffCard={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Failed to load image'))
  })

  it('does not show a failure alert when the crop rejects after unmount', async () => {
    let rejectCrop: (reason?: unknown) => void = () => undefined
    const cropper = {
      cropFigure: vi.fn(
        () =>
          new Promise<string>((_resolve, reject) => {
            rejectCrop = reject
          }),
      ),
      destroy: vi.fn(),
    }
    const view = renderAnnotation(
      '<img alt="Cropped diagram" data-pdf-crop-page="0" data-pdf-crop-bbox="10,20,210,120">',
      { pdfFigureCropper: cropper, mineruPageSizes: { 0: { width: 600, height: 800 } } },
    )
    const image = document.querySelector<HTMLImageElement>('[data-paper-lens-image-root] img')
    if (!image) throw new Error('selection image missing')
    view.unmount()
    rejectCrop(new Error('PDF unavailable'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(image.nextElementSibling).toBeNull()
  })

  it('shows the same failure alert in an expanded annotation note', async () => {
    const { onPreviewImage } = renderAnnotation(
      '<img src="/file/diagram.png" alt="Cropped diagram">',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Maximize selection note' }))
    const dialog = screen.getByRole('dialog', { name: 'Selection note' })
    const expandedImage = dialog.querySelector('img')
    if (!expandedImage) throw new Error('expanded image missing')
    fireEvent.error(expandedImage)
    const alert = within(dialog).getByRole('alert')
    expect(alert).toHaveTextContent('Failed to load image')
    expect(expandedImage).toHaveAttribute('alt', 'Cropped diagram')
    expect(expandedImage).not.toHaveAttribute('role')
    fireEvent.click(expandedImage)
    fireEvent.keyDown(expandedImage, { key: 'Enter' })
    expect(onPreviewImage).not.toHaveBeenCalled()
  })
})

describe('PaperReaderLensPanel lost positions', () => {
  function annotation(id: string, anchor: PaperReaderSelectionAnchor | null): PaperReaderSelectionAnnotation {
    return {
      id,
      anchor,
      blockIds: ['p1-b1'],
      selectedText: `quote ${id}`,
      selectedHtml: `<p>quote ${id}</p>`,
      noteText: `note ${id}`,
      color: 'yellow',
      createdAt: 1,
    }
  }

  const anchor: PaperReaderSelectionAnchor = {
    start: { blockId: 'p1-b1', part: 'source', offset: 0, text: 'quote' },
    end: { blockId: 'p1-b1', part: 'source', offset: 5, text: 'quote' },
  }

  function renderNotes(
    annotations: PaperReaderSelectionAnnotation[],
    overrides: Partial<ComponentProps<typeof PaperReaderLensPanel>> = {},
  ): { cards: HTMLElement[]; onJumpToBlock: ReturnType<typeof vi.fn> } {
    const onJumpToBlock = vi.fn()
    render(
      <PaperReaderLensPanel
        view="notes"
        outlineItems={[]}
        artifacts={[]}
        blocks={[]}
        notes={{}}
        annotations={annotations}
        boardItems={[]}
        handoffCard={{ tags: [], remarks: '' }}
        baseImagePath="/api/paper_reader/task/task-1/file/"
        onJumpToBlock={onJumpToBlock}
        onSaveNote={vi.fn()}
        onAddToBoard={vi.fn()}
        onRemoveFromBoard={vi.fn()}
        onMoveBoardItem={vi.fn()}
        onUpdateHandoffCard={vi.fn()}
        {...overrides}
      />,
    )
    return { cards: screen.getAllByTestId('paper-reader-selection-annotation'), onJumpToBlock }
  }

  it('labels a null anchor and a listed id as lost, keeps their text and offers deletion', () => {
    const onRemoveAnnotation = vi.fn()
    const { cards } = renderNotes([annotation('null-anchor', null), annotation('changed-text', anchor)], {
      lostAnnotationIds: new Set(['changed-text']),
      onRemoveAnnotation,
    })

    for (const [index, id] of ['null-anchor', 'changed-text'].entries()) {
      const card = within(cards[index])
      expect(card.getByText('Position lost')).toBeInTheDocument()
      expect(
        card.getByText(
          'This text cannot be found in the current parse result or translation. Please annotate the text again.',
        ),
      ).toBeInTheDocument()
      expect(card.getByText(`quote ${id}`)).toBeInTheDocument()
      expect(card.getByText(`note ${id}`)).toBeInTheDocument()
      expect(card.queryByRole('button', { name: 'Locate selection note' })).not.toBeInTheDocument()
      fireEvent.click(card.getByRole('button', { name: `Delete annotation quote ${id}` }))
      expect(onRemoveAnnotation).toHaveBeenLastCalledWith(id)
    }
    expect(onRemoveAnnotation).toHaveBeenCalledTimes(2)
  })

  it('keeps Locate, offers deletion beside it and shows no lost label on an annotation with a valid position', () => {
    const onRemoveAnnotation = vi.fn()
    const { cards, onJumpToBlock } = renderNotes([annotation('valid', anchor)], {
      lostAnnotationIds: new Set(['another']),
      onRemoveAnnotation,
    })

    const card = within(cards[0])
    expect(card.queryByText('Position lost')).not.toBeInTheDocument()
    fireEvent.click(card.getByRole('button', { name: 'Locate selection note' }))
    expect(onJumpToBlock).toHaveBeenCalledWith('p1-b1')
    fireEvent.click(card.getByRole('button', { name: 'Delete annotation and highlight quote valid' }))
    expect(onRemoveAnnotation).toHaveBeenCalledWith('valid')
  })

  it('names deletion without highlight wording for a valid annotation with no color', () => {
    const onRemoveAnnotation = vi.fn()
    const plain = { ...annotation('plain', anchor), color: undefined }
    const { cards } = renderNotes([plain], { onRemoveAnnotation })

    const card = within(cards[0])
    expect(card.queryByRole('button', { name: /and highlight/ })).not.toBeInTheDocument()
    fireEvent.click(card.getByRole('button', { name: 'Delete annotation quote plain' }))
    expect(onRemoveAnnotation).toHaveBeenCalledWith('plain')
  })

  it('offers deletion for a valid annotation without a target block', () => {
    const onRemoveAnnotation = vi.fn()
    const noBlock = { ...annotation('no-block', anchor), blockIds: [] }
    const { cards } = renderNotes([noBlock], { onRemoveAnnotation })

    const card = within(cards[0])
    expect(card.queryByRole('button', { name: 'Locate selection note' })).not.toBeInTheDocument()
    fireEvent.click(card.getByRole('button', { name: 'Delete annotation and highlight quote no-block' }))
    expect(onRemoveAnnotation).toHaveBeenCalledWith('no-block')
  })

  it('shows no delete button on a valid annotation when removal is unavailable', () => {
    const { cards } = renderNotes([annotation('valid', anchor)])

    const card = within(cards[0])
    expect(card.getByRole('button', { name: 'Locate selection note' })).toBeInTheDocument()
    expect(card.queryByRole('button', { name: /^Delete annotation/ })).not.toBeInTheDocument()
  })
})

describe('PaperReaderLensPanel block notes', () => {
  const blocks = [
    {
      id: 'p1-b1',
      pageIndex: 0,
      type: 'text' as const,
      bbox: [0, 0, 10, 10] as [number, number, number, number],
      text: 'Linked paper paragraph',
    },
  ]

  function renderBlockNotes(notes: Record<string, string>) {
    return render(
      <PaperReaderLensPanel
        view="notes"
        outlineItems={[]}
        artifacts={[]}
        blocks={blocks}
        notes={notes}
        annotations={[]}
        boardItems={[]}
        handoffCard={{ tags: [], remarks: '' }}
        baseImagePath="/api/paper_reader/task/task-1/file/"
        onJumpToBlock={vi.fn()}
        onSaveNote={vi.fn()}
        onAddToBoard={vi.fn()}
        onRemoveFromBoard={vi.fn()}
        onMoveBoardItem={vi.fn()}
        onUpdateHandoffCard={vi.fn()}
      />,
    )
  }

  it('keeps the typed text when the block note changes to another note from outside', () => {
    const { rerender } = renderBlockNotes({ 'p1-b1': 'Saved note' })
    const editor = screen.getByLabelText('Edit note for Linked paper paragraph') as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: 'Typed text' } })

    rerender(
      <PaperReaderLensPanel
        view="notes"
        outlineItems={[]}
        artifacts={[]}
        blocks={blocks}
        notes={{ 'p1-b1': 'External note' }}
        annotations={[]}
        boardItems={[]}
        handoffCard={{ tags: [], remarks: '' }}
        baseImagePath="/api/paper_reader/task/task-1/file/"
        onJumpToBlock={vi.fn()}
        onSaveNote={vi.fn()}
        onAddToBoard={vi.fn()}
        onRemoveFromBoard={vi.fn()}
        onMoveBoardItem={vi.fn()}
        onUpdateHandoffCard={vi.fn()}
      />,
    )

    expect(editor.value).toContain('Typed text')
    expect(editor.value).toContain('External note')
  })
})

describe('PaperReaderLensPanel pins and localized labels', () => {
  const figureBlock = {
    id: 'p1-fig1',
    pageIndex: 1,
    type: 'image' as const,
    bbox: [10, 20, 210, 120] as [number, number, number, number],
    text: 'Figure 1 architecture',
  }
  const noteBlocksFixture = [
    {
      id: 'p1-b1',
      pageIndex: 0,
      type: 'text' as const,
      bbox: [0, 0, 10, 10] as [number, number, number, number],
      text: 'Linked paper paragraph',
    },
    {
      id: 'p2-b2',
      pageIndex: 1,
      type: 'text' as const,
      bbox: [0, 0, 10, 10] as [number, number, number, number],
      text: 'Second paragraph',
    },
  ]

  function boardItem(id: string, blockId: string): PaperReaderBoardItem {
    return { id, blockId, kind: 'text', title: 'Pinned', text: '', pageIndex: 0, createdAt: 1 }
  }

  function baseProps(overrides: Partial<ComponentProps<typeof PaperReaderLensPanel>> = {}) {
    return {
      view: 'figures' as const,
      outlineItems: [],
      artifacts: [],
      blocks: [],
      notes: {},
      annotations: [],
      boardItems: [],
      handoffCard: { tags: [], remarks: '' },
      baseImagePath: '/api/paper_reader/task/task-1/file/',
      onJumpToBlock: vi.fn(),
      onSaveNote: vi.fn(),
      onAddToBoard: vi.fn(),
      onRemoveFromBoard: vi.fn(),
      onMoveBoardItem: vi.fn(),
      onUpdateHandoffCard: vi.fn(),
      ...overrides,
    }
  }

  it('unpins a pinned figure card by removing every board item for its block', () => {
    setTestLanguage('en')
    const onRemoveFromBoard = vi.fn()
    const onAddToBoard = vi.fn()
    render(
      <PaperReaderLensPanel
        {...baseProps({
          view: 'figures',
          artifacts: buildPaperReaderArtifacts([figureBlock]),
          boardItems: [boardItem('fig-a', 'p1-fig1'), boardItem('fig-b', 'p1-fig1')],
          onRemoveFromBoard,
          onAddToBoard,
        })}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Unpin' }))
    expect(onRemoveFromBoard.mock.calls.map(([itemId]) => itemId)).toEqual(['fig-a', 'fig-b'])
    expect(onAddToBoard).not.toHaveBeenCalled()
  })

  it('shows Pin on an unpinned figure card and pins the artifact', () => {
    setTestLanguage('en')
    const onAddToBoard = vi.fn()
    const onRemoveFromBoard = vi.fn()
    render(
      <PaperReaderLensPanel
        {...baseProps({
          view: 'figures',
          artifacts: buildPaperReaderArtifacts([figureBlock]),
          onAddToBoard,
          onRemoveFromBoard,
        })}
      />,
    )

    expect(screen.queryByRole('button', { name: 'Unpin' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }))
    expect(onAddToBoard).toHaveBeenCalledWith('p1-fig1')
    expect(onRemoveFromBoard).not.toHaveBeenCalled()
  })

  it('unpins a pinned paragraph note and keeps its unsaved text', () => {
    setTestLanguage('en')
    const onRemoveFromBoard = vi.fn()
    const onSaveNote = vi.fn()
    render(
      <PaperReaderLensPanel
        {...baseProps({
          view: 'notes',
          blocks: noteBlocksFixture,
          notes: { 'p1-b1': 'Saved note' },
          boardItems: [boardItem('note-a', 'p1-b1')],
          onRemoveFromBoard,
          onSaveNote,
        })}
      />,
    )

    const editor = screen.getByLabelText('Edit note for Linked paper paragraph') as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: 'Unsaved draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Unpin' }))

    expect(onRemoveFromBoard).toHaveBeenCalledWith('note-a')
    expect(editor.value).toBe('Unsaved draft')
    expect(onSaveNote).not.toHaveBeenCalled()
  })

  it('shows Pin on an unpinned paragraph note and pins it with its text', () => {
    setTestLanguage('en')
    const onAddToBoard = vi.fn()
    render(
      <PaperReaderLensPanel
        {...baseProps({
          view: 'notes',
          blocks: noteBlocksFixture,
          notes: { 'p1-b1': 'Saved note' },
          onAddToBoard,
        })}
      />,
    )

    expect(screen.queryByRole('button', { name: 'Unpin' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }))
    expect(onAddToBoard).toHaveBeenCalledWith('p1-b1', 'Saved note')
  })

  function renderSelectionAnnotation(blockIds: string[], boardItems: PaperReaderBoardItem[]) {
    const onRemoveFromBoard = vi.fn()
    render(
      <PaperReaderLensPanel
        {...baseProps({
          view: 'notes',
          annotations: [
            {
              id: 'selection-1',
              anchor: {
                start: { blockId: blockIds[0] ?? 'p1-b1', part: 'source', offset: 0, text: 'quote' },
                end: { blockId: blockIds[0] ?? 'p1-b1', part: 'source', offset: 5, text: 'quote' },
              },
              blockIds,
              selectedText: 'quote',
              selectedHtml: '<p>quote</p>',
              noteText: 'annotation note',
              color: 'yellow',
              createdAt: 1,
            },
          ],
          boardItems,
          onRemoveFromBoard,
        })}
      />,
    )
    return { onRemoveFromBoard }
  }

  it('unpins a selection note when its first block is pinned', () => {
    setTestLanguage('en')
    const { onRemoveFromBoard } = renderSelectionAnnotation(
      ['p1-b1', 'p2-b2'],
      [boardItem('ann-a', 'p1-b1'), boardItem('ann-b', 'p1-b1'), boardItem('later', 'p2-b2')],
    )

    fireEvent.click(screen.getByRole('button', { name: 'Unpin' }))
    expect(onRemoveFromBoard.mock.calls.map(([itemId]) => itemId)).toEqual(['ann-a', 'ann-b'])
  })

  it('shows no Unpin on a selection note when only a later block is pinned', () => {
    setTestLanguage('en')
    renderSelectionAnnotation(['p1-b1', 'p2-b2'], [boardItem('later', 'p2-b2')])

    expect(screen.queryByRole('button', { name: 'Unpin' })).not.toBeInTheDocument()
  })

  it('renders the figures view with Chinese labels and fallback titles', () => {
    setTestLanguage('zh')
    const artifacts = buildPaperReaderArtifacts([
      { ...figureBlock, id: 'p1-fig1', pageIndex: 1, text: '' },
      {
        id: 'p2-t1',
        pageIndex: 2,
        type: 'table',
        bbox: [10, 10, 100, 100],
        text: 'Results',
      },
    ])
    render(
      <PaperReaderLensPanel
        {...baseProps({
          view: 'figures',
          artifacts,
          boardItems: [boardItem('pinned', 'p1-fig1')],
        })}
      />,
    )

    expect(screen.getAllByText('第 2 页的图片').length).toBeGreaterThan(0)
    expect(screen.getByText('图片 · 第 2 页')).toBeInTheDocument()
    expect(screen.getByText('表格 · 第 3 页')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '定位 第 2 页的图片' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '定位 Results' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '定位' })).toHaveLength(2)
    expect(screen.getByRole('button', { name: '取消固定' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '固定' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^(Pin|Unpin|Locate|Preview)/ })).not.toBeInTheDocument()
  })

  it('renders the notes view with Chinese labels and no English buttons', () => {
    setTestLanguage('zh')
    render(
      <PaperReaderLensPanel
        {...baseProps({
          view: 'notes',
          blocks: noteBlocksFixture,
          notes: { 'p1-b1': 'Saved note', 'p2-b2': 'Second note' },
          annotations: [
            {
              id: 'selection-1',
              anchor: {
                start: { blockId: 'p1-b1', part: 'source', offset: 0, text: 'quote' },
                end: { blockId: 'p1-b1', part: 'source', offset: 5, text: 'quote' },
              },
              blockIds: ['p1-b1'],
              selectedText: 'quote',
              selectedHtml: '<p>quote</p>',
              noteText: 'annotation note',
              color: 'yellow',
              createdAt: 1,
            },
          ],
          boardItems: [boardItem('note-a', 'p1-b1')],
          onRemoveAnnotation: vi.fn(),
        })}
      />,
    )

    expect(screen.getByLabelText('编辑 Linked paper paragraph 的批注')).toBeInTheDocument()
    expect(screen.getByLabelText('编辑 Second paragraph 的批注')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '定位批注' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '定位' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: '取消固定' })).toHaveLength(2)
    expect(screen.getByRole('button', { name: '固定' })).toBeInTheDocument()
    expect(screen.getAllByText('第 1 页').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /^(Pin|Unpin|Locate|Delete|Maximize|Edit)/ })).not.toBeInTheDocument()
  })
})
