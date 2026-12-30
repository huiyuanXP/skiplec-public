import { createContext, useContext } from 'react'
import { CORE_COMMANDS, type CommandCatalogSnapshot, type CommandEntry } from './commands'

const defaultSnapshot: CommandCatalogSnapshot = { items: CORE_COMMANDS }
export const CommandCatalogContext = createContext<CommandCatalogSnapshot>(defaultSnapshot)

export function useCommandEntries(): readonly CommandEntry[] {
  return useContext(CommandCatalogContext).items
}
