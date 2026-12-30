/**
 * Note and paper bodies carry the language of their content, which picks glyph forms and the reading
 * voice. Interface text drawn inside them says its own language, the interface's.
 */
import { useSyncExternalStore } from 'react'
import i18n from 'i18next'

/** Marks a `lang` added at run time, so that quotes and copies of the content leave it out. */
const RUNTIME_ATTRIBUTE = 'data-runtime-lang'

export function interfaceLanguageTag(language: string | undefined): 'zh-CN' | 'en' {
  return language?.startsWith('zh') ? 'zh-CN' : 'en'
}

export const currentInterfaceLanguageTag = () => interfaceLanguageTag(i18n.language)

/** Props for an element inside rendered content whose `lang` differs from the content's. */
export function runtimeLanguage(lang: string | undefined): { lang?: string; [RUNTIME_ATTRIBUTE]?: '' } {
  return lang ? { lang, [RUNTIME_ATTRIBUTE]: '' } : {}
}

function subscribe(onChange: () => void) {
  i18n.on('languageChanged', onChange)
  return () => i18n.off('languageChanged', onChange)
}

/** Props for a region of interface text inside rendered content. */
export function useInterfaceLanguage() {
  return runtimeLanguage(useSyncExternalStore(subscribe, currentInterfaceLanguageTag))
}

/** `runtimeLanguage` for elements built without React; `undefined` takes a run-time tag away. */
export function setRuntimeLanguage(element: Element, lang: string | undefined): void {
  if (lang) {
    element.setAttribute('lang', lang)
    element.setAttribute(RUNTIME_ATTRIBUTE, '')
  } else if (element.hasAttribute(RUNTIME_ATTRIBUTE)) {
    element.removeAttribute('lang')
    element.removeAttribute(RUNTIME_ATTRIBUTE)
  }
}

/** Whether `element` may take a run-time tag: the content gave it no language of its own. */
export function acceptsRuntimeLanguage(element: Element): boolean {
  return !element.hasAttribute('lang') || element.hasAttribute(RUNTIME_ATTRIBUTE)
}

/** Takes every run-time tag out of a copy of rendered content. */
export function removeRuntimeLanguage(root: ParentNode): void {
  root.querySelectorAll(`[${RUNTIME_ATTRIBUTE}]`).forEach((element) => setRuntimeLanguage(element, undefined))
}
