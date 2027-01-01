import { Context } from '@deepseek-ai/cordis'
import * as Renderer from '@deepseek-ai/dsh-client-ui-renderer'
import { OperationError, registerSlotContribution } from '@skiplec/plugin'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setAccountSession } from '../lib/accountSession'
import { setAuthToken } from '../services/api/client'
import { installAbsentSessionScope, provideModuleService } from './modules'
import { loadPlugin } from './pluginHost'
import { SLOT_DECLARATIONS } from './slots'

async function createPluginContext() {
  const ctx = new Context()
  provideModuleService(ctx)
  const renderer = ctx.plugin({ name: 'ui-renderer', inject: [...Renderer.inject], apply: Renderer.apply })
  await renderer.await()
  installAbsentSessionScope(ctx)
  ctx.slots.register({ name: 'root', children: SLOT_DECLARATIONS } as never, (() => null) as never)
  return ctx
}

afterEach(() => {
  vi.unstubAllGlobals()
  setAccountSession(null)
  setAuthToken(null)
})

describe('Optional client plugin host', () => {
  it('gives each plugin its own skiplec client and disposes only its own contributions', async () => {
    const ctx = await createPluginContext()
    const seen = new Map<string, string>()
    const plugin = (id: string) => ({
      name: `test-${id}`,
      inject: ['slots'],
      apply(pluginCtx: Context) {
        seen.set(id, pluginCtx.skiplec.id)
        registerSlotContribution(
          pluginCtx,
          'note.toolbarAction',
          { id: `toolbar-${id}`, order: 0 },
          () => null,
        )
      },
    })
    const first = await loadPlugin(ctx, 'first', plugin('first'))
    const second = await loadPlugin(ctx, 'second', plugin('second'))

    expect(seen.get('first')).toBe('first')
    expect(seen.get('second')).toBe('second')
    const entryIds = () => ctx.slots.entriesOfSlot('note.toolbarAction').map((entry) => entry.options.id)
    expect(entryIds()).toEqual(expect.arrayContaining(['toolbar-first', 'toolbar-second']))

    await first.dispose()
    expect(entryIds()).toEqual(['toolbar-second'])
    await second.dispose()
    expect(entryIds()).toEqual([])
  })

  it('hands a 409 server failure to the plugin as an OperationError', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('/api/operations/conflict.run')
      expect(JSON.parse(String(init?.body))).toEqual({})
      return Response.json(
        { code: 'conflict', status: 409, detail: 'Turn already running' },
        { status: 409, headers: { 'Retry-After': '5' } },
      )
    })
    vi.stubGlobal('fetch', fetchMock)
    const ctx = await createPluginContext()
    let caught: unknown
    await loadPlugin(ctx, 'conflict', {
      name: 'conflict',
      apply: async (pluginCtx) => {
        try {
          await pluginCtx.skiplec.call('run')
        } catch (error) {
          caught = error
        }
      },
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(caught).toBeInstanceOf(OperationError)
    expect(caught).toMatchObject({
      operation: 'conflict.run',
      code: 'conflict',
      status: 409,
      detail: 'Turn already running',
      retryAfter: '5',
    })
  })
})
