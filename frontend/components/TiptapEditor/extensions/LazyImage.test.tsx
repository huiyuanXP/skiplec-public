import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanImageLoadFailures } from '@/lib/imagePreviewTrigger'
import { cloneNoteContents } from '@/lib/noteOverlay'
import { authFetch } from '@/services/api'
import { TiptapEditor } from '../index'

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  API_BASE_URL: 'https://api.example.test',
  authFetch: vi.fn(),
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const src = 'https://api.example.test/diagram.png'
const content = `<p>Figure <img src="${src}" alt="Diagram" title="Figure 1"></p>`

afterEach(() => {
  vi.unstubAllGlobals()
  vi.mocked(authFetch).mockReset()
})

describe('lazy image in a whole-note selection', () => {
  it.each(['offscreen', 'loading', 'loaded', 'failed'])('keeps exactly one original image when %s', async (state) => {
    let enterViewport: () => void
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
        observe(target: Element) {
          if (target.closest('.lazy-image-wrapper')) {
            enterViewport = () => this.callback([{ isIntersecting: true }])
          }
        }
        disconnect() {}
      },
    )
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL() {
          return 'blob:diagram'
        }
        static revokeObjectURL() {}
      },
    )
    if (state === 'loaded') {
      vi.mocked(authFetch).mockResolvedValue(new Response('image', { headers: { 'Content-Type': 'image/png' } }))
    } else if (state === 'failed') {
      vi.mocked(authFetch).mockResolvedValue(new Response('not an image'))
    } else {
      vi.mocked(authFetch).mockReturnValue(new Promise(() => {}))
    }

    const { container } = render(<TiptapEditor lazyImages content={content} showToolbar={false} />)
    await waitFor(() => expect(enterViewport).toBeDefined())
    const editor = container.querySelector('.tiptap')
    if (!editor) throw new Error('Missing editor DOM')
    expect(authFetch).not.toHaveBeenCalled()
    if (state !== 'offscreen') {
      act(() => enterViewport())
      expect(authFetch).toHaveBeenCalledWith(src, expect.anything())
    }
    if (state === 'loaded') {
      const image = await screen.findByAltText('Diagram')
      expect(image).toHaveAttribute('src', 'blob:diagram')
      fireEvent.load(image)
    } else if (state === 'failed') {
      expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load image')
    }

    const range = document.createRange()
    range.selectNodeContents(editor)
    const selection = cloneNoteContents(range)
    cleanImageLoadFailures(selection)

    const images = selection.querySelectorAll('img')
    expect(images).toHaveLength(1)
    expect(images[0]).toHaveAttribute('src', src)
    expect(images[0]).toHaveAttribute('alt', 'Diagram')
    expect(images[0]).toHaveAttribute('title', 'Figure 1')
    expect(selection.textContent).toBe('Figure ')
  })
})
