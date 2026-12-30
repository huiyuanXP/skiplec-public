import type { ReactNode } from 'react'
import { PurposeCatalogContext } from './purposeContext'
import type { PurposeSnapshot } from './purposes'

export function PurposeCatalogProvider({
  snapshot,
  children,
}: {
  snapshot: PurposeSnapshot
  children: ReactNode
}): JSX.Element {
  return <PurposeCatalogContext.Provider value={snapshot}>{children}</PurposeCatalogContext.Provider>
}
