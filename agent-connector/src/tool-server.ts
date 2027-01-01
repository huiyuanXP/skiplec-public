import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

import { redactText, type Logger } from './log.js'
import { credentialsMatch, DAEMON_VERSION, type RunTool, type ToolResult } from './protocol.js'

const MAX_LINE_BYTES = 1024 * 1024
const AUTH_TIMEOUT_MS = 10_000
const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'])

export interface ToolServerOptions {
  tools: readonly RunTool[]
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>
  /** Unix socket exposed into a Linux sandbox. Omit to listen on loopback TCP for macOS. */
  unixSocketPath?: string
  log?: Logger
}

export interface ToolServer {
  token: string
  port?: number
  close(): Promise<void>
}

type JsonRpcId = string | number | null

interface JsonRpcRequest {
  jsonrpc?: unknown
  id?: unknown
  method?: unknown
  params?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || typeof value === 'number' || value === null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function startToolServer(options: ToolServerOptions): Promise<ToolServer> {
  const token = crypto.randomBytes(32).toString('hex')
  const clients = new Set<net.Socket>()
  const mcpTools = options.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.input_schema,
  }))

  const send = (client: net.Socket, message: Record<string, unknown>): void => {
    if (client.destroyed || !client.writable) return
    client.write(`${JSON.stringify(message)}\n`)
  }

  const server = net.createServer((client) => {
    clients.add(client)
    let authenticated = false
    let buffer = Buffer.alloc(0)
    let inputEnded = false
    let pending = 0
    let authTimer: NodeJS.Timeout | undefined

    const drop = (): void => {
      if (authTimer) {
        clearTimeout(authTimer)
        authTimer = undefined
      }
      buffer = Buffer.alloc(0)
      client.destroy()
    }

    client.on('error', () => {
      client.destroy()
    })
    client.on('close', () => {
      if (authTimer) {
        clearTimeout(authTimer)
        authTimer = undefined
      }
      clients.delete(client)
    })

    authTimer = setTimeout(() => {
      if (!authenticated) drop()
    }, AUTH_TIMEOUT_MS)
    authTimer.unref?.()

    const handleRequest = async (line: string): Promise<void> => {
      pending += 1
      try {
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          send(client, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
          return
        }
        if (!isRecord(parsed)) {
          send(client, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } })
          return
        }
        const request = parsed as JsonRpcRequest
        const hasId = Object.prototype.hasOwnProperty.call(request, 'id')
        const rawId = request.id
        if (hasId && !isJsonRpcId(rawId)) {
          send(client, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } })
          return
        }
        const id = hasId ? (rawId as JsonRpcId) : undefined
        if (typeof request.method !== 'string') {
          if (hasId) send(client, { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } })
          return
        }
        const method = request.method
        const params = isRecord(request.params) ? request.params : {}

        if (method === 'initialize') {
          const requested = params.protocolVersion
          const protocolVersion =
            typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
              ? requested
              : DEFAULT_PROTOCOL_VERSION
          if (hasId) {
            send(client, {
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: 'skiplec', version: DAEMON_VERSION },
              },
            })
          }
          return
        }

        if (method === 'ping') {
          if (hasId) send(client, { jsonrpc: '2.0', id, result: {} })
          return
        }

        if (method === 'tools/list') {
          if (hasId) send(client, { jsonrpc: '2.0', id, result: { tools: mcpTools } })
          return
        }

        if (method === 'tools/call') {
          const name = params.name
          if (typeof name !== 'string') {
            if (hasId) send(client, { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params' } })
            return
          }
          const args = isRecord(params.arguments) ? params.arguments : {}
          let result: ToolResult
          try {
            result = await options.call(name, args)
          } catch (error) {
            options.log?.('tool_server_call_failed', { tool: name, message: redactText(errorMessage(error)) })
            if (hasId) {
              send(client, {
                jsonrpc: '2.0',
                id,
                result: {
                  content: [{ type: 'text', text: errorMessage(error) }],
                  isError: true,
                },
              })
            }
            return
          }
          if (hasId) {
            send(client, {
              jsonrpc: '2.0',
              id,
              result: {
                content: result.content,
                isError: result.is_error ?? false,
              },
            })
          }
          return
        }

        if (hasId) {
          send(client, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
        }
      } finally {
        pending -= 1
        if (inputEnded && pending === 0 && !client.destroyed) client.end()
      }
    }

    const processBuffer = (): void => {
      while (!client.destroyed) {
        const newline = buffer.indexOf(0x0a)
        if (newline < 0) {
          if (buffer.length > MAX_LINE_BYTES) drop()
          return
        }
        if (newline > MAX_LINE_BYTES) {
          drop()
          return
        }
        let lineBuffer = buffer.subarray(0, newline)
        buffer = buffer.subarray(newline + 1)
        if (lineBuffer.length > 0 && lineBuffer[lineBuffer.length - 1] === 0x0d) {
          lineBuffer = lineBuffer.subarray(0, lineBuffer.length - 1)
        }
        const line = lineBuffer.toString('utf8')
        if (!authenticated) {
          if (authTimer) {
            clearTimeout(authTimer)
            authTimer = undefined
          }
          if (!credentialsMatch(token, line)) {
            options.log?.('tool_server_auth_failed', {})
            drop()
            return
          }
          authenticated = true
          continue
        }
        void handleRequest(line)
      }
    }

    client.on('data', (chunk: Buffer) => {
      buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk
      processBuffer()
    })
    client.on('end', () => {
      inputEnded = true
      if (!authenticated) {
        drop()
        return
      }
      if (pending === 0 && !client.destroyed) client.end()
    })
  })

  server.on('error', (error) => {
    options.log?.('tool_server_error', { message: error.message })
  })

  const listen = async (): Promise<void> => {
    if (options.unixSocketPath) {
      const socketPath = options.unixSocketPath
      fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 })
      try {
        fs.unlinkSync(socketPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening)
          reject(error)
        }
        const onListening = (): void => {
          server.off('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(socketPath)
      })
      try {
        fs.chmodSync(socketPath, 0o600)
      } catch {
        // The socket stays inside the 0700 run directory when chmod is unavailable.
      }
      return
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(0, '127.0.0.1')
    })
  }

  await listen()

  const address = server.address()
  const port = !options.unixSocketPath && typeof address === 'object' && address ? address.port : undefined

  let closing: Promise<void> | undefined
  return {
    token,
    ...(port !== undefined ? { port } : {}),
    close: () => {
      if (!closing) {
        closing = (async () => {
          for (const client of clients) client.destroy()
          clients.clear()
          await new Promise<void>((resolve) => {
            server.close(() => resolve())
          })
          if (options.unixSocketPath) {
            try {
              fs.unlinkSync(options.unixSocketPath)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            }
          }
        })()
      }
      return closing
    },
  }
}
