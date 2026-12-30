import type { Context } from '@deepseek-ai/cordis'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Catalog } from '../catalog'
import { CORE_PURPOSES } from '../purposes'
import { CORE_COMMANDS } from '../commands'
import { panelCatalogFromEntries, type PanelCatalogSnapshot, type PanelSlot } from '../workbenchPanels'
import { settingsCatalogFromEntries, settingsItemsFromEntries, type SettingsCatalogSnapshot } from '../settingsCatalog'

function observeSlotEntries<T>(
  ctx: Context,
  slots: readonly string[],
  project: () => T,
): HostObservable<T> {
  let snapshot = project()
  const listeners = new Set<() => void>()
  ctx.on('slots/changed', (key: string) => {
    if (!slots.includes(key)) return
    snapshot = project()
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (error) {
        console.error(`${key} catalog subscriber failed:`, error)
      }
    }
  })
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

function panelCatalogSource<K extends PanelSlot>(ctx: Context, slot: K): HostObservable<PanelCatalogSnapshot<K>> {
  return observeSlotEntries(ctx, [slot], () => panelCatalogFromEntries<K>(ctx.slots.entriesOfSlot(slot)))
}

function settingsCatalogSource(ctx: Context): HostObservable<SettingsCatalogSnapshot> {
  return observeSlotEntries(ctx, ['settings.section', 'settings.item'], () => ({
    sections: settingsCatalogFromEntries(ctx.slots.entriesOfSlot('settings.section')),
    items: settingsItemsFromEntries(ctx.slots.entriesOfSlot('settings.item')),
  }))
}

/** Core services and purposes available before any UI plugin loads. */
export const coreCatalogPlugin = {
  name: 'skiplec-core-catalog',
  apply(ctx: Context) {
    new Catalog(ctx, 'purposeCatalog')
    new Catalog(ctx, 'commandCatalog')
    new Catalog(ctx, 'routeCatalog')
    for (const purpose of CORE_PURPOSES) {
      ctx.effect(() => ctx.purposeCatalog.add(purpose), `purpose:${String(purpose.id)}`)
    }
    for (const command of CORE_COMMANDS) {
      ctx.effect(() => ctx.commandCatalog.add(command), `command:${command.id}`)
    }
  },
}

/** Publish catalog sources and slot-entry catalogs as root standard hooks for slot components. */
export const rootHooksPlugin = {
  name: 'skiplec-root-hooks',
  inject: ['slots', 'purposeCatalog', 'commandCatalog', 'routeCatalog'],
  apply(ctx: Context) {
    ctx.slots.provideRoot({
      hooks: {
        workbenchPanels: panelCatalogSource(ctx, 'workbench.panel'),
        paperPanels: panelCatalogSource(ctx, 'paper.panel'),
        purposes: ctx.purposeCatalog.source,
        commands: ctx.commandCatalog.source,
        routes: ctx.routeCatalog.source,
        settingsSections: settingsCatalogSource(ctx),
      },
    })
  },
}
