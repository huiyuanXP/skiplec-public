import { describe, expect, it } from 'vitest'
import { sanitizeLinkUrl } from './linkSecurity'

describe('sanitizeLinkUrl', () => {
  it('accepts safe https URLs', () => {
    expect(sanitizeLinkUrl(' https://example.com ')).toEqual({
      valid: true,
      url: 'https://example.com',
    })
  })

  it('rejects javascript URLs', () => {
    expect(sanitizeLinkUrl('javascript:alert(1)')).toEqual({
      valid: false,
      reason: 'unsafe_protocol',
    })
  })

  it('rejects data URLs', () => {
    expect(sanitizeLinkUrl('data:text/html,<h1>x</h1>')).toEqual({
      valid: false,
      reason: 'unsafe_protocol',
    })
  })
})
