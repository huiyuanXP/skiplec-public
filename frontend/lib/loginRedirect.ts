/** Where a login without a return address lands. */
export const DEFAULT_SIGNED_IN_PATH = '/html-notes'

/** The normalized path, query and hash of a same-site address; null for a missing, external or invalid one. */
export function parseLoginRedirect(value: string | null): string | null {
  if (!value?.startsWith('/')) return null
  let url: URL
  try {
    url = new URL(value, window.location.origin)
  } catch {
    return null
  }
  if (url.origin !== window.location.origin) return null
  const path = `${url.pathname}${url.search}${url.hash}`
  // `/..//evil.com` resolves to this origin with the path `//evil.com`, which points off-site when used again.
  return path.startsWith('//') ? null : path
}

/** The login page address that returns to `target` after login. */
export function loginUrl(target: string | null, mode: 'signin' | 'signup' = 'signin'): string {
  const query: string[] = []
  if (mode === 'signup') query.push('mode=signup')
  if (target !== null) query.push(`redirect=${encodeURIComponent(target)}`)
  return query.length > 0 ? `/login?${query.join('&')}` : '/login'
}
