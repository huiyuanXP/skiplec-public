import type { Context } from '@deepseek-ai/cordis'
import i18n from 'i18next'

/** The default i18next namespace, shared with the kernel strings served over HTTP. */
const NAMESPACE = 'translation'

type ResourceData = Record<string, Record<string, Record<string, unknown>>>

interface OwnedKey {
  language: string
  key: string
  value: string
}

/** i18next attaches its resource store during initialization. */
function resourceData(): ResourceData | undefined {
  return (i18n as unknown as { store?: { data?: ResourceData } }).store?.data
}

function bundleOf(language: string): Record<string, unknown> | undefined {
  return resourceData()?.[language]?.[NAMESPACE]
}

/**
 * Add a plugin's own strings to the default namespace. A key the kernel already
 * provides keeps the kernel text, and disposing the plugin removes only the keys
 * that still hold the plugin's text.
 */
export function registerMessages(ctx: Context, messages: Record<string, Record<string, string>>): void {
  ctx.effect(() => {
    // The app initializes i18next before plugins load; without it there is no store to extend.
    if (!resourceData()) return () => undefined
    const owned: OwnedKey[] = []
    for (const [language, entries] of Object.entries(messages)) {
      for (const [key, value] of Object.entries(entries)) {
        if (bundleOf(language)?.[key] !== undefined) continue
        i18n.addResourceBundle(language, NAMESPACE, { [key]: value }, false, false)
        owned.push({ language, key, value })
      }
    }
    return () => {
      let removed = false
      for (const { language, key, value } of owned) {
        const bundle = bundleOf(language)
        // The kernel bundle can arrive after registration and take the key over.
        if (bundle?.[key] !== value) continue
        delete bundle[key]
        removed = true
      }
      if (removed) i18n.emit('languageChanged', i18n.language)
    }
  }, 'skiplec-plugin-messages')
}
