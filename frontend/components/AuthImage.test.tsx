import { render, screen, waitFor } from '@testing-library/react'
import { AuthImage } from './AuthImage'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// Mock API service
vi.mock('../services/api', async () => {
  const client = await vi.importActual<typeof import('../services/api/client')>('../services/api/client')
  return { API_BASE_URL: 'http://localhost:8000/api', ApiError: client.ApiError, authFetch: client.authFetch }
})

// Global mocks
const mockCreateObjectURL = vi.fn(() => 'blob:mock-url')
const mockRevokeObjectURL = vi.fn()
const mockIntersectionObserver = vi.fn()

describe('AuthImage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.setItem('auth_token', 'mock-token')

    // Mock URL methods
    global.URL.createObjectURL = mockCreateObjectURL
    global.URL.revokeObjectURL = mockRevokeObjectURL

    // Mock IntersectionObserver
    mockIntersectionObserver.mockImplementation((callback, options) => ({
      observe: vi.fn((element) => {
        // Store callback for manual triggering in tests
        element._observerCallback = callback
        element._observerOptions = options
      }),
      disconnect: vi.fn(),
      unobserve: vi.fn(),
      takeRecords: vi.fn(() => []),
      root: null,
      rootMargin: options?.rootMargin || '0px',
      thresholds: [],
    }))
    global.IntersectionObserver = mockIntersectionObserver

    // Mock fetch
    global.fetch = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('Same-origin rendering', () => {
    it('renders standard img tag for same-origin URLs', () => {
      render(<AuthImage src="/images/test.jpg" alt="Test image" />)

      const img = screen.getByRole('img', { name: 'Test image' })
      expect(img).toBeInTheDocument()
      expect(img).toHaveAttribute('src', '/images/test.jpg')
      expect(global.fetch).not.toHaveBeenCalled()
    })

    it('passes loading prop to same-origin img tag', () => {
      render(<AuthImage src="/images/test.jpg" loading="lazy" alt="Test image" />)

      const img = screen.getByRole('img', { name: 'Test image' })
      expect(img).toHaveAttribute('loading', 'lazy')
    })

    it('calls onError for same-origin image failures', () => {
      const onError = vi.fn()
      render(<AuthImage src="/images/test.jpg" onError={onError} alt="Test image" />)

      const img = screen.getByRole('img', { name: 'Test image' })
      img.dispatchEvent(new Event('error'))

      expect(onError).toHaveBeenCalled()
    })
  })

  describe('Cross-origin rendering', () => {
    it('shows placeholder for cross-origin images when loading="lazy" before viewport entry', () => {
      render(
        <AuthImage
          src="http://localhost:8000/api/images/test.jpg"
          loading="lazy"
          width={300}
          height={200}
          alt="Test image"
          title="Figure 1"
        />,
      )

      const placeholder = document.querySelector('.animate-pulse')
      expect(placeholder).toBeInTheDocument()
      expect(placeholder).toHaveAttribute('data-image-replacement')
      expect(placeholder).not.toHaveAttribute('data-image-load-failure')
      expect(placeholder).toHaveAttribute('data-image-src', 'http://localhost:8000/api/images/test.jpg')
      expect(placeholder).toHaveAttribute('data-image-alt', 'Test image')
      expect(placeholder).toHaveAttribute('data-image-title', 'Figure 1')
      expect(placeholder).toHaveStyle({ width: '300px', height: '200px' })
      expect(global.fetch).not.toHaveBeenCalled()
    })

    it('triggers fetch after IntersectionObserver fires', async () => {
      const mockBlob = new Blob(['fake-image'], { type: 'image/jpeg' })
      vi.mocked(global.fetch).mockResolvedValue(
        new Response(mockBlob, {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        }),
      )

      const { container } = render(
        <AuthImage src="http://localhost:8000/api/images/test.jpg" loading="lazy" alt="Test image" />,
      )

      // Initially no fetch
      expect(global.fetch).not.toHaveBeenCalled()

      // Simulate viewport entry
      const observerContainer = container.querySelector('div')
      if (observerContainer && observerContainer._observerCallback) {
        observerContainer._observerCallback([{ isIntersecting: true, target: observerContainer }])
      }

      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:8000/api/images/test.jpg',
          expect.objectContaining({ credentials: 'include' }),
        )
        const init = vi.mocked(global.fetch).mock.calls[0][1] as RequestInit
        expect(new Headers(init.headers).get('Authorization')).toBe('Bearer mock-token')
      })
    })

    it('shows placeholder during loading state', () => {
      vi.mocked(global.fetch).mockImplementation(
        () => new Promise(() => {}), // Never resolves
      )

      const { container } = render(
        <AuthImage
          src="http://localhost:8000/api/images/test.jpg"
          loading="eager"
          width={300}
          height={200}
          alt="Test image"
        />,
      )

      // Trigger fetch immediately (loading="eager")
      const placeholder = container.querySelector('.animate-pulse')
      expect(placeholder).toBeInTheDocument()
    })

    it('shows error state on fetch failure', async () => {
      vi.mocked(global.fetch).mockRejectedValue(new Error('Network error'))

      render(
        <AuthImage src="http://localhost:8000/api/images/test.jpg" loading="eager" alt="Test image" title="Figure 1" />,
      )

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('Failed to load image')
      expect(alert).toHaveTextContent('Test image')
      expect(alert).toHaveClass('select-none')
      expect(alert).toHaveAttribute('data-image-load-failure')
      expect(alert).toHaveAttribute('data-image-replacement')
      expect(alert).toHaveAttribute('data-image-src', 'http://localhost:8000/api/images/test.jpg')
      expect(alert).toHaveAttribute('data-image-alt', 'Test image')
      expect(alert).toHaveAttribute('data-image-title', 'Figure 1')
    })

    it('renders blob URL after successful fetch', async () => {
      const mockBlob = new Blob(['fake-image'], { type: 'image/jpeg' })
      vi.mocked(global.fetch).mockResolvedValue(
        new Response(mockBlob, {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        }),
      )

      mockCreateObjectURL.mockReturnValue('blob:mock-url-123')

      render(<AuthImage src="http://localhost:8000/api/images/test.jpg" loading="eager" alt="Test image" />)

      await waitFor(() => {
        const img = screen.getByRole('img', { name: 'Test image' })
        expect(img).toHaveAttribute('src', 'blob:mock-url-123')
      })

      expect(mockCreateObjectURL).toHaveBeenCalled()
    })

    it('calls onAuthError on auth failure (non-ok response)', async () => {
      vi.mocked(global.fetch).mockResolvedValue(new Response(null, { status: 401 }))

      const onAuthError = vi.fn()
      render(
        <AuthImage
          src="http://localhost:8000/api/images/test.jpg"
          loading="eager"
          onAuthError={onAuthError}
          alt="Test image"
        />,
      )

      await waitFor(() => {
        expect(onAuthError).toHaveBeenCalled()
      })
    })

    it('calls onAuthError on non-image content type', async () => {
      vi.mocked(global.fetch).mockResolvedValue(
        new Response('not an image', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      )

      const onAuthError = vi.fn()
      render(
        <AuthImage
          src="http://localhost:8000/api/images/test.jpg"
          loading="eager"
          onAuthError={onAuthError}
          alt="Test image"
        />,
      )

      await waitFor(() => {
        expect(onAuthError).toHaveBeenCalled()
      })
    })

    it('cleans up blob URLs on unmount', async () => {
      const mockBlob = new Blob(['fake-image'], { type: 'image/jpeg' })
      vi.mocked(global.fetch).mockResolvedValue(
        new Response(mockBlob, {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        }),
      )

      mockCreateObjectURL.mockReturnValue('blob:mock-url-456')

      const { unmount } = render(
        <AuthImage src="http://localhost:8000/api/images/test.jpg" loading="eager" alt="Test image" />,
      )

      await waitFor(() => {
        expect(mockCreateObjectURL).toHaveBeenCalled()
      })

      unmount()

      expect(mockRevokeObjectURL).toHaveBeenCalledWith('blob:mock-url-456')
    })
  })

  describe('Lazy loading behavior', () => {
    it('does NOT fetch immediately when loading="lazy" for cross-origin images', () => {
      render(<AuthImage src="http://localhost:8000/api/images/test.jpg" loading="lazy" alt="Test image" />)

      expect(global.fetch).not.toHaveBeenCalled()
    })

    it('re-enters deferred state when lazy src changes', async () => {
      const mockBlob = new Blob(['fake-image'], { type: 'image/jpeg' })
      vi.mocked(global.fetch).mockResolvedValue(
        new Response(mockBlob, {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        }),
      )

      const { container, rerender } = render(
        <AuthImage src="http://localhost:8000/api/images/first.jpg" loading="lazy" alt="Test image" />,
      )

      const observerContainer = container.querySelector('div')
      if (observerContainer && observerContainer._observerCallback) {
        observerContainer._observerCallback([{ isIntersecting: true, target: observerContainer }])
      }

      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledWith('http://localhost:8000/api/images/first.jpg', expect.any(Object))
      })

      vi.mocked(global.fetch).mockClear()

      rerender(<AuthImage src="http://localhost:8000/api/images/second.jpg" loading="lazy" alt="Test image" />)

      expect(global.fetch).not.toHaveBeenCalled()
    })

    it('fetches immediately when loading is NOT "lazy"', async () => {
      const mockBlob = new Blob(['fake-image'], { type: 'image/jpeg' })
      vi.mocked(global.fetch).mockResolvedValue(
        new Response(mockBlob, {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        }),
      )

      render(<AuthImage src="http://localhost:8000/api/images/test.jpg" loading="eager" alt="Test image" />)

      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledWith('http://localhost:8000/api/images/test.jpg', expect.any(Object))
      })
    })

    it('IntersectionObserver uses 200px rootMargin', () => {
      render(<AuthImage src="http://localhost:8000/api/images/test.jpg" loading="lazy" alt="Test image" />)

      expect(mockIntersectionObserver).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({ rootMargin: '200px' }),
      )
    })

    it('disconnects IntersectionObserver after viewport entry', async () => {
      const mockBlob = new Blob(['fake-image'], { type: 'image/jpeg' })
      vi.mocked(global.fetch).mockResolvedValue(
        new Response(mockBlob, {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        }),
      )

      const mockDisconnect = vi.fn()
      mockIntersectionObserver.mockImplementation((callback, options) => ({
        observe: vi.fn((element) => {
          element._observerCallback = callback
        }),
        disconnect: mockDisconnect,
        unobserve: vi.fn(),
        takeRecords: vi.fn(() => []),
        root: null,
        rootMargin: options?.rootMargin || '0px',
        thresholds: [],
      }))

      const { container } = render(
        <AuthImage src="http://localhost:8000/api/images/test.jpg" loading="lazy" alt="Test image" />,
      )

      const observerContainer = container.querySelector('div')
      if (observerContainer && observerContainer._observerCallback) {
        observerContainer._observerCallback([{ isIntersecting: true, target: observerContainer }])
      }

      await waitFor(() => {
        expect(mockDisconnect).toHaveBeenCalled()
      })
    })
  })

  describe('Edge cases', () => {
    it('handles undefined src gracefully', () => {
      render(<AuthImage alt="Test image" />)

      const img = screen.getByRole('img', { name: 'Test image' })
      expect(img).toBeInTheDocument()
      expect(global.fetch).not.toHaveBeenCalled()
    })

    it('handles empty src gracefully', () => {
      render(<AuthImage src="" alt="Test image" />)

      const img = screen.getByRole('img', { name: 'Test image' })
      expect(img).toBeInTheDocument()
      expect(global.fetch).not.toHaveBeenCalled()
    })

    it('does not fetch for untrusted cross-origin URLs', () => {
      render(<AuthImage src="https://untrusted.example.com/image.jpg" loading="eager" alt="Test image" />)

      const img = screen.getByRole('img', { name: 'Test image' })
      expect(img).toHaveAttribute('src', 'https://untrusted.example.com/image.jpg')
      expect(global.fetch).not.toHaveBeenCalled()
    })

    it('aborts fetch on unmount during loading', async () => {
      const abortSpy = vi.fn()
      const mockAbortController = {
        signal: {} as AbortSignal,
        abort: abortSpy,
      }
      vi.spyOn(global, 'AbortController').mockImplementation(() => mockAbortController)

      vi.mocked(global.fetch).mockImplementation(
        () => new Promise(() => {}), // Never resolves
      )

      const { unmount } = render(
        <AuthImage src="http://localhost:8000/api/images/test.jpg" loading="eager" alt="Test image" />,
      )

      unmount()

      expect(abortSpy).toHaveBeenCalled()
    })
  })
})
