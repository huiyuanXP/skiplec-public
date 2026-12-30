import { createContext, useContext } from 'react'
import { CORE_PURPOSES, type PurposeContribution, type PurposeSnapshot } from './purposes'

const defaultSnapshot: PurposeSnapshot = { items: CORE_PURPOSES }
export const PurposeCatalogContext = createContext<PurposeSnapshot>(defaultSnapshot)

export function usePurposeSnapshot(): PurposeSnapshot {
  return useContext(PurposeCatalogContext)
}

export function usePurposeContribution(id: string): PurposeContribution | undefined {
  return usePurposeSnapshot().items.find((purpose) => purpose.id === id)
}
