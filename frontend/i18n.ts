import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import HttpBackend from 'i18next-http-backend'
import { hosted } from './platform/routes'
import { interfaceLanguageTag } from './lib/interfaceLanguage'

const SUPPORTED_LANGUAGES = ['en', 'zh'] as const
type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number]

function getInitialLanguage(): SupportedLanguage {
  try {
    const saved = localStorage.getItem('app_language')
    if (saved === 'en' || saved === 'zh') {
      return saved
    }
  } catch {
    // Ignore storage access errors
  }

  const browserLang = (navigator.language || 'en').toLowerCase()
  return browserLang.startsWith('zh') ? 'zh' : 'en'
}

i18n.on('languageChanged', (lng: string) => {
  // Browsers pick glyph forms by `lang`, so Chinese UI text must say it is simplified Chinese.
  document.documentElement.lang = interfaceLanguageTag(lng)
  try {
    localStorage.setItem('app_language', lng)
  } catch {
    // Ignore storage failures (e.g., privacy mode)
  }
})

export const i18nReady = i18n
  .use(HttpBackend)
  .use(initReactI18next)
  .init({
    lng: getInitialLanguage(),
    // Shared translations still load over HTTP when the hosted namespace is bundled.
    resources: hosted?.resources,
    partialBundledLanguages: true,
    fallbackNS: hosted ? 'hosted' : false,
    fallbackLng: 'en',
    supportedLngs: [...SUPPORTED_LANGUAGES],
    nonExplicitSupportedLngs: true,
    load: 'languageOnly',
    backend: {
      loadPath: '/locales/{{lng}}/{{ns}}.json',
      requestOptions: { cache: 'no-cache' },
    },
    react: {
      useSuspense: false,
    },
    interpolation: {
      escapeValue: false,
    },
  })
