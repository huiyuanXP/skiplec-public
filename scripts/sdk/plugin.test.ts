// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createPluginClient } from '@skiplec/plugin'

function agentResult(overrides: Record<string, unknown>) {
  return {
    status: 'running',
    content: '',
    output_truncated: false,
    error: null,
    error_kind: null,
    events: [],
    next: 0,
    ...overrides,
  }
}

describe('Plugin client', () => {
  it('posts a tool call to the plugin operation path with its input', async () => {
    const output = { documents: [], total: 0 }
    const client = createPluginClient('study-cards', async (path, init) => {
      expect(path).toBe('/operations/study-cards.list_cards')
      expect(init.method).toBe('POST')
      expect(new Headers(init.headers).get('content-type')).toBe('application/json')
      expect(JSON.parse(String(init.body))).toEqual({ collection: 'cards' })
      return Response.json(output)
    })
    await expect(client.call('list_cards', { collection: 'cards' })).resolves.toEqual(output)
  })

  it('starts a background task with the plugin-prefixed operation and its input', async () => {
    const handle = { job_id: 'job-1', status: 'pending' }
    const client = createPluginClient('study-cards', async (path, init) => {
      expect(path).toBe('/operations/job.start')
      expect(JSON.parse(String(init.body))).toEqual({
        operation: 'study-cards.digest',
        input: { words: ['recall'] },
      })
      return Response.json(handle)
    })
    await expect(client.startJob('digest', { words: ['recall'] })).resolves.toEqual(handle)
  })

  it('scopes document lists to the plugin', async () => {
    const output = { documents: [], total: 0 }
    const client = createPluginClient('study-cards', async (path, init) => {
      expect(path).toBe('/operations/plugin_document.list')
      expect(JSON.parse(String(init.body))).toEqual({
        collection: 'cards',
        limit: 10,
        plugin_id: 'study-cards',
      })
      return Response.json(output)
    })
    await expect(client.documents.list({ collection: 'cards', limit: 10 })).resolves.toEqual(output)
  })

  it('follows a turn from after=0 and continues with the previous next until it completes', async () => {
    const batches: unknown[][] = []
    const calls: unknown[] = []
    const client = createPluginClient('study-cards', async (path, init) => {
      expect(path).toBe('/operations/agent.get')
      const body = JSON.parse(String(init.body))
      calls.push(body)
      if (calls.length === 1) {
        return Response.json(
          agentResult({ events: [{ seq: 1, event: { type: 'delta' } }], next: 2 }),
        )
      }
      return Response.json(
        agentResult({
          status: 'completed',
          content: 'done',
          events: [{ seq: 2, event: { type: 'done' } }],
          next: 3,
        }),
      )
    })
    const result = await client.agent.follow('turn-1', {
      onEvents: (events) => batches.push(events),
      intervalMs: 1,
    })
    expect(calls).toEqual([
      { turn_id: 'turn-1', after: 0 },
      { turn_id: 'turn-1', after: 2 },
    ])
    expect(batches).toEqual([
      [{ seq: 1, event: { type: 'delta' } }],
      [{ seq: 2, event: { type: 'done' } }],
    ])
    expect(result).toMatchObject({ status: 'completed', content: 'done', next: 3 })
  })

  it('stops polling and rejects with AbortError when the signal aborts', async () => {
    const controller = new AbortController()
    let requests = 0
    let firstRequest!: () => void
    const firstSeen = new Promise<void>((resolve) => {
      firstRequest = resolve
    })
    const client = createPluginClient('study-cards', async () => {
      requests += 1
      firstRequest()
      return Response.json(agentResult({ next: 1 }))
    })
    const follow = client.agent.follow('turn-1', {
      onEvents: () => undefined,
      signal: controller.signal,
      intervalMs: 10_000,
    })
    await firstSeen
    controller.abort()
    await expect(follow).rejects.toMatchObject({ name: 'AbortError' })
    expect(requests).toBe(1)
  })
})
