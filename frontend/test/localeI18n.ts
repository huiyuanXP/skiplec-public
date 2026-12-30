import i18next, { type ThirdPartyModule } from 'i18next'
import { it, onTestFinished } from 'vitest'
import en from '../public/locales/en/translation.json'
import zh from '../public/locales/zh/translation.json'

const hosted = import.meta.glob<Record<string, string>>('../platform/hosted/*.json', { eager: true, import: 'default' })

type TestLanguage = 'en' | 'zh' | 'cimode'

export function createLocaleI18n(lng: TestLanguage, plugin?: ThirdPartyModule) {
  const i18n = i18next.createInstance()
  if (plugin) i18n.use(plugin)
  void i18n.init({
    lng,
    fallbackLng: 'en',
    initAsync: false,
    resources: {
      en: { translation: en, hosted: hosted['../platform/hosted/en.json'] },
      zh: { translation: zh, hosted: hosted['../platform/hosted/zh.json'] },
    },
    fallbackNS: 'hosted',
    interpolation: { escapeValue: false },
  })
  return i18n
}

export const unknownError = 'figure.png: proxy: closed.'
export const fetchError = ['Failed to fetch', '网络请求失败。请检查网络连接后重试。'] as const
const unknownCase = [unknownError, unknownError] as const
export const errorCases = [fetchError, unknownCase] as const
export const authErrorCases = [
  ['Not authenticated', '尚未登录。请重新登录。'],
  ['upstream: pool closed', 'upstream: pool closed'],
] as const
export const modelErrorCases = [
  ['Model unavailable', '模型不可用。请选择其他模型。'],
  ['vendor: no response', 'vendor: no response'],
] as const

function locale(lng: TestLanguage) {
  const i18n = createLocaleI18n(lng)
  return { t: i18n.t, i18n }
}

export let testLocale: ReturnType<typeof locale> | undefined
export function setTestLanguage(lng: TestLanguage) {
  testLocale = locale(lng)
  onTestFinished(() => { testLocale = undefined })
}

const english = locale('en')
export const useTranslation = () => testLocale ?? english

// Interaction tests use keys as labels until a case opts into a locale.
const keyLabel = (key: string, options?: Record<string, unknown>) =>
  key.replace(/{{(\w+)}}/g, (_, name: string) => String(options?.[name] ?? ''))
export const keyLabelMock = { useTranslation: () => testLocale ?? { t: keyLabel } }

export function translateWithKeyLabels(key: string, options?: Record<string, unknown>) {
  if (testLocale) return testLocale.t(key, options)
  return options?.nsSeparator === false ? english.t(key, options) : key
}

export function testChineseErrors(
  action: string,
  check: (message: string, expected: string) => void | Promise<void>,
  known: readonly [string, string] = fetchError,
) {
  it.each([known, unknownCase])(`${action} in Chinese for %s`, async (message, expected) => {
    setTestLanguage('zh')
    await check(message, expected)
  })
}
