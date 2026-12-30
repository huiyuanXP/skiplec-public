import type { Context } from '@deepseek-ai/cordis'
import type { ClientModuleLoader, ClientModuleRecord } from '../../sdk/ts/ui-renderer/src/client/styles/module-types.ts'
import type { SlotScopeAdapter, StandardSourceBinding } from '@deepseek-ai/dsh-client-ui-slots/client'

/**
 * Minimal client-module service for the copied ui-renderer. Skiplec's M7a shell lives
 * in one bundle, so there are no separately loaded module records or scoped stylesheets
 * yet; plugin bundles will register themselves here in a later migration step.
 */
export function createModuleService(): ClientModuleLoader & {
  activeRecords(): Iterable<ClientModuleRecord>
} {
  return {
    subscribeModules: () => () => undefined,
    activeRecords: () => [],
    resolveAsset: (reference: string) => reference,
  }
}

export function provideModuleService(ctx: Context): void {
  ctx.reflect.provide('modules' as never, createModuleService() as never)
}

const absentBinding: StandardSourceBinding = {
  key: undefined,
  hooks: {},
  keyedHooks: {},
  props: {},
}

/** Root-only slots still need the renderer's session scope adapter to mount. */
export function installAbsentSessionScope(ctx: Context): void {
  const source = {
    getSnapshot: () => absentBinding,
    subscribe: () => () => undefined,
  }
  const adapter: SlotScopeAdapter = {
    current: source,
    bindingSource: () => source,
  }
  ctx.slots.installScope('session', adapter)
}
