import { API_BASE_URL } from '../services/api'

function apiOrigin(): string | null {
  try {
    return new URL(API_BASE_URL, window.location.origin).origin
  } catch {
    return null
  }
}

function parseUrl(url: string): URL | null {
  try {
    return new URL(url, window.location.origin)
  } catch {
    return null
  }
}

/** True when a URL points at the page origin or the configured API backend. */
export function isTrustedImageOrigin(url: string): boolean {
  if (!url || url.startsWith('data:') || url.startsWith('blob:')) return true
  const parsed = parseUrl(url)
  if (!parsed) return false
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.origin === window.location.origin) return true
  return parsed.origin === apiOrigin()
}

/**
 * True when a URL is cross-origin and points at the configured API backend,
 * so it needs an authenticated fetch instead of a plain img request.
 */
export function isTrustedCrossOrigin(url: string): boolean {
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) return false
  const parsed = parseUrl(url)
  if (!parsed) return false
  if (parsed.origin === window.location.origin) return false
  return parsed.origin === apiOrigin()
}
