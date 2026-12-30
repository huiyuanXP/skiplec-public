import type { Context } from '@deepseek-ai/cordis'
import type { LucideIcon } from 'lucide-react'
import type { Catalog, CatalogSnapshot } from './catalog'
import { BookOpen, GraduationCap, Library, NotebookText, Settings } from 'lucide-react'

/** Where the desktop app bar shows a destination: the main group on the left or beside the preferences on the right. */
export type NavigationPlacement = 'start' | 'end'

export interface CommandEntry {
  id: string
  labelKey: string
  shortLabelKey?: string
  icon: LucideIcon
  path: string
  order: number
  navigation: NavigationPlacement | false
  /** Other paths that belong to this destination. */
  matches?: readonly string[]
}

export type CommandCatalogSnapshot = CatalogSnapshot<CommandEntry>

declare module '@deepseek-ai/cordis' {
  interface Context {
    commandCatalog: Catalog<CommandEntry>
  }
}

/**
 * The single source of navigation order. Destinations run left to right from the largest scope to the
 * smallest (resources → courses → knowledge → notes → papers), which keeps notes and papers side by side
 * for switching. Gaps in `order` take new entries.
 */
export const CORE_COMMANDS: CommandEntry[] = [
  { id: 'courses', labelKey: 'Courses', icon: GraduationCap, path: '/courses', order: 10, navigation: 'start', matches: ['/resource-management'] },
  { id: 'knowledge', labelKey: 'Knowledge', shortLabelKey: 'Topics', icon: Library, path: '/knowledge', order: 20, navigation: 'start', matches: ['/review'] },
  { id: 'html-notes', labelKey: 'HTML Notes', shortLabelKey: 'Notes', icon: NotebookText, path: '/html-notes', order: 30, navigation: 'start' },
  { id: 'paper-reader', labelKey: 'Paper Reader', shortLabelKey: 'Papers', icon: BookOpen, path: '/paper-reader', order: 40, navigation: 'start' },
  { id: 'setting', labelKey: 'Setting', icon: Settings, path: '/setting', order: 50, navigation: 'end' },
]

/** The global navigation destinations in their displayed order, optionally those of one app bar region. */
export function navigationCommands(entries: readonly CommandEntry[], placement?: NavigationPlacement): CommandEntry[] {
  return entries
    .filter((entry) => (placement ? entry.navigation === placement : entry.navigation !== false))
    .sort((a, b) => a.order - b.order)
}

const pathMatches = (pathname: string, path: string): boolean => pathname === path || pathname.startsWith(`${path}/`)

/** The navigation destination a pathname belongs to; `/` opens the notes workspace. */
export function commandForPath(entries: readonly CommandEntry[], pathname: string): CommandEntry | undefined {
  return navigationCommands(entries).find(
    (entry) =>
      pathMatches(pathname, entry.path) ||
      entry.matches?.some((path) => pathMatches(pathname, path)) ||
      (pathname === '/' && entry.id === 'html-notes'),
  )
}

export function registerCommand(ctx: Context, entry: CommandEntry): void {
  ctx.effect(() => ctx.commandCatalog.add(entry), `command:${entry.id}`)
}
