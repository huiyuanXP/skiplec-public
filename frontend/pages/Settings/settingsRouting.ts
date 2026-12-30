import { isValidSettingsId, type SettingsItemMeta } from '../../platform/settingsCatalog'

export type SettingsSectionId = string

export const DEFAULT_SETTINGS_SECTION: SettingsSectionId = 'models'

export const LEGACY_SETTINGS_ALIASES: Record<string, string> = {
  model: 'models',
  provider: 'models',
  'provider-settings': 'models',
  'model-configuration': 'models',
  'default-models': 'defaults',
  translations: 'translation',
  'translation-settings': 'translation',
  toolbar: 'toolbars',
  'reading-toolbars': 'reading',
  'reading-and-toolbars': 'reading',
  'reading-font-size': 'font-size',
  chat: 'ai',
  'chat-instructions': 'chat-instruction',
  instruction: 'chat-instruction',
  instructions: 'chat-instruction',
  'ai-behavior': 'ai',
  'account-and-data': 'account-data',
  data: 'account-data',
}

interface SettingsTarget {
  section: SettingsSectionId
  item: string | null
}

export interface SettingsLocationResolution extends SettingsTarget {
  canonical: boolean
}

function decodeHash(hash: string): string | null {
  try {
    return decodeURIComponent(hash.replace(/^#/, ''))
  } catch {
    // A malformed fragment still leaves the selected group usable.
    return null
  }
}

export function resolveSettingsLocation(
  search: string,
  hash: string,
  sectionIds: readonly string[],
  items: readonly SettingsItemMeta[],
): SettingsLocationResolution {
  function registeredTarget(id: string, group?: string): SettingsTarget | null {
    // An explicit group disambiguates a fragment when group and item share an id (shares).
    const item = items.find((entry) => entry.id === id)
    if (sectionIds.includes(id) && !(group && item?.groupId === group)) return { section: id, item: null }
    return item && sectionIds.includes(item.groupId) ? { section: item.groupId, item: item.id } : null
  }

  function resolve(value: string | null, group?: string): SettingsTarget | null {
    const id = value?.trim().toLowerCase()
    if (!id || !isValidSettingsId(id)) return null
    const alias = LEGACY_SETTINGS_ALIASES[id]
    return registeredTarget(id, group) ?? (alias ? registeredTarget(alias, group) : null)
  }

  const params = new URLSearchParams(search)
  const query = resolve(params.get('section')) ?? resolve(params.get('tab'))
  const fragment = resolve(decodeHash(hash), query?.section)
  const fallback = sectionIds.includes(DEFAULT_SETTINGS_SECTION)
    ? DEFAULT_SETTINGS_SECTION
    : (sectionIds[0] ?? DEFAULT_SETTINGS_SECTION)
  const section = query?.section ?? fragment?.section ?? fallback
  const item = query?.item ?? (fragment?.section === section ? fragment.item : null)
  const canonical = `/setting${search}${hash}` === settingsSectionUrl(section, item)
  return { section, item, canonical }
}

export function settingsSectionUrl(section: string, item?: string | null): string {
  const hash = item ? `#${encodeURIComponent(item)}` : ''
  return `/setting?section=${encodeURIComponent(section)}${hash}`
}
