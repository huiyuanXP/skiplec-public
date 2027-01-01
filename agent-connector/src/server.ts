import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { DaemonConfig } from './config.js'
import type { Logger } from './log.js'
import {
  checkProtocolVersion,
  credentialsMatch,
  DAEMON_NAME,
  DAEMON_TITLE,
  DAEMON_VERSION,
  DaemonError,
  errorPayload,
  PROTOCOL_VERSION,
  type ClientIdentity,
  type HandshakeRequest,
  type HandshakeResponse,
  type RunImage,
  type RunRequest,
  type RunSession,
  type RunTool,
  type ToolContent,
  type ToolResult,
} from './protocol.js'
import type { ProviderDescriptor } from './providers/catalog.js'
import type { AgentProvider } from './providers/types.js'
import type { RunManager } from './run-manager.js'

export const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', 'host.docker.internal'])
export const AUTH_FAILURE_LIMIT = 10
export const AUTH_FAILURE_WINDOW_MS = 60_000
export const STREAM_PING_INTERVAL_MS = 10_000
const PROVIDER_ID_RE = /^[a-z][a-z0-9-]*$/
const IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const MAX_IMAGES = 20
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export function isAllowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false
  let host = hostHeader.trim().toLowerCase()
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    host = end >= 0 ? host.slice(0, end + 1) : host
  } else {
    host = host.split(':')[0]
  }
  return ALLOWED_HOSTS.has(host)
}

function presentedCredential(req: IncomingMessage): string | undefined {
  const authorization = req.headers.authorization
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
    if (match) return match[1].trim()
  }
  const header = req.headers['x-skiplec-daemon-credential']
  if (typeof header === 'string' && header.trim()) return header.trim()
  return undefined
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const fail = (error: DaemonError) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        fail(new DaemonError('payload_too_large', `Request body exceeds ${maxBytes} bytes`))
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('aborted', () => fail(new DaemonError('invalid_request', 'Client aborted the request')))
    req.on('error', (error) => fail(new DaemonError('invalid_request', `Request error: ${error.message}`)))
  })
}

async function readJsonObject(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const raw = await readBody(req, maxBytes)
  if (!raw.trim()) throw new DaemonError('invalid_request', 'Request body must be a JSON object')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new DaemonError('invalid_request', 'Request body is not valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new DaemonError('invalid_request', 'Request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

function parseClientIdentity(value: unknown, field: string): ClientIdentity | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DaemonError('invalid_request', `${field} must be an object`)
  }
  const record = value as Record<string, unknown>
  if (typeof record.name !== 'string' || !record.name.trim()) {
    throw new DaemonError('invalid_request', `${field}.name must be a non-empty string`)
  }
  if (typeof record.version !== 'string' || !record.version.trim()) {
    throw new DaemonError('invalid_request', `${field}.version must be a non-empty string`)
  }
  if (record.title !== undefined && typeof record.title !== 'string') {
    throw new DaemonError('invalid_request', `${field}.title must be a string`)
  }
  return {
    name: record.name.trim(),
    version: record.version.trim(),
    ...(typeof record.title === 'string' && record.title.trim() ? { title: record.title.trim() } : {}),
  }
}

const RUN_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const MAX_TOOLS = 64

function validateTools(value: unknown): RunTool[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new DaemonError('invalid_request', 'tools must be an array')
  if (value.length > MAX_TOOLS) {
    throw new DaemonError('invalid_request', `tools must contain at most ${MAX_TOOLS} entries`)
  }
  const seen = new Set<string>()
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new DaemonError('invalid_request', `tools[${index}] must be an object`)
    }
    const record = entry as Record<string, unknown>
    if (typeof record.name !== 'string' || !TOOL_NAME_RE.test(record.name)) {
      throw new DaemonError(
        'invalid_request',
        `tools[${index}].name must match ^[A-Za-z0-9_-]{1,64}$`,
      )
    }
    if (seen.has(record.name)) {
      throw new DaemonError('invalid_request', `tools[${index}].name "${record.name}" is duplicated`)
    }
    seen.add(record.name)
    if (typeof record.description !== 'string') {
      throw new DaemonError('invalid_request', `tools[${index}].description must be a string`)
    }
    if (
      typeof record.input_schema !== 'object' ||
      record.input_schema === null ||
      Array.isArray(record.input_schema)
    ) {
      throw new DaemonError('invalid_request', `tools[${index}].input_schema must be a JSON object`)
    }
    return {
      name: record.name,
      description: record.description,
      input_schema: record.input_schema as Record<string, unknown>,
    }
  })
}

function validateSession(value: unknown): RunSession | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DaemonError('invalid_request', 'session must be an object')
  }
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || !SESSION_ID_RE.test(record.id)) {
    throw new DaemonError('invalid_request', 'session.id must match ^[A-Za-z0-9_-]{1,64}$')
  }
  if (record.resume !== undefined && (typeof record.resume !== 'string' || !SESSION_ID_RE.test(record.resume))) {
    throw new DaemonError('invalid_request', 'session.resume must match ^[A-Za-z0-9_-]{1,64}$')
  }
  return {
    id: record.id,
    ...(typeof record.resume === 'string' ? { resume: record.resume } : {}),
  }
}

function validateToolResult(body: Record<string, unknown>): ToolResult & { call_id: string } {
  if (typeof body.call_id !== 'string' || !body.call_id.trim()) {
    throw new DaemonError('invalid_request', 'call_id must be a non-empty string')
  }
  if (!Array.isArray(body.content)) {
    throw new DaemonError('invalid_request', 'content must be an array')
  }
  const content: ToolContent[] = body.content.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new DaemonError('invalid_request', `content[${index}] must be an object`)
    }
    const record = entry as Record<string, unknown>
    if (record.type === 'text') {
      if (typeof record.text !== 'string') {
        throw new DaemonError('invalid_request', `content[${index}].text must be a string`)
      }
      return { type: 'text', text: record.text }
    }
    if (record.type === 'image') {
      if (typeof record.data !== 'string' || !record.data.length || !BASE64_RE.test(record.data)) {
        throw new DaemonError('invalid_request', `content[${index}].data must be non-empty base64`)
      }
      if (typeof record.mimeType !== 'string' || !record.mimeType.trim()) {
        throw new DaemonError('invalid_request', `content[${index}].mimeType must be a non-empty string`)
      }
      return { type: 'image', data: record.data, mimeType: record.mimeType.trim() }
    }
    throw new DaemonError(
      'invalid_request',
      `content[${index}].type must be "text" or "image"`,
    )
  })
  if (body.is_error !== undefined && typeof body.is_error !== 'boolean') {
    throw new DaemonError('invalid_request', 'is_error must be a boolean')
  }
  return {
    call_id: body.call_id.trim(),
    content,
    ...(typeof body.is_error === 'boolean' ? { is_error: body.is_error } : {}),
  }
}

function validateImages(value: unknown): RunImage[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new DaemonError('invalid_request', 'images must be an array')
  if (value.length > MAX_IMAGES) {
    throw new DaemonError('invalid_request', `images must contain at most ${MAX_IMAGES} entries`)
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new DaemonError('invalid_request', `images[${index}] must be an object`)
    }
    const record = entry as Record<string, unknown>
    if (typeof record.media_type !== 'string' || !IMAGE_MEDIA_TYPES.has(record.media_type)) {
      throw new DaemonError(
        'invalid_request',
        `images[${index}].media_type must be one of image/png, image/jpeg, image/webp, image/gif`,
      )
    }
    if (typeof record.data !== 'string' || !record.data.length || !BASE64_RE.test(record.data)) {
      throw new DaemonError('invalid_request', `images[${index}].data must be non-empty base64`)
    }
    return { media_type: record.media_type as RunImage['media_type'], data: record.data }
  })
}

export function validateRunRequest(body: Record<string, unknown>): RunRequest {
  checkProtocolVersion(body.protocol_version, 'Run request')
  const provider = body.provider
  if (typeof provider !== 'string' || !PROVIDER_ID_RE.test(provider)) {
    throw new DaemonError('invalid_request', 'provider must be a provider id matching ^[a-z][a-z0-9-]*$')
  }
  if (typeof body.model !== 'string' || !body.model.trim()) {
    throw new DaemonError('invalid_request', 'model must be a non-empty string')
  }
  if (typeof body.prompt !== 'string') {
    throw new DaemonError('invalid_request', 'prompt must be a string')
  }
  if (body.system_prompt !== undefined && typeof body.system_prompt !== 'string') {
    throw new DaemonError('invalid_request', 'system_prompt must be a string')
  }
  if (body.output_schema !== undefined) {
    if (typeof body.output_schema !== 'object' || body.output_schema === null || Array.isArray(body.output_schema)) {
      throw new DaemonError('invalid_request', 'output_schema must be a JSON object')
    }
  }
  if (body.effort !== undefined && (typeof body.effort !== 'string' || !body.effort.trim())) {
    throw new DaemonError('invalid_request', 'effort must be a non-empty string')
  }
  if (body.timeout_sec !== undefined) {
    if (typeof body.timeout_sec !== 'number' || !Number.isFinite(body.timeout_sec) || body.timeout_sec < 0.1 || body.timeout_sec > 3600) {
      throw new DaemonError('invalid_request', 'timeout_sec must be a number between 0.1 and 3600')
    }
  }
  if (body.max_turns !== undefined) {
    if (!Number.isInteger(body.max_turns) || (body.max_turns as number) < 1 || (body.max_turns as number) > 20) {
      throw new DaemonError('invalid_request', 'max_turns must be an integer between 1 and 20')
    }
  }
  let runId: string | undefined
  if (body.run_id !== undefined) {
    if (typeof body.run_id !== 'string' || !RUN_ID_RE.test(body.run_id.trim())) {
      throw new DaemonError('invalid_request', 'run_id must match [A-Za-z0-9_.:-]{1,128}')
    }
    runId = body.run_id.trim()
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    throw new DaemonError('invalid_request', 'stream must be a boolean')
  }
  if (body.mode !== undefined && (typeof body.mode !== 'string' || !body.mode.trim())) {
    throw new DaemonError('invalid_request', 'mode must be a non-empty string')
  }
  const tools = validateTools(body.tools)
  const session = validateSession(body.session)
  if (tools?.length && body.stream !== true) {
    throw new DaemonError('invalid_request', 'tools require a streaming run (stream: true)')
  }
  const images = validateImages(body.images)
  const client = parseClientIdentity(body.client, 'client')
  return {
    protocol_version: PROTOCOL_VERSION,
    provider,
    model: body.model.trim(),
    prompt: body.prompt,
    ...(runId ? { run_id: runId } : {}),
    ...(typeof body.system_prompt === 'string' ? { system_prompt: body.system_prompt } : {}),
    ...(body.output_schema !== undefined ? { output_schema: body.output_schema as Record<string, unknown> } : {}),
    ...(typeof body.effort === 'string' ? { effort: body.effort.trim() } : {}),
    ...(body.timeout_sec !== undefined ? { timeout_sec: body.timeout_sec as number } : {}),
    ...(body.max_turns !== undefined ? { max_turns: body.max_turns as number } : {}),
    ...(images ? { images } : {}),
    ...(typeof body.stream === 'boolean' ? { stream: body.stream } : {}),
    ...(typeof body.mode === 'string' ? { mode: body.mode.trim() } : {}),
    ...(tools ? { tools } : {}),
    ...(session ? { session } : {}),
    ...(client ? { client } : {}),
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.writableEnded || res.destroyed) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(payload)
}

function sendError(res: ServerResponse, error: unknown): void {
  const { status, body } = errorPayload(error)
  const details = (body.error as { details?: Record<string, unknown> }).details
  const retryAfter = typeof details?.retry_after_sec === 'number' ? String(Math.ceil(details.retry_after_sec)) : undefined
  sendJson(res, status, body, status === 429 && retryAfter ? { 'Retry-After': retryAfter } : {})
}

export interface DaemonServerOptions {
  config: DaemonConfig
  credential: string
  runManager: RunManager
  log: Logger
  startedAt: string
  workerPid: number
  providers: Map<string, AgentProvider>
  hosts?: string[]
  streamPingIntervalMs?: number
}

export class DaemonServer {
  private readonly servers: Server[] = []
  private readonly startedAt: string
  private readonly authFailures = new Map<string, number[]>()
  private listenAddresses: string[] = []

  constructor(private readonly options: DaemonServerOptions) {
    this.startedAt = options.startedAt
  }

  private providerCatalog(): ProviderDescriptor[] {
    return [...this.options.providers.values()].map((provider) => provider.describe())
  }

  private healthResponse(): Record<string, unknown> {
    return {
      ok: true,
      protocol_version: PROTOCOL_VERSION,
      daemon: {
        name: DAEMON_NAME,
        title: DAEMON_TITLE,
        version: DAEMON_VERSION,
        pid: this.options.workerPid,
        started_at: this.startedAt,
      },
      provider_catalog: this.providerCatalog(),
      active_runs: this.options.runManager.activeCount,
      max_concurrent_runs: this.options.config.maxConcurrency,
      listen_addresses: this.listenAddresses,
      port: this.options.config.port,
    }
  }

  private handshakeResponse(client?: ClientIdentity): HandshakeResponse {
    this.options.log('client_handshake', {
      client: client?.name,
      client_version: client?.version,
      client_title: client?.title,
    })
    return {
      protocol_version: PROTOCOL_VERSION,
      daemon: {
        name: DAEMON_NAME,
        title: DAEMON_TITLE,
        version: DAEMON_VERSION,
        pid: this.options.workerPid,
        started_at: this.startedAt,
      },
      provider_catalog: this.providerCatalog(),
      limits: {
        max_concurrent_runs: this.options.config.maxConcurrency,
        default_timeout_sec: this.options.config.defaultTimeoutSec,
      },
    }
  }

  private recentAuthFailures(address: string, now: number): number[] {
    const cutoff = now - AUTH_FAILURE_WINDOW_MS
    const recent = (this.authFailures.get(address) ?? []).filter((timestamp) => timestamp > cutoff)
    if (recent.length) this.authFailures.set(address, recent)
    else this.authFailures.delete(address)
    return recent
  }

  private checkAuthRateLimit(address: string, now: number): void {
    const recent = this.recentAuthFailures(address, now)
    if (recent.length < AUTH_FAILURE_LIMIT) return
    const retryAfterSec = Math.max(1, Math.ceil((recent[0] + AUTH_FAILURE_WINDOW_MS - now) / 1000))
    this.options.log('auth_rate_limited', { remote: address, retry_after_sec: retryAfterSec })
    throw new DaemonError('rate_limited', `Too many unauthenticated requests; retry after ${retryAfterSec}s`, {
      retryable: true,
      details: { retry_after_sec: retryAfterSec },
    })
  }

  private recordAuthFailure(address: string, now: number): void {
    const recent = this.recentAuthFailures(address, now)
    recent.push(now)
    this.authFailures.set(address, recent.slice(-AUTH_FAILURE_LIMIT))
    if (this.authFailures.size > 256) {
      for (const key of this.authFailures.keys()) {
        if (!this.recentAuthFailures(key, now).length) this.authFailures.delete(key)
      }
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isAllowedHost(req.headers.host)) {
      this.options.log('host_rejected', { host: req.headers.host })
      throw new DaemonError('forbidden_host', 'Host header is not in the daemon whitelist')
    }
    const now = Date.now()
    const remote = req.socket.remoteAddress ?? 'unknown'
    this.checkAuthRateLimit(remote, now)
    const credential = presentedCredential(req)
    if (!credential || !credentialsMatch(this.options.credential, credential)) {
      this.recordAuthFailure(remote, now)
      this.options.log('auth_failed', { path: req.url, remote })
      throw new DaemonError('unauthorized', 'Missing or invalid daemon credential')
    }
    this.authFailures.delete(remote)
    const url = new URL(req.url || '/', 'http://daemon.local')
    const method = req.method || 'GET'

    if (method === 'GET' && url.pathname === '/v1/health') {
      sendJson(res, 200, this.healthResponse())
      return
    }

    if (method === 'POST' && url.pathname === '/v1/handshake') {
      const body = await readJsonObject(req, this.options.config.maxBodyBytes)
      const request = body as unknown as HandshakeRequest
      checkProtocolVersion(request.protocol_version, 'Handshake')
      const client = parseClientIdentity(request.client, 'client')
      sendJson(res, 200, this.handshakeResponse(client))
      return
    }

    if (method === 'POST' && url.pathname === '/v1/runs') {
      const body = await readJsonObject(req, this.options.config.maxBodyBytes)
      const runRequest = validateRunRequest(body)
      const streaming = runRequest.stream === true
      let activeId: string | undefined
      let headersSent = false
      let pingTimer: NodeJS.Timeout | undefined
      const writeLine = (payload: Record<string, unknown>): void => {
        if (res.writableEnded || res.destroyed) return
        // Node buffers writes when the client reads slower than the Provider produces.
        res.write(`${JSON.stringify(payload)}\n`)
      }
      const stopPing = (): void => {
        if (pingTimer) {
          clearInterval(pingTimer)
          pingTimer = undefined
        }
      }
      const startStream = (runId: string): void => {
        activeId = runId
        if (!streaming) return
        headersSent = true
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson',
          'Cache-Control': 'no-store',
        })
        res.flushHeaders()
        pingTimer = setInterval(
          () => writeLine({ type: 'ping' }),
          this.options.streamPingIntervalMs ?? STREAM_PING_INTERVAL_MS,
        )
        pingTimer.unref?.()
      }
      const runPromise = this.options.runManager.start(runRequest, {
        client: runRequest.client,
        onActive: startStream,
        ...(streaming
          ? {
              onText: (delta: string) => writeLine({ type: 'text', text: delta }),
              onToolCall: (call: { call_id: string; name: string; arguments: Record<string, unknown> }) =>
                writeLine({
                  type: 'tool_call',
                  call_id: call.call_id,
                  name: call.name,
                  arguments: call.arguments,
                }),
            }
          : {}),
      })
      const onClose = () => {
        if (!res.writableEnded && activeId) void this.options.runManager.cancel(activeId, 'client_disconnected')
      }
      res.on('close', onClose)
      try {
        const result = await runPromise
        res.off('close', onClose)
        stopPing()
        if (headersSent) {
          writeLine({ type: 'result', ...result })
          if (!res.destroyed) res.end()
        } else {
          sendJson(res, 200, result)
        }
      } catch (error) {
        res.off('close', onClose)
        stopPing()
        if (headersSent) {
          const { body: errorBody } = errorPayload(error)
          const detail = errorBody.error as { code: string; message: string; retryable: boolean }
          writeLine({
            type: 'error',
            error: { code: detail.code, message: detail.message, retryable: detail.retryable },
          })
          if (!res.destroyed) res.end()
        } else {
          sendError(res, error)
        }
      }
      return
    }

    const toolResultMatch = /^\/v1\/runs\/([^/]+)\/tool-results$/.exec(url.pathname)
    if (toolResultMatch && method === 'POST') {
      const runId = decodeURIComponent(toolResultMatch[1])
      const body = await readJsonObject(req, this.options.config.maxBodyBytes)
      const { call_id, ...result } = validateToolResult(body)
      if (!this.options.runManager.resolveTool(runId, call_id, result)) {
        throw new DaemonError('run_not_found', `Run ${runId} has no pending tool call ${call_id}`)
      }
      sendJson(res, 200, { ok: true })
      return
    }

    const runMatch = /^\/v1\/runs\/([^/]+)$/.exec(url.pathname)
    if (runMatch) {
      const runId = decodeURIComponent(runMatch[1])
      if (method === 'GET') {
        const status = this.options.runManager.getStatus(runId)
        if (!status) throw new DaemonError('run_not_found', `Run ${runId} was not found`)
        sendJson(res, 200, status)
        return
      }
      if (method === 'DELETE') {
        const status = await this.options.runManager.cancel(runId, 'cancelled')
        if (!status) throw new DaemonError('run_not_found', `Run ${runId} was not found`)
        sendJson(res, 200, { run_id: runId, cancelled: status === 'cancelled', status })
        return
      }
    }

    throw new DaemonError('not_found', `No route for ${method} ${url.pathname}`)
  }

  async start(): Promise<{ port: number; addresses: string[] }> {
    const hosts = this.options.hosts ?? this.options.config.listenHosts
    const errors: string[] = []
    for (const host of hosts) {
      const server = http.createServer((req, res) => {
        this.handle(req, res).catch((error) => {
          const { status, body } = errorPayload(error)
          const code = (body.error as { code?: string }).code ?? 'internal'
          if (status >= 500) {
            this.options.log('request_failed', {
              method: req.method,
              path: req.url,
              status,
              code,
              message: (body.error as { message?: string }).message,
            })
          }
          sendError(res, error)
        })
      })
      server.on('clientError', (_error, socket) => {
        if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      })
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(this.options.config.port, host, () => {
            server.off('error', reject)
            resolve()
          })
        })
        this.servers.push(server)
        const address = server.address() as AddressInfo | null
        if (address) this.listenAddresses.push(`${host}:${address.port}`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        errors.push(`${host}: ${message}`)
        this.options.log('listen_failed', { host, message })
        server.close()
      }
    }
    if (!this.servers.length) {
      throw new DaemonError('internal', `Daemon could not listen on any address: ${errors.join('; ')}`)
    }
    const firstAddress = this.servers[0].address() as AddressInfo | null
    const port = firstAddress?.port ?? this.options.config.port
    this.options.log('daemon_listening', { addresses: this.listenAddresses, port, pid: this.options.workerPid })
    return { port, addresses: this.listenAddresses }
  }

  /**
   * Stop accepting new connections, drain active work through `onDrain`, then
   * close remaining sockets. This lets the server send cancellation responses
   * for in-flight runs before shutdown tears connections down.
   */
  async stop(onDrain?: () => Promise<void>): Promise<void> {
    const closed = this.servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    )
    try {
      await onDrain?.()
    } finally {
      for (const server of this.servers) server.closeAllConnections?.()
    }
    await Promise.all(closed)
    this.servers.length = 0
  }
}
