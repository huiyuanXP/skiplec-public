import { Context } from '@deepseek-ai/cordis'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerMessages } from './pluginMessages'

// Translation files are served over HTTP; an empty in-memory backend keeps the test offline.
vi.mock('i18next-http-backend', () => ({
  default: {
    type: 'backend',
    init() {},
    read(_language: string, _namespace: string, done: (error: null, resources: object) => void) {
      done(null, {})
    },
  },
}))

describe('registerMessages', () => {
  let i18n: typeof import('i18next').default

  beforeAll(async () => {
    localStorage.setItem('app_language', 'en')
    const module = await import('../i18n')
    await module.i18nReady
    i18n = (await import('i18next')).default
  })

  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })

  async function load(messages: Record<string, Record<string, string>>) {
    const ctx = new Context()
    const fiber = ctx.plugin({
      name: 'plugin-messages-test',
      apply(pluginCtx: Context) {
        registerMessages(pluginCtx, messages)
      },
    })
    await fiber.await()
    return fiber
  }

  it('adds plugin strings to the default namespace and removes them on dispose', async () => {
    const fiber = await load({
      en: { 'Example panel heading': 'Example heading', 'Example plugin action': 'Example action' },
      zh: { 'Example panel heading': '示例标题', 'Example plugin action': '示例操作' },
    })
    expect(i18n.t('Example panel heading')).toBe('Example heading')
    await i18n.changeLanguage('zh')
    expect(i18n.t('Example panel heading')).toBe('示例标题')
    expect(i18n.t('Example plugin action')).toBe('示例操作')

    await fiber.dispose()
    expect(i18n.t('Example panel heading')).toBe('Example panel heading')
    expect(i18n.t('Example plugin action')).toBe('Example plugin action')
  })

  it('keeps the kernel text for a key the kernel already provides', async () => {
    i18n.addResourceBundle('en', 'translation', { 'Kernel owned label': 'Kernel label' }, false, false)
    const fiber = await load({
      en: { 'Kernel owned label': 'Plugin label', 'Plugin owned label': 'Plugin label' },
    })
    expect(i18n.t('Kernel owned label')).toBe('Kernel label')
    expect(i18n.t('Plugin owned label')).toBe('Plugin label')

    await fiber.dispose()
    expect(i18n.t('Kernel owned label')).toBe('Kernel label')
    expect(i18n.t('Plugin owned label')).toBe('Plugin owned label')
  })

  it('yields a key to a kernel translation that arrives after registration', async () => {
    const fiber = await load({
      en: { 'Late kernel label': 'Plugin late label', 'Late plugin label': 'Plugin late label' },
    })
    expect(i18n.t('Late kernel label')).toBe('Plugin late label')
    // The HTTP backend merges the kernel bundle over the existing namespace.
    i18n.addResourceBundle('en', 'translation', { 'Late kernel label': 'Kernel late label' }, false, false)
    expect(i18n.t('Late kernel label')).toBe('Kernel late label')
    expect(i18n.t('Late plugin label')).toBe('Plugin late label')

    await fiber.dispose()
    expect(i18n.t('Late kernel label')).toBe('Kernel late label')
    expect(i18n.t('Late plugin label')).toBe('Late plugin label')
  })
})
