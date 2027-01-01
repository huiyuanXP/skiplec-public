import type { Context } from '@deepseek-ai/cordis'
import { accountSession } from '../lib/accountSession'
import { apiService } from '../services/api'
import type { PluginView, UninstalledPlugin } from '../services/api/pluginsApi'
import { loadPlugin, type LoadedPlugin } from './pluginHost'

const ENABLED_STORAGE_KEY = 'skiplec.plugins.enabled'
const DISABLED_STORAGE_KEY = 'skiplec.plugins.disabled'

export interface OptionalPluginModule {
  name?: string
  inject?: string[]
  apply?: (ctx: Context) => void | Promise<void>
  disabled?: () => void
  default?: OptionalPluginModule
}

/** Client plugin loaders and manifest defaults; tests pass fake ones. */
export interface OptionalPluginSource {
  loaders: Readonly<Record<string, () => Promise<OptionalPluginModule>>>
  defaultEnabled: Readonly<Record<string, boolean>>
}

export interface PluginStoreSnapshot {
  status: 'loading' | 'ready' | 'error'
  plugins: readonly PluginView[]
  uninstalled: readonly UninstalledPlugin[]
  /** Why the last list request failed; null otherwise. Rows from an earlier success stay. */
  error: unknown
  /** Client halves that failed to load in this browser: plugin id -> message. */
  clientErrors: Readonly<Record<string, string>>
}

const bundledLoaders = import.meta.glob<OptionalPluginModule>('../../plugins/*/client.tsx')
const bundledManifests = import.meta.glob<{ skiplec?: { defaultEnabled?: boolean } }>('../../plugins/*/package.json', {
  eager: true,
  import: 'default',
})

export function pluginIdFromPath(path: string): string {
  const match = /\/plugins\/([^/]+)\/(?:client\.tsx|package\.json)$/.exec(path)
  return match?.[1] ?? path
}

function bundledSource(): OptionalPluginSource {
  const loaders: Record<string, () => Promise<OptionalPluginModule>> = {}
  for (const [path, loader] of Object.entries(bundledLoaders)) loaders[pluginIdFromPath(path)] = loader
  const defaultEnabled: Record<string, boolean> = {}
  for (const id of Object.keys(loaders)) defaultEnabled[id] = true
  for (const [path, manifest] of Object.entries(bundledManifests)) {
    const id = pluginIdFromPath(path)
    if (id in loaders) defaultEnabled[id] = manifest?.skiplec?.defaultEnabled ?? true
  }
  return { loaders, defaultEnabled }
}

let snapshot: PluginStoreSnapshot = {
  status: 'loading',
  plugins: [],
  uninstalled: [],
  error: null,
  clientErrors: {},
}
const listeners = new Set<() => void>()

export const pluginStore = {
  getSnapshot: () => snapshot,
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
}

function emit(): void {
  for (const listener of [...listeners]) listener()
}

function updateSnapshot(patch: Partial<PluginStoreSnapshot>): void {
  snapshot = { ...snapshot, ...patch }
  emit()
}

function readEnabledCache(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(ENABLED_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const cache: Record<string, boolean> = {}
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof value === 'boolean') cache[id] = value
    }
    return cache
  } catch {
    return {}
  }
}

function writeEnabledCache(cache: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(ENABLED_STORAGE_KEY, JSON.stringify(cache))
  } catch {
    // Storage is optional; the server state reloads on the next session.
  }
}

function removeLegacyDisabled(): void {
  try {
    window.localStorage.removeItem(DISABLED_STORAGE_KEY)
  } catch {
    // Storage is optional.
  }
}

function readLegacyDisabled(): { present: boolean; ids: string[] } {
  let raw: string | null
  try {
    raw = window.localStorage.getItem(DISABLED_STORAGE_KEY)
  } catch {
    return { present: false, ids: [] }
  }
  if (raw === null) return { present: false, ids: [] }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      removeLegacyDisabled()
      return { present: false, ids: [] }
    }
    return { present: true, ids: parsed.filter((id): id is string => typeof id === 'string') }
  } catch {
    removeLegacyDisabled()
    return { present: false, ids: [] }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function setClientError(id: string, error: unknown): void {
  updateSnapshot({ clientErrors: { ...snapshot.clientErrors, [id]: errorMessage(error) } })
}

function clearClientError(id: string): void {
  if (!(id in snapshot.clientErrors)) return
  const clientErrors = { ...snapshot.clientErrors }
  delete clientErrors[id]
  updateSnapshot({ clientErrors })
}

let context: Context | null = null
let source: OptionalPluginSource | null = null
let accountUnsubscribe: (() => void) | null = null
let listToken = 0
const loaded = new Map<string, LoadedPlugin>()
const modules = new Map<string, OptionalPluginModule>()
const disabledNotified = new Set<string>()
/** Latest state intent per plugin; server list results yield to newer user toggles. */
const versions = new Map<string, number>()
const queues = new Map<string, Promise<unknown>>()

function pluginSource(): OptionalPluginSource {
  source ??= bundledSource()
  return source
}

function nextVersion(id: string): number {
  const version = (versions.get(id) ?? 0) + 1
  versions.set(id, version)
  return version
}

function enqueue<T>(id: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(id) ?? Promise.resolve()
  const result = previous.then(task, task)
  queues.set(
    id,
    result.then(
      () => undefined,
      () => undefined,
    ),
  )
  return result
}

/**
 * Queue a load or unload for one plugin. A newer intent for the same plugin wins over a task
 * that is still waiting, so quick toggles leave exactly one live registration.
 */
function scheduleSync(id: string, shouldLoad: boolean, expectedVersion = nextVersion(id)): Promise<void> {
  return enqueue(id, async () => {
    if (versions.get(id) !== expectedVersion) return
    await applyState(id, shouldLoad)
  })
}

function callDisabled(id: string, module: OptionalPluginModule): void {
  if (disabledNotified.has(id)) return
  const plugin = module.disabled ? module : module.default
  try {
    plugin?.disabled?.()
  } catch (error) {
    console.warn(`Optional client plugin "${id}" failed to stop`, error)
  }
  disabledNotified.add(id)
}

async function loadPluginState(id: string): Promise<void> {
  if (loaded.has(id) || !context) return
  const loader = pluginSource().loaders[id]
  if (!loader) return
  try {
    const module = await loader()
    modules.set(id, module)
    const apply = module.apply
    if (typeof apply !== 'function') {
      clearClientError(id)
      return
    }
    const instance = await loadPlugin(context, id, { name: module.name ?? id, inject: module.inject, apply })
    loaded.set(id, instance)
    disabledNotified.delete(id)
    clearClientError(id)
  } catch (error) {
    setClientError(id, error)
    console.warn(`Optional client plugin "${id}" failed to load`, error)
  }
}

async function unloadPluginState(id: string): Promise<void> {
  const instance = loaded.get(id)
  if (instance) {
    loaded.delete(id)
    try {
      await instance.dispose()
    } catch (error) {
      console.warn(`Optional client plugin "${id}" failed to unload`, error)
    }
  }
  let module = modules.get(id)
  if (!module) {
    const loader = pluginSource().loaders[id]
    if (!loader) return
    try {
      module = await loader()
      modules.set(id, module)
    } catch (error) {
      setClientError(id, error)
      console.warn(`Optional client plugin "${id}" failed to load`, error)
      return
    }
  }
  clearClientError(id)
  callDisabled(id, module)
}

async function applyState(id: string, shouldLoad: boolean): Promise<void> {
  if (shouldLoad) return loadPluginState(id)
  return unloadPluginState(id)
}

export async function refreshPlugins(): Promise<void> {
  const token = ++listToken
  try {
    // Toggles already under way finish on the server before the list reads it.
    await Promise.all([...queues.values()])
    if (token !== listToken) return
    const versionsAtStart = new Map(versions)
    const result = await apiService.listPlugins()
    if (token !== listToken) return

    const legacy = readLegacyDisabled()
    const legacyIds = new Set(legacy.ids)
    const views = new Map(result.plugins.map((plugin) => [plugin.id, plugin]))
    const isCurrent = () => token === listToken
    if (legacy.present && (await migrateLegacy(legacyIds, views, isCurrent))) removeLegacyDisabled()
    if (!isCurrent()) return

    const changed = (id: string) => (versions.get(id) ?? 0) !== (versionsAtStart.get(id) ?? 0)
    const current = new Map(snapshot.plugins.map((plugin) => [plugin.id, plugin]))
    const plugins = [...views.values()].map((view) => {
      const kept = current.get(view.id)
      return changed(view.id) && kept ? kept : view
    })
    updateSnapshot({ status: 'ready', plugins, uninstalled: result.uninstalled, error: null })

    const cache = readEnabledCache()
    const syncs: Promise<void>[] = []
    const pluginSources = pluginSource()
    for (const id of Object.keys(pluginSources.loaders)) {
      if (changed(id)) continue
      const view = views.get(id)
      const shouldLoad = legacyIds.has(id)
        ? false
        : view
          ? view.enabled && view.status !== 'failed'
          : (pluginSources.defaultEnabled[id] ?? true)
      cache[id] = shouldLoad
      syncs.push(scheduleSync(id, shouldLoad, versionsAtStart.get(id) ?? 0))
    }
    writeEnabledCache(cache)
    await Promise.all(syncs)
  } catch (error) {
    if (token !== listToken) return
    updateSnapshot({ status: 'error', error })
  }
}

async function migrateLegacy(
  ids: ReadonlySet<string>,
  views: Map<string, PluginView>,
  isCurrent: () => boolean,
): Promise<boolean> {
  let migrated = true
  for (const id of ids) {
    if (!isCurrent()) return false
    const view = views.get(id)
    if (!view || view.status === 'failed' || !view.enabled) continue
    try {
      views.set(id, await apiService.setPluginEnabled(id, false))
    } catch {
      migrated = false
    }
  }
  return migrated
}

export async function setPluginEnabled(id: string, enabled: boolean): Promise<void> {
  const account = accountSession.getSnapshot()
  const version = nextVersion(id)
  await enqueue(id, async () => {
    const view = await apiService.setPluginEnabled(id, enabled)
    if (versions.get(id) !== version || accountSession.getSnapshot() !== account) return
    const plugins = snapshot.plugins.some((plugin) => plugin.id === id)
      ? snapshot.plugins.map((plugin) => (plugin.id === id ? view : plugin))
      : [...snapshot.plugins, view]
    updateSnapshot({ plugins })
    if (!(id in pluginSource().loaders)) return
    const shouldLoad = view.enabled && view.status !== 'failed'
    const cache = readEnabledCache()
    cache[id] = shouldLoad
    writeEnabledCache(cache)
    await applyState(id, shouldLoad)
  })
}

export async function startOptionalPlugins(ctx: Context, pluginSource?: OptionalPluginSource): Promise<void> {
  context = ctx
  source = pluginSource ?? bundledSource()
  const cache = readEnabledCache()
  const legacyIds = new Set(readLegacyDisabled().ids)
  const initial: Promise<void>[] = []
  for (const id of Object.keys(source.loaders)) {
    const shouldLoad = id in cache ? cache[id] : legacyIds.has(id) ? false : (source.defaultEnabled[id] ?? true)
    initial.push(scheduleSync(id, shouldLoad))
  }
  accountUnsubscribe?.()
  accountUnsubscribe = accountSession.subscribe(() => {
    // A late response for the previous account must not touch the new account's state.
    listToken += 1
    updateSnapshot({ status: 'loading', plugins: [], uninstalled: [], error: null })
    if (accountSession.getSnapshot() !== null) void refreshPlugins()
  })
  await Promise.all(initial)
  if (accountSession.getSnapshot() !== null) void refreshPlugins()
}
