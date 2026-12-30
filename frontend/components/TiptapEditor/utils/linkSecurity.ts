type LinkValidationResult = { valid: true; url: string } | { valid: false; reason: 'empty' | 'unsafe_protocol' }

export function sanitizeLinkUrl(input: string): LinkValidationResult {
  const url = input.trim()
  if (!url) return { valid: false, reason: 'empty' }

  const normalized = url
    .toLowerCase()
    .replace(/\s/g, '')
    .replace(/%09|%0a|%0d/gi, '')
  const dangerousProtocols = ['javascript:', 'vbscript:', 'data:', 'file:']
  if (dangerousProtocols.some((proto) => normalized.startsWith(proto))) {
    return { valid: false, reason: 'unsafe_protocol' }
  }

  return { valid: true, url }
}
