import { describe, expect, it } from 'vitest'
import { redactShareTokensInUrl, sanitizeTelemetryValue } from './telemetryPrivacy'

const TOKEN = 'AbC'.repeat(14) + 'd'

describe('telemetry privacy', () => {
  it('rewrites public share tokens in URLs while leaving other paths alone', () => {
    expect(redactShareTokensInUrl(`https://app.example.test/shared/${TOKEN}?import=1#top`)).toBe(
      'https://app.example.test/shared/[token]?import=1#top',
    )
    expect(redactShareTokensInUrl(`/api/html_notes/shared/${TOKEN}/import`)).toBe(
      '/api/html_notes/shared/[token]/import',
    )
    expect(redactShareTokensInUrl('/shared/:shareId')).toBe('/shared/:shareId')
    expect(redactShareTokensInUrl('/api/html_notes/shares')).toBe('/api/html_notes/shares')
  })

  it('rewrites percent-encoded share paths and share_id query values', () => {
    const encoded = `https://app.example.test/login?redirect=%2Fshared%2F${TOKEN}%3Fimport%3D1`
    expect(redactShareTokensInUrl(encoded)).toBe(
      'https://app.example.test/login?redirect=%2Fshared%2F[token]%3Fimport%3D1',
    )
    expect(redactShareTokensInUrl(`/login?redirect=%2fSHARED%2f${TOKEN}`)).toBe(
      '/login?redirect=%2fSHARED%2f[token]',
    )
    expect(redactShareTokensInUrl(`/login?redirect=%252Fshared%252F${TOKEN}`)).toBe(
      '/login?redirect=%252Fshared%252F[token]',
    )
    expect(redactShareTokensInUrl(`/api/html_notes/task/t/share?share_id=${TOKEN}`)).toBe(
      '/api/html_notes/task/t/share?share_id=[token]',
    )
  })

  it('sanitizes strings nested in arrays and plain objects', () => {
    const sanitized = sanitizeTelemetryValue({
      $current_url: `https://app.example.test/shared/${TOKEN}`,
      $referrer: `https://app.example.test/notes?next=/shared/${TOKEN}`,
      nested: [{ url: `/shared/${TOKEN}` }],
      count: 2,
    })

    expect(JSON.stringify(sanitized)).not.toContain(TOKEN)
    expect(sanitized.$current_url).toBe('https://app.example.test/shared/[token]')
    expect(sanitized.nested[0].url).toBe('/shared/[token]')
    expect(sanitized.count).toBe(2)
  })

  it('replaces cyclic references and still sanitizes shared sibling objects', () => {
    const shared = { url: `/shared/${TOKEN}` }
    const circular: Record<string, unknown> = { url: `/shared/${TOKEN}`, shared }
    circular.self = circular
    const circularArray: unknown[] = [{ url: `/shared/${TOKEN}` }]
    circularArray.push(circularArray)

    const sanitized = sanitizeTelemetryValue(circular)
    const sanitizedArray = sanitizeTelemetryValue(circularArray)

    expect(sanitized.url).toBe('/shared/[token]')
    expect(sanitized.self).toBe('[Circular]')
    expect(sanitized.shared).toEqual({ url: '/shared/[token]' })
    expect(sanitizedArray[0]).toEqual({ url: '/shared/[token]' })
    expect(sanitizedArray[1]).toBe('[Circular]')
  })
})
