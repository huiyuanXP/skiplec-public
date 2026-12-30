import { I18nextProvider } from 'react-i18next'
import { createLocaleI18n, errorCases } from '@/test/localeI18n'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReadingActionId } from '../lib/actions/types'
import userEvent from '@testing-library/user-event'
import Panzoom from '@panzoom/panzoom'
import { ImagePreviewDialog } from './ImagePreviewDialog'
import { ImageActionError } from '../lib/imageActions'
import { DEFAULT_TOOLBAR_PREFERENCES } from '../lib/toolbarPreferences'

const panzoomInstance = vi.hoisted(() => ({
  destroy: vi.fn(),
  zoomWithWheel: vi.fn(),
  zoomIn: vi.fn(),
  zoomOut: vi.fn(),
}))

vi.mock('@panzoom/panzoom', () => ({
  default: vi.fn(() => panzoomInstance),
}))

const copyImageSourceMock = vi.hoisted(() => vi.fn())
const downloadImageSourceMock = vi.hoisted(() => vi.fn())
vi.mock('../lib/imageActions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/imageActions')>()
  return { ...actual, copyImageSource: copyImageSourceMock, downloadImageSource: downloadImageSourceMock }
})

const toolbarPreferences = vi.hoisted(() => ({
  current: { version: 1, top: [], floating: [], hidden: [] as string[] },
}))
const useToolbarPreferencesMock = vi.hoisted(() =>
  vi.fn(() => ({
    preferences: toolbarPreferences.current,
    loading: false,
    error: null,
    savePreferences: vi.fn(),
    resetPreferences: vi.fn(),
    refresh: vi.fn(),
  })),
)
vi.mock('../hooks/useToolbarPreferences', () => ({
  useToolbarPreferences: useToolbarPreferencesMock,
}))

describe('ImagePreviewDialog', () => {
  beforeEach(() => {
    useToolbarPreferencesMock.mockClear()
    toolbarPreferences.current = { version: 1, top: [], floating: [], hidden: [] }
    copyImageSourceMock.mockReset().mockResolvedValue(undefined)
    downloadImageSourceMock.mockReset().mockResolvedValue(undefined)
  })

  it('does not read shared preferences while the preview is closed', () => {
    render(<ImagePreviewDialog image={null} onClose={vi.fn()} />)
    expect(useToolbarPreferencesMock).not.toHaveBeenCalled()
  })

  it('uses Panzoom for wheel zoom and closes on Escape', () => {
    const onClose = vi.fn()
    render(<ImagePreviewDialog image={{ src: '/figure.png', alt: 'figure' }} onClose={onClose} />)

    const dialog = screen.getByRole('dialog', { name: 'Image preview' })
    expect(dialog).toBeInTheDocument()
    expect(dialog.parentElement).toBe(document.body)
    expect(Panzoom).toHaveBeenCalled()
    expect(Panzoom).toHaveBeenCalledWith(
      expect.any(HTMLDivElement),
      expect.objectContaining({
        minScale: 0.2,
        maxScale: 8,
        panOnlyWhenZoomed: true,
      }),
    )
    expect(screen.getByRole('img', { name: 'figure' })).toHaveClass('max-h-[calc(100vh-96px)]')

    fireEvent.wheel(screen.getByRole('img', { name: 'figure' }), { deltaY: -100 })
    expect(panzoomInstance.zoomWithWheel).toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('claims Escape before document listeners see it', () => {
    const onClose = vi.fn()
    const documentEscape = vi.fn()
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) documentEscape()
    }
    document.addEventListener('keydown', handler)
    try {
      render(<ImagePreviewDialog image={{ src: '/figure.png', alt: 'figure' }} onClose={onClose} />)
      const notPrevented = fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(notPrevented).toBe(false)
      expect(onClose).toHaveBeenCalledTimes(1)
      expect(documentEscape).not.toHaveBeenCalled()
    } finally {
      document.removeEventListener('keydown', handler)
    }
  })

  it('zooms a viewport-aligned canvas so wheel focal points include the centered image offset', () => {
    render(<ImagePreviewDialog image={{ src: '/figure.png', alt: 'figure' }} onClose={vi.fn()} />)

    const canvas = screen.getByTestId('image-preview-panzoom-canvas')
    const image = screen.getByRole('img', { name: 'figure' })

    expect(canvas).toHaveClass('h-full', 'w-full')
    expect(canvas).toContainElement(image)
    expect(Panzoom).toHaveBeenLastCalledWith(canvas, expect.any(Object))
  })

  it('renders its bottom toolbar from the action registry with zoom and close commands', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<ImagePreviewDialog image={{ src: '/figure.png', alt: 'figure' }} onClose={onClose} />)
    const toolbar = screen.getByRole('toolbar', { name: 'Image actions' })
    expect(within(toolbar).getByRole('button', { name: 'Zoom in' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Zoom out' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Copy image' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Download' })).toBeInTheDocument()
    await user.click(within(toolbar).getByRole('button', { name: 'Zoom in' }))
    await user.click(within(toolbar).getByRole('button', { name: 'Zoom out' }))
    expect(panzoomInstance.zoomIn).toHaveBeenCalled()
    expect(panzoomInstance.zoomOut).toHaveBeenCalled()
    await user.click(within(toolbar).getByRole('button', { name: 'Close image preview' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('uses the shared preferences hook when preferences are omitted and honors an explicit override', () => {
    toolbarPreferences.current = { version: 1, top: [], floating: [], hidden: ['zoom-out', 'close-image'] }
    const { unmount } = render(<ImagePreviewDialog image={{ src: '/figure.png', alt: 'figure' }} onClose={vi.fn()} />)
    const toolbar = screen.getByRole('toolbar', { name: 'Image actions' })
    expect(within(toolbar).getByRole('button', { name: 'Zoom in' })).toBeInTheDocument()
    expect(within(toolbar).queryByRole('button', { name: 'Zoom out' })).not.toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Close image preview' })).toBeInTheDocument()
    unmount()

    render(
      <ImagePreviewDialog
        image={{ src: '/figure.png', alt: 'figure' }}
        onClose={vi.fn()}
        preferences={DEFAULT_TOOLBAR_PREFERENCES}
      />,
    )
    expect(
      within(screen.getByRole('toolbar', { name: 'Image actions' })).getByRole('button', { name: 'Zoom out' }),
    ).toBeInTheDocument()
  })

  it('focuses the first toolbar action on open and returns focus to the opener on close', () => {
    const opener = document.createElement('button')
    opener.textContent = 'Open figure'
    document.body.appendChild(opener)
    opener.focus()
    try {
      const view = render(<ImagePreviewDialog image={{ src: '/figure.png', alt: 'figure' }} onClose={vi.fn()} />)
      const toolbar = screen.getByRole('toolbar', { name: 'Image actions' })
      expect(within(toolbar).getAllByRole('button')[0]).toHaveFocus()
      view.rerender(<ImagePreviewDialog image={null} onClose={vi.fn()} />)
      expect(opener).toHaveFocus()
    } finally {
      opener.remove()
    }
  })

  it('keeps Tab and Shift+Tab inside the modal image preview', () => {
    render(<ImagePreviewDialog image={{ src: '/figure.png', alt: 'figure' }} onClose={vi.fn()} />)
    const dialog = screen.getByRole('dialog', { name: 'Image preview' })
    const toolbar = screen.getByRole('toolbar', { name: 'Image actions' })
    const first = within(toolbar).getAllByRole('button')[0]
    expect(first).toHaveFocus()
    const last = document.createElement('button')
    last.textContent = 'Last focusable'
    dialog.append(last)

    last.focus()
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(first).toHaveFocus()

    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()
  })

  it('adds caller-provided lightbox actions and runs their commands', async () => {
    const user = userEvent.setup()
    const addToBoard = vi.fn()
    const explainImage = vi.fn()
    render(
      <ImagePreviewDialog
        image={{ src: '/figure.png', alt: 'figure', blockId: 'p1-fig' }}
        onClose={vi.fn()}
        panel="paper"
        capabilities={new Set<ReadingActionId>(['add-to-board', 'explain-image'])}
        commands={{ addToBoard, explainImage }}
      />,
    )
    const toolbar = screen.getByRole('toolbar', { name: 'Image actions' })
    await user.click(within(toolbar).getByRole('button', { name: 'Add to board' }))
    await user.click(within(toolbar).getByRole('button', { name: 'Explain this image' }))
    expect(addToBoard).toHaveBeenCalled()
    expect(explainImage).toHaveBeenCalled()
  })

  it('orders note and paper preview toolbars by the registry', () => {
    const { unmount } = render(
      <ImagePreviewDialog
        image={{ src: '/figure.png', alt: 'figure' }}
        onClose={vi.fn()}
        panel="note"
        capabilities={new Set<ReadingActionId>(['explain-image', 'ask-vibe'])}
      />,
    )
    expect(
      within(screen.getByRole('toolbar', { name: 'Image actions' }))
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual([
      'Zoom out',
      'Zoom in',
      'Explain this image',
      'Ask Vibe',
      'Copy image',
      'Download',
      'Close image preview',
    ])
    unmount()

    render(
      <ImagePreviewDialog
        image={{ src: '/figure.png', alt: 'figure', blockId: 'p1-fig' }}
        onClose={vi.fn()}
        panel="paper"
        capabilities={new Set<ReadingActionId>(['add-to-board', 'explain-image'])}
      />,
    )
    expect(
      within(screen.getByRole('toolbar', { name: 'Image actions' }))
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual([
      'Zoom out',
      'Zoom in',
      'Add to board',
      'Explain this image',
      'Copy image',
      'Download',
      'Close image preview',
    ])
  })

  it('keeps Ask Vibe in the preview when the settings page turns it off for the top and floating toolbars', () => {
    const withoutAskVibe = (ids: readonly ReadingActionId[]) => ids.filter((id) => id !== 'ask-vibe')
    render(
      <ImagePreviewDialog
        image={{ src: '/figure.png', alt: 'figure' }}
        onClose={vi.fn()}
        panel="note"
        capabilities={new Set<ReadingActionId>(['ask-vibe'])}
        preferences={{
          ...DEFAULT_TOOLBAR_PREFERENCES,
          top: withoutAskVibe(DEFAULT_TOOLBAR_PREFERENCES.top),
          floating: withoutAskVibe(DEFAULT_TOOLBAR_PREFERENCES.floating),
        }}
      />,
    )
    expect(screen.getByRole('button', { name: 'Ask Vibe' })).toBeInTheDocument()
  })

  it('closes on a backdrop click but stays open while dragging or clicking the image', () => {
    const onClose = vi.fn()
    render(<ImagePreviewDialog image={{ src: '/figure.png', alt: 'figure' }} onClose={onClose} />)
    const canvas = screen.getByTestId('image-preview-panzoom-canvas')
    const image = screen.getByRole('img', { name: 'figure' })
    const pointerDown = (target: Element, clientX: number, clientY: number) => {
      fireEvent(target, new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX, clientY }))
    }

    pointerDown(image, 10, 10)
    fireEvent.click(image, { clientX: 10, clientY: 10 })
    expect(onClose).not.toHaveBeenCalled()

    pointerDown(canvas, 10, 10)
    fireEvent.click(canvas, { clientX: 40, clientY: 40 })
    expect(onClose).not.toHaveBeenCalled()

    pointerDown(canvas, 10, 10)
    fireEvent.click(canvas, { clientX: 12, clientY: 11 })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('returns focus to an explicit opener even when it was replaced in the DOM', () => {
    const focused = document.createElement('button')
    const opener = document.createElement('button')
    const replacement = document.createElement('button')
    document.body.append(focused, opener, replacement)
    focused.focus()
    try {
      const view = render(
        <ImagePreviewDialog
          image={{ src: '/figure.png', alt: 'figure', opener }}
          onClose={vi.fn()}
          resolveOpener={() => replacement}
        />,
      )
      opener.remove()
      view.rerender(<ImagePreviewDialog image={null} onClose={vi.fn()} resolveOpener={() => replacement} />)
      expect(replacement).toHaveFocus()
    } finally {
      focused.remove()
      opener.remove()
      replacement.remove()
    }
  })

  it('shows an alert when the preview image fails to load', () => {
    render(<ImagePreviewDialog image={{ src: '/missing.png', alt: 'figure' }} onClose={vi.fn()} />)
    fireEvent.error(screen.getByRole('img', { name: 'figure' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load image')
    expect(screen.queryByRole('img', { name: 'figure' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Close image preview' })).toBeInTheDocument()
  })

  it('falls back to the canonical source when a remounted image blob is gone', async () => {
    copyImageSourceMock.mockRejectedValueOnce(
      new ImageActionError('Image could not be loaded', { sourceReadFailure: true }),
    )
    downloadImageSourceMock.mockRejectedValueOnce(
      new ImageActionError('Download failed', { sourceReadFailure: true }),
    )
    render(
      <ImagePreviewDialog
        image={{ src: 'blob:revoked', sourceUrl: '/api/figure.png', alt: 'Figure 1' }}
        onClose={vi.fn()}
      />,
    )
    const toolbar = screen.getByRole('toolbar', { name: 'Image actions' })

    fireEvent.click(within(toolbar).getByRole('button', { name: 'Copy image' }))
    await waitFor(() => expect(copyImageSourceMock).toHaveBeenLastCalledWith('/api/figure.png'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    fireEvent.click(within(toolbar).getByRole('button', { name: 'Download' }))
    await waitFor(() => expect(downloadImageSourceMock).toHaveBeenLastCalledWith('/api/figure.png', 'Figure 1'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('ignores a failed action for a previous image and clears a failed preview when the image changes', async () => {
    let rejectCopy: (reason?: unknown) => void = () => undefined
    copyImageSourceMock.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCopy = reject
        }),
    )
    const onClose = vi.fn()
    const view = render(<ImagePreviewDialog image={{ src: '/first.png', alt: 'first' }} onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Copy image' }))
    view.rerender(<ImagePreviewDialog image={{ src: '/second.png', alt: 'second' }} onClose={onClose} />)
    rejectCopy(new ImageActionError('Clipboard permission denied'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    fireEvent.error(screen.getByRole('img', { name: 'second' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load image')
    view.rerender(<ImagePreviewDialog image={{ src: '/third.png', alt: 'third' }} onClose={onClose} />)
    expect(screen.getByRole('img', { name: 'third' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each(errorCases)('explains a copy failure in Chinese for %s', async (message, expected) => {
    copyImageSourceMock.mockRejectedValueOnce(new Error(message))
    render(
      <I18nextProvider i18n={createLocaleI18n('zh')}>
        <ImagePreviewDialog image={{ src: '/figure.png', alt: 'figure' }} onClose={vi.fn()} />
      </I18nextProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: '复制图片' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('shows copy and download failures and clears the alert on retry', async () => {
    copyImageSourceMock.mockRejectedValueOnce(new ImageActionError('Clipboard permission denied'))
    render(<ImagePreviewDialog image={{ src: '/figure.png', alt: 'figure' }} onClose={vi.fn()} />)
    const toolbar = screen.getByRole('toolbar', { name: 'Image actions' })

    fireEvent.click(within(toolbar).getByRole('button', { name: 'Copy image' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Clipboard permission denied')

    fireEvent.click(within(toolbar).getByRole('button', { name: 'Copy image' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(copyImageSourceMock).toHaveBeenCalledWith('/figure.png')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    downloadImageSourceMock.mockRejectedValueOnce(new ImageActionError('Download failed'))
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Download' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Download failed')

    fireEvent.click(within(toolbar).getByRole('button', { name: 'Download' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(downloadImageSourceMock).toHaveBeenCalledWith('/figure.png', 'figure')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
