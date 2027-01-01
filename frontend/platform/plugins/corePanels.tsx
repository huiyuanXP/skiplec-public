import { FileText, MessageCircle, Network, NotebookText, Video } from 'lucide-react'
import type { Context } from '@deepseek-ai/cordis'
import { registerWorkbenchPanel, type PanelContribution } from '../workbenchPanels'
import { CORE_PANEL_IDS } from '../corePanelIds'
import { lazyComponent } from '../lazyComponent'

export const notesPanelContribution: PanelContribution = {
  id: CORE_PANEL_IDS.notes,
  labelKey: 'Notes',
  icon: NotebookText,
  defaultSlot: 'left',
  order: 0,
  ownHeader: true,
  minSplitExtent: 160,
  shrinkOrder: 2,
  component: lazyComponent(() => import('../panels/NotesPanel')) as never,
}

export const pdfPanelContribution: PanelContribution = {
  id: CORE_PANEL_IDS.pdf,
  labelKey: 'PDF',
  icon: FileText,
  defaultSlot: 'left',
  order: 1,
  ownHeader: true,
  keepAlive: true,
  minSplitExtent: 240,
  shrinkOrder: 0,
  widthShare: 0.45,
  widthRange: { min: 360, max: 720 },
  disabled: (owner) => !owner.pdf.url,
  disabledReason: (owner) =>
    owner.t(owner.pdf.manifestFailed ? 'Could not load the PDF list. Use Retry above the note.' : 'No PDF available'),
  component: lazyComponent(() => import('../panels/PdfPanel')) as never,
}

export const videoPanelContribution: PanelContribution = {
  id: CORE_PANEL_IDS.video,
  labelKey: 'Video',
  icon: Video,
  defaultSlot: 'left',
  order: 2,
  keepAlive: true,
  minSplitExtent: 240,
  shrinkOrder: 0,
  disabled: (owner) => !owner.video.url,
  disabledReason: (owner) => owner.t('No video available'),
  component: lazyComponent(() => import('../panels/VideoPanel')) as never,
}

export const mindMapPanelContribution: PanelContribution = {
  id: CORE_PANEL_IDS.map,
  labelKey: 'MindMap',
  icon: Network,
  defaultSlot: 'top',
  // Fits a note with about a dozen knowledge points at a readable size.
  defaultHeight: 500,
  order: 0,
  minSplitExtent: 160,
  shrinkOrder: 1,
  urlPanel: true,
  urlOrder: 2,
  component: lazyComponent(() => import('../panels/MapPanel')) as never,
}

export const chatPanelContribution: PanelContribution = {
  id: CORE_PANEL_IDS.chat,
  labelKey: 'Chat',
  icon: MessageCircle,
  defaultSlot: 'right',
  order: 1,
  ownHeader: true,
  keepAlive: true,
  minSplitExtent: 200,
  shrinkOrder: 1,
  urlPanel: true,
  urlOrder: 0,
  component: lazyComponent(() => import('../panels/ChatPanel')) as never,
}

export const notesPlugin = {
  name: 'skiplec-notes',
  inject: ['slots'],
  apply(ctx: Context) {
    registerWorkbenchPanel(ctx, notesPanelContribution)
  },
}

export const pdfPlugin = {
  name: 'skiplec-pdf',
  inject: ['slots'],
  apply(ctx: Context) {
    registerWorkbenchPanel(ctx, pdfPanelContribution)
  },
}

export const videoPlugin = {
  name: 'skiplec-video',
  inject: ['slots'],
  apply(ctx: Context) {
    registerWorkbenchPanel(ctx, videoPanelContribution)
  },
}

export const mindMapPlugin = {
  name: 'skiplec-mindmap',
  inject: ['slots'],
  apply(ctx: Context) {
    registerWorkbenchPanel(ctx, mindMapPanelContribution)
  },
}

export const chatPlugin = {
  name: 'skiplec-chat',
  inject: ['slots'],
  apply(ctx: Context) {
    registerWorkbenchPanel(ctx, chatPanelContribution)
  },
}

export const corePanelPlugins = [notesPlugin, pdfPlugin, videoPlugin, mindMapPlugin, chatPlugin]
