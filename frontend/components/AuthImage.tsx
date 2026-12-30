import { useState, useEffect, useRef, type ImgHTMLAttributes } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, authFetch } from '../services/api'
import { captureError } from '../lib/errors'
import { isTrustedCrossOrigin } from '../lib/imageOrigins'
import { contentLabel } from '@/lib/contentLabel'
import { useInterfaceLanguage } from '../lib/interfaceLanguage'
import { failedImageReplacementAttributes, imageReplacementAttributes } from '../lib/imagePreviewTrigger'

interface AuthImageProps extends ImgHTMLAttributes<HTMLImageElement> {
  onAuthError?: () => void
}

/**
 * Image component that handles cross-origin authenticated loading.
 *
 * For cross-origin src URLs pointing to the trusted API backend, fetches the
 * image with Authorization header and renders via a blob URL.
 * For same-origin or untrusted URLs, renders a standard <img>.
 *
 * Only sends credentials to the page origin and the configured API_BASE_URL
 * origin. Never leaks tokens to third parties.
 */
export function AuthImage({ src, onError, onAuthError, loading, ...props }: AuthImageProps) {
  const { t } = useTranslation()
  const interfaceLanguage = useInterfaceLanguage()
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [fetchError, setFetchError] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [readySrc, setReadySrc] = useState<string | undefined>(loading !== 'lazy' ? src : undefined)
  const mountedRef = useRef(true)
  const prevSrcRef = useRef<string | undefined>(undefined)
  const containerRef = useRef<HTMLDivElement>(null)
  const onAuthErrorRef = useRef(onAuthError)
  onAuthErrorRef.current = onAuthError

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Lazy loading: defer cross-origin fetch until element enters viewport
  useEffect(() => {
    if (loading !== 'lazy' || !isTrustedCrossOrigin(src || '')) {
      setReadySrc(src)
      return
    }
    setReadySrc(undefined)
    const el = containerRef.current
    if (!el) return

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setReadySrc(src)
          observer.disconnect()
        }
      },
      { rootMargin: '200px' },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [src, loading])

  // Clean up blob URL on unmount
  useEffect(() => {
    return () => {
      if (blobUrl) URL.revokeObjectURL(blobUrl)
    }
  }, [blobUrl])

  useEffect(() => {
    if (!src || !isTrustedCrossOrigin(src)) {
      // Same-origin or untrusted: clear any previous blob state
      setBlobUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev)
        return null
      })
      setFetchError(false)
      prevSrcRef.current = src
      return
    }

    // Skip if already loaded for this src
    if (prevSrcRef.current === src && blobUrl) return

    // Defer fetch until element is in viewport (when loading="lazy")
    if (loading === 'lazy' && readySrc !== src) return
    prevSrcRef.current = src

    setIsLoading(true)
    setFetchError(false)

    const controller = new AbortController()

    ;(async () => {
      try {
        const response = await authFetch(src, { signal: controller.signal })

        if (!mountedRef.current) return

        // Validate response is actually an image
        const contentType = response.headers.get('Content-Type') || ''
        if (!contentType.startsWith('image/')) {
          setFetchError(true)
          setIsLoading(false)
          onAuthErrorRef.current?.()
          return
        }

        const blob = await response.blob()
        if (!mountedRef.current) return

        setBlobUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev)
          return URL.createObjectURL(blob)
        })
        setIsLoading(false)
      } catch (err) {
        if (!mountedRef.current) return
        if (err instanceof DOMException && err.name === 'AbortError') return
        if (!(err instanceof ApiError)) captureError(err, 'auth-image-load')
        setFetchError(true)
        setIsLoading(false)
        onAuthErrorRef.current?.()
      }
    })()

    return () => {
      controller.abort()
    }
  }, [src, readySrc, loading]) // eslint-disable-line react-hooks/exhaustive-deps

  // Non-trusted cross-origin or same-origin: standard img
  if (!src || !isTrustedCrossOrigin(src)) {
    return <img src={src} data-auth-image-src={src} onError={onError} loading={loading} {...props} />
  }

  const replacement = { src, alt: props.alt, title: props.title }
  const isReady = loading !== 'lazy' || readySrc === src
  const showPlaceholder = !isReady || (isLoading && !blobUrl)
  const showError = fetchError && !blobUrl && isReady

  // Trusted cross-origin: always attach ref for IntersectionObserver
  return (
    <div ref={containerRef}>
      {showPlaceholder && (
        <div
          {...imageReplacementAttributes(replacement)}
          className="bg-gray-100 dark:bg-gray-800 rounded-lg animate-pulse"
          style={{
            width: props.width ? `${props.width}px` : '100%',
            height: props.height ? `${props.height}px` : '200px',
            maxWidth: '100%',
          }}
        />
      )}
      {showError && (
        <div
          {...interfaceLanguage}
          role="alert"
          {...failedImageReplacementAttributes(replacement)}
          className="select-none bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-4 text-center text-sm text-red-600 dark:text-red-400"
        >
          {t('Failed to load image')}
          {props.alt && (
            <span {...contentLabel(props.alt)} className="block text-xs mt-1">
              {props.alt}
            </span>
          )}
        </div>
      )}
      {blobUrl && !showPlaceholder && !showError && (
        <img src={blobUrl} data-auth-image-src={src} onError={onError} {...props} />
      )}
    </div>
  )
}
