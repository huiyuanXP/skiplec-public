import type { LucideIcon } from 'lucide-react'
import type { HighlightColor } from '../highlightColors'

export type ActionSurface = 'top' | 'floating' | 'contextual' | 'lightbox'

export type ActionTarget = 'text' | 'block' | 'figure' | 'table' | 'image'

export type ReadingPanel = 'note' | 'paper'

export type ContextualTarget = 'figure' | 'table'

export type ActionKind = 'tool' | 'command'

export const READING_ACTION_IDS = [
  'select',
  'highlight',
  'erase-highlight',
  'translate-selection',
  'full-text-translation',
  'copy',
  'ask-vibe',
  'add-to-chat',
  'save-knowledge',
  'annotate',
  'format',
  'translate-table',
  'export-csv',
  'explain',
  'explain-image',
  'add-to-board',
  'copy-image',
  'download-image',
  'zoom-in',
  'zoom-out',
  'close-image',
] as const

export type ReadingActionId = (typeof READING_ACTION_IDS)[number]

export type ActionResult = void | Promise<void>

/** Runtime implementations supplied by the active note or paper reader. */
export interface ReadingActionCommands {
  select?: () => ActionResult
  highlight?: (color: HighlightColor) => ActionResult
  eraseHighlight?: () => ActionResult
  translateSelection?: () => ActionResult
  fullTextTranslation?: () => ActionResult
  copy?: () => ActionResult
  askVibe?: () => ActionResult
  addToChat?: () => ActionResult
  saveKnowledge?: () => ActionResult
  annotate?: () => ActionResult
  format?: () => ActionResult
  translateTable?: () => ActionResult
  exportCsv?: () => ActionResult
  explain?: () => ActionResult
  explainImage?: () => ActionResult
  addToBoard?: () => ActionResult
  copyImage?: () => ActionResult
  downloadImage?: () => ActionResult
  zoomIn?: () => ActionResult
  zoomOut?: () => ActionResult
  closeImage?: () => ActionResult
}

export interface ReadingActionContext {
  panel: ReadingPanel
  surface: ActionSurface
  target: ActionTarget | null
  /** Actions whose implementation and target requirements are met for this surface and target. */
  capabilities: ReadonlySet<ReadingActionId>
  commands: ReadingActionCommands
  highlightColor?: HighlightColor
  selectionText?: string
  targetBlockId?: string | null
  contextualKind?: ContextualTarget | null
}

export interface ReadingActionDefinition {
  id: ReadingActionId
  label: string
  shortLabel?: string
  icon: LucideIcon
  shortcut?: string
  kind: ActionKind
  surfaces: readonly ActionSurface[]
  /** Reader kinds allowed on each surface; omitted means every reader that wires the action. */
  placements?: Partial<Record<ActionSurface, readonly ReadingPanel[]>>
  targets: readonly ActionTarget[]
  /** Palette option rendered inside the highlight group rather than as its own toolbar button. */
  paletteOnly?: boolean
  /** Folds into the overflow menu after the toolbar first switches to icons. */
  secondary?: boolean
  /** Surfaces where this action is secondary; overrides `secondary` when set. */
  secondarySurfaces?: readonly ActionSurface[]
  /** Fixed toolbar actions such as the top Select tool and Close image preview stay visible and cannot be hidden in Settings. */
  fixed?: boolean
  /** Actions rendered at a fixed spot outside the ordered toolbar row keep their checkbox but cannot be reordered. */
  positionFixed?: boolean
  isEnabled(ctx: ReadingActionContext): boolean
  run(ctx: ReadingActionContext): ActionResult
}
