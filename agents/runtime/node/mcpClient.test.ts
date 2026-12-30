// @vitest-environment node
import { once } from 'node:events'
import { createServer } from 'node:http'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createMcpClient } from './mcpClient.ts'

describe('MCP transport', () => {
  it('sends distinct request IDs for repeated calls to the stateless endpoint', async () => {
    const requests: unknown[] = []
    const ids = new Set<string>()
    const server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const { id, ...body } = JSON.parse(raw)
      ids.add(id)
      requests.push({ method: req.method, headers: req.headers, body })
      const result = { content: [{ type: 'text', text: 'ok' }] }
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    onTestFinished(() => {
      server.close()
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP address')
    const client = createMcpClient({ url: `http://127.0.0.1:${address.port}`, token: 'mcp' })
    for (let i = 0; i < 2; i++) {
      expect(await client.callTool('source.list', {})).toEqual({ content: [{ type: 'text', text: 'ok' }] })
    }
    expect(ids.size).toBe(2)
    const headers = expect.objectContaining({
      authorization: 'Bearer mcp',
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': '2025-06-18',
    })
    const call = {
      method: 'POST',
      headers,
      body: { jsonrpc: '2.0', method: 'tools/call', params: { name: 'source.list', arguments: {} } },
    }
    expect(requests).toEqual([call, call])
  })

  it.each([
    [401, { error: 'invalid_token', error_description: 'Token expired' }, 'Token expired'],
    [503, { detail: 'Store unavailable' }, 'Store unavailable'],
    [200, { error: { code: -32602, message: 'Invalid request' } }, 'Invalid request'],
    [200, { result: { isError: true, content: [{ type: 'text', text: 'Tool unavailable' }] } }, 'Tool unavailable'],
  ] as const)('passes through the server explanation for %s %j', async (status, body, explanation) => {
    const request = vi.fn(async () => Response.json(body, { status }))
    const client = createMcpClient({ url: 'http://mcp', token: 'token' }, request)
    const controller = new AbortController()
    await expect(client.callTool('source.list', {}, controller.signal)).rejects.toThrow(explanation)
    expect(request).toHaveBeenCalledWith('http://mcp', expect.objectContaining({ signal: controller.signal }))
  })
})
