import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Sparkles } from 'lucide-react'
import { lazyComponent } from '../../platform/lazyComponent'
import { registerWorkbenchPanel } from '../../platform/workbenchPanels'
import { registerPurpose } from '../../platform/purposes'
import { registerSlotContribution } from '../../platform/register'
import type { DecorationOwner, TermActionOwner } from '../../platform/slots'
import { accountSession, onSignOut } from '../../lib/accountSession'
import { apiService } from '../../services/api'
import { subscribeNotesDeleted } from '../../lib/noteDeletions'
import { registerVibeSelectionHandler } from '../../lib/vibeSelectionBridge'
import { createVibeRuntime } from './vibeRuntime'
import { createVibeStore, type VibeInjection } from './vibeStore'

const LazyVibePanel = lazyComponent<PropsRuntime<'workbench.panel'> & VibeInjection>(() =>
  import('./vibeComponents').then((module) => ({ default: module.VibePanel })),
)
const LazyStudyDecoration = lazyComponent<DecorationOwner & VibeInjection>(
  () => import('./vibeComponents').then((module) => ({ default: module.StudyDecoration })),
  { fallback: null },
)
const LazyDeepLearnAction = lazyComponent<TermActionOwner & VibeInjection>(
  () => import('./vibeComponents').then((module) => ({ default: module.DeepLearnAction })),
  { fallback: null },
)
const LazySelfTestAction = lazyComponent<TermActionOwner & VibeInjection>(
  () => import('./vibeComponents').then((module) => ({ default: module.SelfTestAction })),
  { fallback: null },
)

function stopRuns() {
  void apiService.stopVibeTurns().catch(() => undefined)
}

/** A disabled plugin is skipped at startup, before the account is known. */
function stopRunsOnceSignedIn() {
  if (accountSession.getSnapshot() !== null) return stopRuns()
  const unsubscribe = accountSession.subscribe(() => {
    if (accountSession.getSnapshot() === null) return
    unsubscribe()
    stopRuns()
  })
}

function createPlugin() {
  return {
    name: 'skiplec-vibe-study',
    disabled: stopRunsOnceSignedIn,
    inject: ['slots', 'purposeCatalog'],
    apply(ctx: Context) {
      const store = createVibeStore()
      const runtime = createVibeRuntime()
      const injection = { hooks: { vibe: store.source }, vibeActions: store.actions, vibeRuntime: runtime }
      ctx.effect(() => onSignOut(stopRuns), 'skiplec-vibe-sign-out')
      ctx.effect(() => {
        let account = accountSession.getSnapshot()
        const unsubscribe = accountSession.subscribe(() => {
          const previous = account
          account = accountSession.getSnapshot()
          if (previous === null) return
          runtime.reset()
          store.actions.reset()
        })
        return () => {
          unsubscribe()
          runtime.dispose()
        }
      }, 'skiplec-vibe-runtime')
      ctx.effect(
        () =>
          subscribeNotesDeleted((taskIds) => {
            for (const taskId of taskIds) runtime.forgetNote(taskId)
          }),
        'skiplec-vibe-note-deletions',
      )
      ctx.effect(
        () =>
          registerVibeSelectionHandler((passage, taskId) => {
            store.actions.openSelection(passage, taskId)
          }),
        'skiplec-vibe-selection-bridge',
      )
      registerPurpose(ctx, {
        id: 'vibe_study',
        labelKey: 'Vibe Study',
        descriptionKey: 'Used for Vibe Study explanations and branches.',
        order: 3,
        defaultable: true,
        modelSource: 'chat',
      })
      registerWorkbenchPanel(ctx, {
        id: 'vibe',
        labelKey: 'Vibe Study',
        icon: Sparkles,
        defaultSlot: 'right',
        order: 0,
        priority: 10,
        ownHeader: true,
        keepAlive: true,
        minSplitExtent: 200,
        shrinkOrder: 1,
        urlPanel: true,
        urlOrder: 1,
        component: LazyVibePanel as never,
        inject: () => injection,
      })
      registerSlotContribution(
        ctx,
        'note.decoration',
        { id: 'study-anchors', order: 10 },
        LazyStudyDecoration,
        () => injection,
      )
      registerSlotContribution(
        ctx,
        'term.action',
        { id: 'deep-learn', order: 10 },
        LazyDeepLearnAction,
        () => injection,
      )
      registerSlotContribution(
        ctx,
        'term.action',
        { id: 'self-test', order: 11 },
        LazySelfTestAction,
        () => injection,
      )
    },
  }
}

export const vibeStudyPlugin = createPlugin()
