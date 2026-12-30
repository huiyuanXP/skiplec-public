import { describe, expect, it } from 'vitest'
import { loginUrl, parseLoginRedirect } from './loginRedirect'

const NOTE_PATH = '/html-notes?note=a%26b&panel=chat#第一节'
const NORMALIZED_NOTE_PATH = `/html-notes?note=a%26b&panel=chat#${encodeURIComponent('第一节')}`

describe('parseLoginRedirect', () => {
  it.each([
    ['/shares', '/shares'],
    ['/setting?section=shares', '/setting?section=shares'],
    [NOTE_PATH, NORMALIZED_NOTE_PATH],
  ])('accepts the in-site address %j', (value, expected) => {
    expect(parseLoginRedirect(value)).toBe(expected)
  })

  it.each([
    null,
    '',
    'https://evil.com/x',
    '//evil.com',
    '/\\evil.com',
    '/\t/evil.com',
    '/..//evil.com',
    '/.//evil.com',
    'javascript:alert(1)',
    'html-notes',
  ])('refuses %j', (value) => {
    expect(parseLoginRedirect(value)).toBeNull()
  })
})

describe('loginUrl', () => {
  it('omits redirect when there is no target', () => {
    expect(loginUrl(null)).toBe('/login')
    expect(loginUrl(null, 'signup')).toBe('/login?mode=signup')
  })

  it('carries query and hash through the redirect parameter', () => {
    const params = new URL(loginUrl(NOTE_PATH), window.location.origin).searchParams
    expect([...params.keys()]).toEqual(['redirect'])
    expect(params.get('redirect')).toBe(NOTE_PATH)
    expect(parseLoginRedirect(params.get('redirect'))).toBe(NORMALIZED_NOTE_PATH)
  })

  it('puts the signup mode before the redirect', () => {
    expect(loginUrl('/setting?section=shares', 'signup')).toBe(
      '/login?mode=signup&redirect=%2Fsetting%3Fsection%3Dshares',
    )
  })
})
