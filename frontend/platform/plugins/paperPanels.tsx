import type { Context } from '@deepseek-ai/cordis'
import { BookOpen, ImageIcon, List, MessageCircle, NotebookPen } from 'lucide-react'
import { lazyComponent } from '../lazyComponent'
import { registerPaperPanel, type PanelContribution } from '../workbenchPanels'

type PaperPanel = PanelContribution<'paper.panel'>

function lazyPaperPanel(loader: () => Promise<{ default: PaperPanel['component'] }>): PaperPanel['component'] {
  return lazyComponent(loader) as PaperPanel['component']
}

const libraryPanel = {
  defaultSlot: 'left',
  keepAlive: false,
  minSplitExtent: 160,
  shrinkOrder: 2,
} as const

const paperPanels: PaperPanel[] = [
  {
    ...libraryPanel,
    id: 'files',
    labelKey: 'Files',
    icon: List,
    order: 0,
    ownHeader: true,
    component: lazyPaperPanel(() => import('../panels/PaperFilesPanel')),
  },
  {
    id: 'pdf',
    labelKey: 'PDF',
    icon: BookOpen,
    defaultSlot: 'left',
    order: 1,
    ownHeader: true,
    keepAlive: true,
    minSplitExtent: 240,
    shrinkOrder: 0,
    widthShare: 0.45,
    widthRange: { min: 320, max: 720 },
    component: lazyPaperPanel(() => import('../panels/PaperPdfPanel')),
  },
  {
    ...libraryPanel,
    id: 'figures',
    labelKey: 'Figures',
    icon: ImageIcon,
    order: 2,
    component: lazyPaperPanel(() => import('../panels/PaperFiguresPanel')),
  },
  {
    ...libraryPanel,
    id: 'notes',
    labelKey: 'Notes',
    icon: NotebookPen,
    order: 3,
    component: lazyPaperPanel(() => import('../panels/PaperNotesPanel')),
  },
  {
    id: 'chat',
    labelKey: 'Chat',
    icon: MessageCircle,
    defaultSlot: 'right',
    order: 4,
    ownHeader: true,
    keepAlive: true,
    minSplitExtent: 200,
    shrinkOrder: 1,
    component: lazyPaperPanel(() => import('../panels/PaperChatPanel')),
  },
]

export const paperPanelsPlugin = {
  name: 'skiplec-paper-panels',
  inject: ['slots'],
  apply(ctx: Context) {
    for (const panel of paperPanels) registerPaperPanel(ctx, panel)
  },
}
