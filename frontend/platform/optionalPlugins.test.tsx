import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginView } from '../services/api/pluginsApi'
import type { OptionalPluginSource } from './optionalPlugins'

const mocks = vi.hoisted(() => ({
  api: {
    listPlugins: vi.fn(),
    setPluginEnabled: vi.fn(),
  },
}))
vi.mock('../services/api', () => ({ apiService: mocks.api }))

interface World {
  active: Set<string>
  applyCalls: Record<string, number>
  disabledCalls: Record<string, number>
  failing: Set<string>
}

function createWorld(): World {
  return { active: new Set(), applyCalls: {}, disabledCalls: {}, failing: new Set() }
}

function view(id: string, enabled: boolean, status: PluginView['status'] = 'ready'): PluginView {
  return {
    id,
    version: '1.0.0',
    text: {},
    status,
    error: null,
    enabled,
    default_enabled: true,
    permissions: [],
    operations: [],
    purposes: [],
    document_count: 0,
    failed_events: 0,
    last_event_error: null,
  }
}

function listOf(...plugins: PluginView[]) {
  return { plugins, uninstalled: [] }
}

function sourceFor(
  world: World,
  ids: readonly string[],
  defaults: Readonly<Record<string, boolean>> = {},
): OptionalPluginSource {
  const loaders = Object.fromEntries(
    ids.map((id) => [
      id,
      async () => {
        if (world.failing.has(id)) throw new Error(`${id} failed to load`)
        return {
          name: `test-${id}`,
          apply(ctx: Context) {
            world.applyCalls[id] = (world.applyCalls[id] ?? 0) + 1
            ctx.effect(() => {
              world.active.add(id)
              return () => {
                world.active.delete(id)
              }
            })
          },
          disabled() {
            world.disabledCalls[id] = (world.disabledCalls[id] ?? 0) + 1
          },
        }
      },
    ]),
  )
  return {
    loaders,
    defaultEnabled: Object.fromEntries(ids.map((id) => [id, defaults[id] ?? true])),
  }
}

async function loadModules() {
  vi.resetModules()
  const account = await import('../lib/accountSession')
  const plugins = await import('./optionalPlugins')
  return { ...account, ...plugins }
}

beforeEach(() => {
  window.localStorage.clear()
  mocks.api.listPlugins.mockReset()
  mocks.api.setPluginEnabled.mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('optional client plugins', () => {
  it('unloads a plugin the server disabled and loads one it enabled', async () => {
    const { setAccountSession, startOptionalPlugins, refreshPlugins, pluginStore } = await loadModules()
    const world = createWorld()
    await startOptionalPlugins(new Context(), sourceFor(world, ['alpha']))
    expect(world.active.has('alpha')).toBe(true)

    mocks.api.listPlugins.mockResolvedValue(listOf(view('alpha', false)))
    setAccountSession('alice')
    await vi.waitFor(() => expect(world.active.has('alpha')).toBe(false))
    expect(world.disabledCalls.alpha).toBe(1)
    expect(pluginStore.getSnapshot()).toMatchObject({ status: 'ready', error: null })
    expect(pluginStore.getSnapshot().plugins[0].enabled).toBe(false)

    mocks.api.listPlugins.mockResolvedValue(listOf(view('alpha', true)))
    await refreshPlugins()
    expect(world.active.has('alpha')).toBe(true)
    expect(world.applyCalls.alpha).toBe(2)
  })

  it('migrates the old disabled list to the server and deletes it after all succeed', async () => {
    const { setAccountSession, startOptionalPlugins } = await loadModules()
    window.localStorage.setItem('skiplec.plugins.disabled', JSON.stringify(['alpha']))
    const world = createWorld()
    await startOptionalPlugins(new Context(), sourceFor(world, ['alpha']))
    expect(world.active.has('alpha')).toBe(false)
    expect(world.disabledCalls.alpha).toBe(1)

    mocks.api.listPlugins.mockResolvedValue(listOf(view('alpha', true)))
    mocks.api.setPluginEnabled.mockResolvedValue(view('alpha', false))
    setAccountSession('alice')
    await vi.waitFor(() => expect(window.localStorage.getItem('skiplec.plugins.disabled')).toBeNull())
    expect(mocks.api.setPluginEnabled).toHaveBeenCalledWith('alpha', false)
    expect(world.active.has('alpha')).toBe(false)
    expect(JSON.parse(window.localStorage.getItem('skiplec.plugins.enabled') ?? '{}')).toMatchObject({ alpha: false })
  })

  it('keeps the old disabled list when migration fails and retries on the next refresh', async () => {
    const { setAccountSession, startOptionalPlugins, refreshPlugins, pluginStore } = await loadModules()
    window.localStorage.setItem('skiplec.plugins.disabled', JSON.stringify(['alpha']))
    const world = createWorld()
    await startOptionalPlugins(new Context(), sourceFor(world, ['alpha']))

    mocks.api.listPlugins.mockResolvedValue(listOf(view('alpha', true)))
    mocks.api.setPluginEnabled.mockRejectedValueOnce(new Error('nope'))
    setAccountSession('alice')
    await vi.waitFor(() => expect(pluginStore.getSnapshot().status).toBe('ready'))
    expect(mocks.api.setPluginEnabled).toHaveBeenCalledTimes(1)
    expect(window.localStorage.getItem('skiplec.plugins.disabled')).not.toBeNull()
    expect(world.active.has('alpha')).toBe(false)

    mocks.api.setPluginEnabled.mockResolvedValue(view('alpha', false))
    await refreshPlugins()
    expect(mocks.api.setPluginEnabled).toHaveBeenCalledTimes(2)
    expect(window.localStorage.getItem('skiplec.plugins.disabled')).toBeNull()
    expect(world.active.has('alpha')).toBe(false)
  })

  it('rejects when the server refuses a toggle and leaves the plugin as it was', async () => {
    const { setAccountSession, startOptionalPlugins, setPluginEnabled, pluginStore } = await loadModules()
    const world = createWorld()
    mocks.api.listPlugins.mockResolvedValue(listOf(view('alpha', true)))
    setAccountSession('alice')
    await startOptionalPlugins(new Context(), sourceFor(world, ['alpha']))
    await vi.waitFor(() => expect(pluginStore.getSnapshot().status).toBe('ready'))
    expect(world.active.has('alpha')).toBe(true)

    mocks.api.setPluginEnabled.mockRejectedValue(new Error('denied'))
    await expect(setPluginEnabled('alpha', false)).rejects.toThrow('denied')
    expect(world.active.has('alpha')).toBe(true)
    expect(pluginStore.getSnapshot().plugins.find((plugin) => plugin.id === 'alpha')?.enabled).toBe(true)
  })

  it('ends a rapid on-off-on toggle with one registration', async () => {
    const { setAccountSession, startOptionalPlugins, setPluginEnabled, pluginStore } = await loadModules()
    window.localStorage.setItem('skiplec.plugins.enabled', JSON.stringify({ alpha: false }))
    const world = createWorld()
    mocks.api.listPlugins.mockResolvedValue(listOf(view('alpha', false)))
    setAccountSession('alice')
    await startOptionalPlugins(new Context(), sourceFor(world, ['alpha']))
    await vi.waitFor(() => expect(pluginStore.getSnapshot().status).toBe('ready'))
    expect(world.active.has('alpha')).toBe(false)

    mocks.api.setPluginEnabled.mockImplementation(async (id: string, enabled: boolean) => view(id, enabled))
    await Promise.all([
      setPluginEnabled('alpha', true),
      setPluginEnabled('alpha', false),
      setPluginEnabled('alpha', true),
    ])
    expect(world.active.has('alpha')).toBe(true)
    expect(world.applyCalls.alpha).toBe(1)
    expect(pluginStore.getSnapshot().plugins.find((plugin) => plugin.id === 'alpha')?.enabled).toBe(true)
    expect(mocks.api.setPluginEnabled.mock.calls).toEqual([
      ['alpha', true],
      ['alpha', false],
      ['alpha', true],
    ])
  })

  it('drops a late list response from the previous account', async () => {
    const { setAccountSession, startOptionalPlugins, pluginStore } = await loadModules()
    const world = createWorld()
    await startOptionalPlugins(new Context(), sourceFor(world, ['alpha']))
    expect(world.active.has('alpha')).toBe(true)

    let resolveFirst!: (value: unknown) => void
    let resolveSecond!: (value: unknown) => void
    mocks.api.listPlugins
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
      .mockImplementationOnce(() => new Promise((resolve) => (resolveSecond = resolve)))
    setAccountSession('first')
    await vi.waitFor(() => expect(mocks.api.listPlugins).toHaveBeenCalledTimes(1))
    setAccountSession('second')
    await vi.waitFor(() => expect(mocks.api.listPlugins).toHaveBeenCalledTimes(2))

    resolveSecond(listOf(view('alpha', false)))
    await vi.waitFor(() => expect(world.active.has('alpha')).toBe(false))
    expect(pluginStore.getSnapshot().plugins[0].enabled).toBe(false)

    resolveFirst(listOf(view('alpha', true)))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(world.active.has('alpha')).toBe(false)
    expect(pluginStore.getSnapshot().plugins[0].enabled).toBe(false)
  })

  it('clears the previous account list while the new account list loads', async () => {
    const { setAccountSession, startOptionalPlugins, pluginStore } = await loadModules()
    const world = createWorld()
    await startOptionalPlugins(new Context(), sourceFor(world, ['alpha']))
    mocks.api.listPlugins.mockResolvedValue({
      plugins: [view('alpha', true)],
      uninstalled: [{ id: 'beta', titles: { en: 'Beta' }, document_count: 2, updated_at: '2026-12-20T10:00:00Z' }],
    })
    setAccountSession('alice')
    await vi.waitFor(() => expect(pluginStore.getSnapshot().status).toBe('ready'))
    expect(pluginStore.getSnapshot().plugins).toHaveLength(1)
    expect(pluginStore.getSnapshot().uninstalled).toHaveLength(1)

    let resolveList!: (value: unknown) => void
    mocks.api.listPlugins.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve
        }),
    )
    setAccountSession('bob')
    expect(pluginStore.getSnapshot()).toMatchObject({
      status: 'loading',
      plugins: [],
      uninstalled: [],
      error: null,
    })
    await vi.waitFor(() => expect(mocks.api.listPlugins).toHaveBeenCalledTimes(2))

    resolveList(listOf(view('alpha', true)))
    await vi.waitFor(() => expect(pluginStore.getSnapshot().status).toBe('ready'))
    expect(pluginStore.getSnapshot().plugins).toHaveLength(1)
    expect(pluginStore.getSnapshot().uninstalled).toEqual([])
  })

  it('records a client load failure and clears it after a later successful load', async () => {
    const { startOptionalPlugins, refreshPlugins, pluginStore } = await loadModules()
    const world = createWorld()
    world.failing.add('alpha')
    await startOptionalPlugins(new Context(), sourceFor(world, ['alpha', 'beta']))
    expect(world.active.has('beta')).toBe(true)
    expect(world.active.has('alpha')).toBe(false)
    expect(pluginStore.getSnapshot().clientErrors).toEqual({
      alpha: expect.stringContaining('failed to load'),
    })

    world.failing.delete('alpha')
    mocks.api.listPlugins.mockResolvedValue(listOf(view('alpha', true), view('beta', true)))
    await refreshPlugins()
    expect(pluginStore.getSnapshot().clientErrors).toEqual({})
    expect(world.active.has('alpha')).toBe(true)
  })

  it('uses manifest defaultEnabled before the server list is known', async () => {
    const { startOptionalPlugins } = await loadModules()
    const world = createWorld()
    await startOptionalPlugins(new Context(), sourceFor(world, ['alpha', 'beta'], { alpha: false }))
    expect(world.active.has('alpha')).toBe(false)
    expect(world.active.has('beta')).toBe(true)
  })
})
