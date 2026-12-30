import { createContext, useContext } from 'react'
import {
  CORE_SETTINGS_ITEMS,
  CORE_SETTINGS_SECTIONS,
  type SettingsCatalogSnapshot,
  type SettingsItemMeta,
  type SettingsSectionMeta,
} from './settingsCatalog'

const defaultSnapshot: SettingsCatalogSnapshot = { sections: CORE_SETTINGS_SECTIONS, items: CORE_SETTINGS_ITEMS }
export const SettingsCatalogContext = createContext<SettingsCatalogSnapshot>(defaultSnapshot)

export function useSettingsSections(): readonly SettingsSectionMeta[] {
  return useContext(SettingsCatalogContext).sections
}

export function useSettingsItems(): readonly SettingsItemMeta[] {
  return useContext(SettingsCatalogContext).items
}
