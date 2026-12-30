import { randomUUID } from 'node:crypto'
import type { ImageContent, TextContent } from '@mariozechner/pi-ai'

export interface Endpoint {
  url: string
  token: string
}

export interface McpResult {
  content: (TextContent | ImageContent | { type: 'resource' | 'resource_link' | 'audio' })[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

function errorDescription(text: string): string {
  try {
    const body = JSON.parse(text)
    const message = body?.detail ?? body?.error_description ?? body?.error?.message ?? body?.message
    return typeof message === 'string' ? message : text
  } catch {
    return text
  }
}

export function createMcpClient({ url, token }: Endpoint, request = globalThis.fetch) {
  async function callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpResult> {
    const params = { name, arguments: args }
    const response = await request(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-06-18',
      },
      // Skiplec includes the request id in its write replay key across sessions.
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params }),
      signal,
    })
    if (!response.ok) throw new Error(errorDescription(await response.text()) || `MCP HTTP ${response.status}`)
    const body = await response.json()
    if (body.error) throw new Error(body.error.message)
    const result: McpResult = body.result
    if (result.isError) {
      const text = result.content.find((block) => block.type === 'text')?.text
      throw new Error(text ? errorDescription(text) : `MCP tool ${name} failed`)
    }
    return result
  }

  return { callTool }
}
