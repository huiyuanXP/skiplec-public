import type { StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'

export const SETTINGS_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function isValidSettingsId(id: string): boolean {
  return SETTINGS_ID_PATTERN.test(id)
}

export function assertSettingsId(id: string, label = 'Settings id'): void {
  if (!isValidSettingsId(id)) {
    throw new Error(`${label} "${id}" must be lowercase kebab-case`)
  }
}

export interface SettingsSectionMeta {
  id: string
  labelKey: string
  order: number
}

export interface SettingsItemMeta {
  id: string
  groupId: string
  order: number
}

export interface SettingsCatalogSnapshot {
  readonly sections: readonly SettingsSectionMeta[]
  readonly items: readonly SettingsItemMeta[]
}

export const CORE_SETTINGS_SECTIONS: SettingsSectionMeta[] = [
  { id: 'account', labelKey: 'Account', order: 0 },
  { id: 'models', labelKey: 'Models', order: 1 },
  { id: 'reading', labelKey: 'Reading & toolbars', order: 2 },
  { id: 'ai', labelKey: 'AI behavior', order: 3 },
  { id: 'agents', labelKey: 'External agents', order: 4 },
  { id: 'plugins', labelKey: 'Plugins', order: 5 },
  { id: 'shares', labelKey: 'Shares', order: 6 },
]

export const CORE_SETTINGS_ITEMS: SettingsItemMeta[] = [
  { id: 'profile', groupId: 'account', order: 0 },
  { id: 'account-data', groupId: 'account', order: 10 },
  { id: 'delete-account', groupId: 'account', order: 20 },
  { id: 'endpoints', groupId: 'models', order: 0 },
  { id: 'defaults', groupId: 'models', order: 5 },
  { id: 'profiles', groupId: 'models', order: 7 },
  { id: 'providers', groupId: 'models', order: 8 },
  { id: 'transcription', groupId: 'models', order: 9 },
  { id: 'mineru', groupId: 'models', order: 10 },
  { id: 'toolbars', groupId: 'reading', order: -10 },
  { id: 'font-size', groupId: 'reading', order: 0 },
  { id: 'translation', groupId: 'reading', order: 10 },
  { id: 'chat-instruction', groupId: 'ai', order: 0 },
  { id: 'suggested-prompts', groupId: 'ai', order: 10 },
  { id: 'access-tokens', groupId: 'agents', order: 0 },
  { id: 'agent-proposals', groupId: 'agents', order: 10 },
  { id: 'plugins', groupId: 'plugins', order: 0 },
  { id: 'shares', groupId: 'shares', order: 0 },
]

/** Read settings sections from the slot entries that own them. */
export function settingsCatalogFromEntries(entries: readonly StoredEntry[]): readonly SettingsSectionMeta[] {
  return entries.flatMap((entry) => {
    const meta = entry.options.meta as SettingsSectionMeta | undefined
    if (meta && typeof meta.id === 'string') return [meta]
    if (!entry.options.id) return []
    return [{
      id: entry.options.id,
      labelKey: typeof entry.options.label === 'string' ? entry.options.label : entry.options.id,
      order: entry.options.order ?? 0,
    }]
  })
}

/** Read settings items from the slot entries that own them. */
export function settingsItemsFromEntries(entries: readonly StoredEntry[]): readonly SettingsItemMeta[] {
  return entries.flatMap((entry) => {
    const meta = entry.options.meta as Partial<SettingsItemMeta> | undefined
    if (!meta || typeof meta.id !== 'string' || typeof meta.groupId !== 'string') return []
    return [{ id: meta.id, groupId: meta.groupId, order: meta.order ?? entry.options.order ?? 0 }]
  })
}
