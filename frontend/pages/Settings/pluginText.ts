import type { PluginView, UninstalledPlugin } from '@/services/api/pluginsApi'

/** The language key plugin packages and the interface share: `zh` or `en`. */
export function interfaceLanguage(language: string | undefined): string {
  const base = (language ?? 'en').toLowerCase().split('-')[0]
  return base || 'en'
}

/** A plugin's title in the interface language, falling back to English and then its id. */
export function pluginName(plugin: PluginView, language: string): string {
  const text = plugin.text[language] ?? plugin.text.en
  return text?.title ?? plugin.id
}

/** A plugin's description in the interface language, falling back to English. */
export function pluginDescription(plugin: PluginView, language: string): string | undefined {
  const text = plugin.text[language] ?? plugin.text.en
  return text?.description ?? plugin.text.en?.description
}

/** The title saved with an uninstalled plugin's documents, falling back to its id. */
export function uninstalledTitle(row: UninstalledPlugin, language: string): string {
  return row.titles[language] ?? row.titles.en ?? row.id
}
