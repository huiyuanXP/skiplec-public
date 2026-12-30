import type { ReactNode } from 'react'
import { CommandCatalogContext } from './commandContext'
import type { CommandCatalogSnapshot } from './commands'

export function CommandCatalogProvider({
  snapshot,
  children,
}: {
  snapshot: CommandCatalogSnapshot
  children: ReactNode
}): JSX.Element {
  return <CommandCatalogContext.Provider value={snapshot}>{children}</CommandCatalogContext.Provider>
}
