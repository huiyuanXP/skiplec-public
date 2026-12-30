import { act, renderHook } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { useInterfaceLanguage } from './lib/interfaceLanguage'

// Translation files are served over HTTP; an empty in-memory backend keeps the test offline.
vi.mock('i18next-http-backend', () => ({
  default: {
    type: 'backend',
    init() {},
    read: (_language: string, _namespace: string, done: (error: null, resources: object) => void) => done(null, {}),
  },
}))

describe('document language', () => {
  let i18n: typeof import('i18next').default

  beforeAll(async () => {
    localStorage.setItem('app_language', 'zh')
    document.documentElement.lang = 'en'
    await import('./i18n')
    i18n = (await import('i18next')).default
  })

  it('follows the interface language from initialization on', async () => {
    await vi.waitFor(() => expect(document.documentElement.lang).toBe('zh-CN'))

    await i18n.changeLanguage('en')
    expect(document.documentElement.lang).toBe('en')

    await i18n.changeLanguage('zh')
    expect(document.documentElement.lang).toBe('zh-CN')
  })

  it('gives interface regions inside content the same tag, following each switch', async () => {
    const { result } = renderHook(() => useInterfaceLanguage())
    for (const language of ['en', 'zh']) {
      await act(() => i18n.changeLanguage(language))
      expect(result.current.lang).toBe(document.documentElement.lang)
    }
    expect(result.current.lang).toBe('zh-CN')
  })
})
