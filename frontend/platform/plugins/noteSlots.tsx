import type { Context } from '@deepseek-ai/cordis'
import { lazyComponent } from '../lazyComponent'
import { registerSlotContribution } from '../register'
import {
  DownloadAction,
  EnrichAction,
  ExplainAction,
  ReconnectSharedMediaAction,
  RegenerateAction,
  ShareAction,
  VersionHistoryAction,
} from '../noteSlotComponents'

export const noteSlotsPlugin = {
  name: 'skiplec-note-slots',
  inject: ['slots'],
  apply(ctx: Context) {
    registerSlotContribution(
      ctx,
      'note.decoration',
      { id: 'knowledge-layer', order: 0 },
      lazyComponent(() => import('../panels/KnowledgeDecoration'), { fallback: null }) as never,
    )
    registerSlotContribution(
      ctx,
      'note.decoration',
      { id: 'quick-check', order: 1 },
      lazyComponent(() => import('../panels/QuickCheckDecoration'), { fallback: null }) as never,
    )
    registerSlotContribution(ctx, 'term.action', { id: 'explain', order: 0 }, ExplainAction)
    registerSlotContribution(ctx, 'note.toolbarAction', { id: 'share', order: 0 }, ShareAction)
    registerSlotContribution(ctx, 'note.toolbarAction', { id: 'version-history', order: 1 }, VersionHistoryAction)
    registerSlotContribution(ctx, 'note.toolbarAction', { id: 'reconnect-shared-media', order: 2 }, ReconnectSharedMediaAction)
    registerSlotContribution(ctx, 'note.toolbarAction', { id: 'regenerate', order: 3 }, RegenerateAction)
    registerSlotContribution(ctx, 'note.toolbarAction', { id: 'enrich', order: 4 }, EnrichAction)
    registerSlotContribution(ctx, 'note.toolbarAction', { id: 'download', order: 5 }, DownloadAction)
  },
}
