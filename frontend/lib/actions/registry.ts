import {
  BookmarkPlus,
  ClipboardCopy,
  Copy,
  Download,
  Eraser,
  FileSpreadsheet,
  Highlighter,
  Languages,
  LayoutGrid,
  Lightbulb,
  MessageSquarePlus,
  MousePointer2,
  NotebookPen,
  Sparkles,
  Type,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import type {
  ActionSurface,
  ActionTarget,
  ReadingActionContext,
  ReadingActionDefinition,
  ReadingActionId,
  ReadingPanel,
} from './types'
import { READING_ACTION_IDS } from './types'

const ALL_PANELS: readonly ReadingPanel[] = ['note', 'paper']

function hasTarget(ctx: ReadingActionContext, targets: readonly ActionTarget[]): boolean {
  return ctx.target !== null && targets.includes(ctx.target)
}

function isAvailable(ctx: ReadingActionContext, id: ReadingActionId): boolean {
  return ctx.capabilities.has(id)
}

export const READING_ACTIONS: Readonly<Record<ReadingActionId, ReadingActionDefinition>> = {
  select: {
    id: 'select',
    label: 'Select',
    icon: MousePointer2,
    shortcut: 'V',
    kind: 'tool',
    surfaces: ['top'],
    placements: { top: ALL_PANELS },
    targets: ['text', 'block', 'figure', 'table', 'image'],
    fixed: true,
    isEnabled: (ctx) => isAvailable(ctx, 'select'),
    run: (ctx) => ctx.commands.select?.(),
  },
  highlight: {
    id: 'highlight',
    label: 'Highlight',
    icon: Highlighter,
    shortcut: 'H',
    kind: 'tool',
    surfaces: ['top', 'floating'],
    placements: { top: ALL_PANELS, floating: ALL_PANELS },
    targets: ['text'],
    isEnabled: (ctx) => isAvailable(ctx, 'highlight') && (ctx.surface === 'top' || ctx.target === 'text'),
    run: (ctx) => ctx.commands.highlight?.(ctx.highlightColor ?? 'yellow'),
  },
  'erase-highlight': {
    id: 'erase-highlight',
    label: 'Eraser',
    icon: Eraser,
    kind: 'command',
    surfaces: ['top', 'floating'],
    placements: { top: ALL_PANELS, floating: ALL_PANELS },
    targets: ['text'],
    paletteOnly: true,
    isEnabled: (ctx) => isAvailable(ctx, 'erase-highlight') && (ctx.surface === 'top' || ctx.target === 'text'),
    run: (ctx) => ctx.commands.eraseHighlight?.(),
  },
  'translate-selection': {
    id: 'translate-selection',
    label: 'Translate passage',
    shortLabel: 'Translate',
    icon: Languages,
    shortcut: 'T',
    kind: 'tool',
    surfaces: ['top', 'floating'],
    placements: { top: ['paper'], floating: ['paper'] },
    targets: ['text', 'block'],
    positionFixed: true,
    isEnabled: (ctx) =>
      isAvailable(ctx, 'translate-selection') &&
      (ctx.surface === 'top' || hasTarget(ctx, ['text', 'block'])),
    run: (ctx) => ctx.commands.translateSelection?.(),
  },
  'full-text-translation': {
    id: 'full-text-translation',
    label: 'Full-text translation',
    icon: Languages,
    kind: 'command',
    surfaces: ['top'],
    placements: { top: ['paper'] },
    targets: ['block', 'table'],
    positionFixed: true,
    isEnabled: (ctx) => isAvailable(ctx, 'full-text-translation'),
    run: (ctx) => ctx.commands.fullTextTranslation?.(),
  },
  copy: {
    id: 'copy',
    label: 'Copy',
    icon: ClipboardCopy,
    kind: 'command',
    surfaces: ['floating'],
    placements: { floating: ALL_PANELS },
    targets: ['text', 'block'],
    secondary: true,
    isEnabled: (ctx) => isAvailable(ctx, 'copy') && hasTarget(ctx, ['text', 'block']),
    run: (ctx) => ctx.commands.copy?.(),
  },
  'ask-vibe': {
    id: 'ask-vibe',
    label: 'Ask Vibe',
    shortLabel: 'Vibe Study',
    icon: Sparkles,
    shortcut: 'S',
    kind: 'tool',
    surfaces: ['top', 'floating', 'lightbox'],
    placements: { top: ['note'], floating: ['note'], lightbox: ['note'] },
    targets: ['text', 'block', 'image'],
    secondarySurfaces: ['top'],
    isEnabled: (ctx) =>
      isAvailable(ctx, 'ask-vibe') &&
      (ctx.surface === 'top' || ctx.target === 'text' || (ctx.surface === 'lightbox' && ctx.target === 'image')),
    run: (ctx) => ctx.commands.askVibe?.(),
  },
  'add-to-chat': {
    id: 'add-to-chat',
    label: 'Add to Chat',
    shortLabel: 'Add to Chat',
    icon: MessageSquarePlus,
    shortcut: 'A',
    kind: 'tool',
    surfaces: ['top', 'floating'],
    placements: { top: ['paper'], floating: ALL_PANELS },
    targets: ['text', 'block'],
    secondarySurfaces: ['top'],
    isEnabled: (ctx) =>
      isAvailable(ctx, 'add-to-chat') && (ctx.surface === 'top' || hasTarget(ctx, ['text', 'block'])),
    run: (ctx) => ctx.commands.addToChat?.(),
  },
  'save-knowledge': {
    id: 'save-knowledge',
    label: 'Save as knowledge point',
    shortLabel: 'Knowledge',
    icon: BookmarkPlus,
    shortcut: 'K',
    kind: 'tool',
    surfaces: ['top', 'floating'],
    placements: { top: ['note'], floating: ['note'] },
    targets: ['text'],
    secondary: true,
    isEnabled: (ctx) => isAvailable(ctx, 'save-knowledge') && (ctx.surface === 'top' || ctx.target === 'text'),
    run: (ctx) => ctx.commands.saveKnowledge?.(),
  },
  annotate: {
    id: 'annotate',
    label: 'Annotate',
    icon: NotebookPen,
    shortcut: 'N',
    kind: 'tool',
    surfaces: ['top', 'floating'],
    placements: { top: ['paper'], floating: ['paper'] },
    targets: ['text', 'block'],
    secondary: true,
    isEnabled: (ctx) =>
      isAvailable(ctx, 'annotate') && (ctx.surface === 'top' || hasTarget(ctx, ['text', 'block'])),
    run: (ctx) => ctx.commands.annotate?.(),
  },
  format: {
    id: 'format',
    label: 'Format',
    icon: Type,
    shortcut: 'F',
    kind: 'command',
    surfaces: ['floating'],
    placements: { floating: ['note'] },
    targets: ['text'],
    secondary: true,
    isEnabled: (ctx) => isAvailable(ctx, 'format') && ctx.target === 'text',
    run: (ctx) => ctx.commands.format?.(),
  },
  'translate-table': {
    id: 'translate-table',
    label: 'Translate table',
    icon: Languages,
    kind: 'command',
    surfaces: ['contextual'],
    placements: { contextual: ['paper'] },
    targets: ['table'],
    isEnabled: (ctx) => isAvailable(ctx, 'translate-table') && ctx.target === 'table',
    run: (ctx) => ctx.commands.translateTable?.(),
  },
  'export-csv': {
    id: 'export-csv',
    label: 'Export CSV',
    icon: FileSpreadsheet,
    kind: 'command',
    surfaces: ['contextual'],
    placements: { contextual: ['paper'] },
    targets: ['table'],
    isEnabled: (ctx) => isAvailable(ctx, 'export-csv') && ctx.target === 'table',
    run: (ctx) => ctx.commands.exportCsv?.(),
  },
  explain: {
    id: 'explain',
    label: 'Explain',
    icon: Lightbulb,
    kind: 'command',
    surfaces: ['contextual'],
    placements: { contextual: ['paper'] },
    targets: ['table'],
    isEnabled: (ctx) => isAvailable(ctx, 'explain') && ctx.target === 'table',
    run: (ctx) => ctx.commands.explain?.(),
  },
  'explain-image': {
    id: 'explain-image',
    label: 'Explain this image',
    icon: Lightbulb,
    kind: 'command',
    surfaces: ['contextual', 'lightbox'],
    placements: { contextual: ['paper'], lightbox: ALL_PANELS },
    targets: ['figure', 'image'],
    isEnabled: (ctx) => isAvailable(ctx, 'explain-image') && hasTarget(ctx, ['figure', 'image']),
    run: (ctx) => ctx.commands.explainImage?.(),
  },
  'add-to-board': {
    id: 'add-to-board',
    label: 'Add to board',
    icon: LayoutGrid,
    kind: 'command',
    surfaces: ['contextual', 'lightbox'],
    placements: { contextual: ['paper'], lightbox: ['paper'] },
    targets: ['figure', 'image'],
    isEnabled: (ctx) => isAvailable(ctx, 'add-to-board') && hasTarget(ctx, ['figure', 'image']),
    run: (ctx) => ctx.commands.addToBoard?.(),
  },
  'copy-image': {
    id: 'copy-image',
    label: 'Copy image',
    icon: Copy,
    kind: 'command',
    surfaces: ['contextual', 'lightbox'],
    placements: { contextual: ['paper'], lightbox: ALL_PANELS },
    targets: ['figure', 'image'],
    isEnabled: (ctx) => isAvailable(ctx, 'copy-image') && hasTarget(ctx, ['figure', 'image']),
    run: (ctx) => ctx.commands.copyImage?.(),
  },
  'download-image': {
    id: 'download-image',
    label: 'Download',
    icon: Download,
    kind: 'command',
    surfaces: ['lightbox'],
    placements: { lightbox: ALL_PANELS },
    targets: ['image'],
    isEnabled: (ctx) => isAvailable(ctx, 'download-image') && ctx.target === 'image',
    run: (ctx) => ctx.commands.downloadImage?.(),
  },
  'zoom-in': {
    id: 'zoom-in',
    label: 'Zoom in',
    icon: ZoomIn,
    kind: 'command',
    surfaces: ['contextual', 'lightbox'],
    placements: { contextual: ['paper'], lightbox: ALL_PANELS },
    targets: ['figure', 'image'],
    isEnabled: (ctx) => isAvailable(ctx, 'zoom-in') && hasTarget(ctx, ['figure', 'image']),
    run: (ctx) => ctx.commands.zoomIn?.(),
  },
  'zoom-out': {
    id: 'zoom-out',
    label: 'Zoom out',
    icon: ZoomOut,
    kind: 'command',
    surfaces: ['lightbox'],
    placements: { lightbox: ALL_PANELS },
    targets: ['image'],
    isEnabled: (ctx) => isAvailable(ctx, 'zoom-out') && ctx.target === 'image',
    run: (ctx) => ctx.commands.zoomOut?.(),
  },
  'close-image': {
    id: 'close-image',
    label: 'Close image preview',
    icon: X,
    kind: 'command',
    surfaces: ['lightbox'],
    placements: { lightbox: ALL_PANELS },
    targets: ['image'],
    fixed: true,
    isEnabled: (ctx) => isAvailable(ctx, 'close-image') && ctx.target === 'image',
    run: (ctx) => ctx.commands.closeImage?.(),
  },
}

export const READING_ACTION_LIST: readonly ReadingActionDefinition[] = READING_ACTION_IDS.map(
  (id) => READING_ACTIONS[id],
)

/** Registry actions kept for shortcuts and internal state that render no toolbar button. */
export const INTERNAL_ACTION_IDS: ReadonlySet<ReadingActionId> = new Set(['select'])

/** Default top toolbar order shared by the settings editor and fresh readers. */
export const DEFAULT_TOP_ACTIONS: readonly ReadingActionId[] = [
  'select',
  'translate-selection',
  'highlight',
  'annotate',
  'save-knowledge',
  'ask-vibe',
  'add-to-chat',
  'full-text-translation',
]

export const DEFAULT_FLOATING_ACTIONS: readonly ReadingActionId[] = [
  'highlight',
  'ask-vibe',
  'add-to-chat',
  'save-knowledge',
  'translate-selection',
  'annotate',
  'format',
  'copy',
]

export function isReadingActionId(value: unknown): value is ReadingActionId {
  return typeof value === 'string' && (READING_ACTION_IDS as readonly string[]).includes(value)
}

export function isSecondaryAction(action: ReadingActionDefinition, surface: ActionSurface): boolean {
  if (action.secondarySurfaces) return action.secondarySurfaces.includes(surface)
  return action.secondary === true
}

export function isActionPlacement(action: ReadingActionDefinition, surface: ActionSurface, panel: ReadingPanel): boolean {
  if (!action.surfaces.includes(surface)) return false
  const allowed = action.placements?.[surface]
  return allowed ? allowed.includes(panel) : true
}

export function actionLabel(action: ReadingActionDefinition, surface: ActionSurface): string {
  return surface === 'top' ? (action.shortLabel ?? action.label) : action.label
}

export interface ActionPreferenceSelection {
  top: readonly ReadingActionId[]
  floating: readonly ReadingActionId[]
  hidden: readonly ReadingActionId[]
}

/** Actions rendered for one surface, in preference order, excluding hidden or unavailable entries. */
export function toolbarActionsFor(
  surface: 'top' | 'floating',
  ctx: ReadingActionContext,
  preferences: ActionPreferenceSelection,
): ReadingActionDefinition[] {
  const hidden = new Set(preferences.hidden)
  const ordered = surface === 'top' ? preferences.top : preferences.floating
  const seen = new Set<ReadingActionId>()
  const result: ReadingActionDefinition[] = []
  for (const id of ordered) {
    if (seen.has(id)) continue
    seen.add(id)
    const action = READING_ACTIONS[id]
    if (!action || action.paletteOnly) continue
    if (hidden.has(id) && !action.fixed) continue
    if (!isActionPlacement(action, surface, ctx.panel)) continue
    if (!action.isEnabled(ctx)) continue
    result.push(action)
  }
  return result
}

/** Tool actions placed on a panel's top toolbar, in preference order. */
export function topToolIdsFor(
  panel: ReadingPanel,
  preferences: ActionPreferenceSelection,
): ReadingActionId[] {
  const hidden = new Set(preferences.hidden)
  const seen = new Set<ReadingActionId>()
  const result: ReadingActionId[] = []
  for (const id of preferences.top) {
    if (seen.has(id)) continue
    seen.add(id)
    const action = READING_ACTIONS[id]
    if (!action || action.kind !== 'tool' || action.paletteOnly) continue
    if (hidden.has(id) && !action.fixed) continue
    if (!isActionPlacement(action, 'top', panel)) continue
    result.push(id)
  }
  return result
}

/** Figure contextual actions lead with Zoom, then board, explanation and copy. */
const FIGURE_GROUP_ORDER: readonly ReadingActionId[] = ['zoom-in', 'add-to-board', 'explain-image', 'copy-image']

/** Contextual group actions for a selected paper figure or table. */
export function contextualActionsFor(
  kind: 'figure' | 'table',
  baseCtx: Omit<ReadingActionContext, 'surface' | 'target' | 'contextualKind'>,
  hidden: readonly ReadingActionId[] = [],
): ReadingActionDefinition[] {
  const hiddenSet = new Set(hidden)
  const ctx: ReadingActionContext = {
    ...baseCtx,
    surface: 'contextual',
    target: kind,
    contextualKind: kind,
  }
  const actions = READING_ACTION_LIST.filter(
    (action) =>
      !action.paletteOnly &&
      (!hiddenSet.has(action.id) || action.fixed === true) &&
      isActionPlacement(action, 'contextual', ctx.panel) &&
      action.isEnabled(ctx),
  )
  if (kind !== 'figure') return actions
  return actions.sort((a, b) => FIGURE_GROUP_ORDER.indexOf(a.id) - FIGURE_GROUP_ORDER.indexOf(b.id))
}

export const LIGHTBOX_ACTIONS: readonly ReadingActionId[] = [
  'zoom-out',
  'zoom-in',
  'add-to-board',
  'explain-image',
  'ask-vibe',
  'copy-image',
  'download-image',
  'close-image',
]

/** Image-preview bottom actions, in the preview toolbar order. */
export function lightboxActionsFor(
  baseCtx: Omit<ReadingActionContext, 'surface' | 'target' | 'contextualKind'>,
  hidden: readonly ReadingActionId[] = [],
): ReadingActionDefinition[] {
  const hiddenSet = new Set(hidden)
  const ctx: ReadingActionContext = {
    ...baseCtx,
    surface: 'lightbox',
    target: 'image',
    contextualKind: null,
  }
  return LIGHTBOX_ACTIONS.flatMap((id) => {
    const action = READING_ACTIONS[id]
    if (!action || action.paletteOnly) return []
    if (hiddenSet.has(id) && !action.fixed) return []
    if (!isActionPlacement(action, 'lightbox', ctx.panel)) return []
    if (!action.isEnabled(ctx)) return []
    return [action]
  })
}

/** Runs one enabled registry action; disabled actions never reach their command. */
export async function executeReadingAction(
  action: ReadingActionDefinition,
  ctx: ReadingActionContext,
): Promise<void> {
  if (!action.isEnabled(ctx)) return
  await action.run(ctx)
}
