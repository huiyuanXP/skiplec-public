const SHARE_TOKEN = '(?:[A-Za-z0-9_-]{43}|[a-fA-F0-9]{64})(?![A-Za-z0-9_-])'
const SHARE_PATH = new RegExp(
  `((?:%252F|%2F|/)shared(?:%252F|%2F|/))${SHARE_TOKEN}`,
  'gi',
)
const SHARE_QUERY = /([?&]share_id=)[^&#\s]+/gi

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function redactShareTokensInUrl(value: string): string {
  return value.replace(SHARE_PATH, '$1[token]').replace(SHARE_QUERY, '$1[token]')
}

function sanitizeValue(value: unknown, ancestors: WeakSet<object>): unknown {
  if (typeof value === 'string') return redactShareTokensInUrl(value)
  if (Array.isArray(value) || isPlainRecord(value)) {
    if (ancestors.has(value)) return '[Circular]'
    ancestors.add(value)
    try {
      if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, ancestors))
      const sanitized: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(value)) {
        sanitized[key] = sanitizeValue(item, ancestors)
      }
      return sanitized
    } finally {
      ancestors.delete(value)
    }
  }
  return value
}

export function sanitizeTelemetryValue<T>(value: T): T {
  return sanitizeValue(value, new WeakSet()) as T
}
