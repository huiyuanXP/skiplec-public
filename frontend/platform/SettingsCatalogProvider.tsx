import type { ReactNode } from 'react'
import { SettingsCatalogContext } from './settingsContext'
import type { SettingsCatalogSnapshot } from './settingsCatalog'

export function SettingsCatalogProvider({
  snapshot,
  children,
}: {
  snapshot: SettingsCatalogSnapshot
  children: ReactNode
}): JSX.Element {
  return <SettingsCatalogContext.Provider value={snapshot}>{children}</SettingsCatalogContext.Provider>
}
