import { describe, expect, it } from 'vitest'
import { SkiplecClient, withCliEndpoint } from './client'

const endpoint = { id: 'cli-test', baseUrl: 'https://llm.example/v1', apiKey: 'fake-key', models: ['test'] }
const remove = '/config/endpoints/cli-test'
const purge = '/html_notes/trash/endpoint/cli-test'

function setup(status: Record<string, number> = {}) {
  const abort = new AbortController()
  const calls: string[] = []
  const logs: string[] = []
  const client = new SkiplecClient('', {
    log: (line) => logs.push(line),
    signal: abort.signal,
    sleep: async () => {},
    fetch: async (url, init) => {
      init?.signal?.throwIfAborted()
      calls.push(`${init?.method} ${url}`)
      return new Response('{}', { status: status[url] ?? 200 })
    },
  })
  return { abort, calls, logs, client }
}

describe('temporary CLI endpoint', () => {
  it('purges the stored key even after Ctrl-C', async () => {
    const { abort, calls, client } = setup()
    await expect(
      withCliEndpoint(client, endpoint, async () => {
        abort.abort()
        client.throwIfInterrupted()
      }),
    ).rejects.toThrow('Interrupted')
    expect(calls).toEqual(['POST /config/endpoints', `DELETE ${remove}`, `DELETE ${purge}`])
  })

  it('leaves a conflicting Trash entry untouched', async () => {
    const { calls, client } = setup({ '/config/endpoints': 409 })
    await expect(withCliEndpoint(client, endpoint, async () => {})).rejects.toThrow('HTTP 409')
    expect(calls).toEqual(['POST /config/endpoints'])
  })

  it('accepts an already purged key', async () => {
    const { calls, client, logs } = setup({ [purge]: 404 })
    await withCliEndpoint(client, endpoint, async () => {})
    expect(calls.at(-1)).toBe(`DELETE ${purge}`)
    expect(logs.join('\n')).not.toContain('warning:')
  })

  it('reports the purge route after retries without masking the original error', async () => {
    const { calls, client, logs } = setup({ [purge]: 503 })
    await expect(
      withCliEndpoint(client, endpoint, async () => {
        throw new Error('translation failed')
      }),
    ).rejects.toThrow('translation failed')
    expect(calls.filter((call) => call === `DELETE ${purge}`)).toHaveLength(3)
    expect(logs.at(-1)).toContain(`remove it with DELETE /api${purge}`)
  })
})
