import { DAEMON_VERSION, PROTOCOL_VERSION, type ErrorCode, type HandshakeResponse } from './protocol.js'

export interface ControlResult {
  reachable: boolean
  status: number
  body: Record<string, unknown>
  error?: { code: string; message: string }
}

const CLIENT_IDENTITY = { name: 'skiplec-control-cli', title: 'Skiplec daemon control CLI', version: DAEMON_VERSION }

export async function callDaemon(
  port: number,
  credential: string,
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<ControlResult> {
  const url = `http://127.0.0.1:${port}${path}`
  const method = init.method ?? 'GET'
  const headers: Record<string, string> = {
    Authorization: `Bearer ${credential}`,
    Accept: 'application/json',
  }
  let payload: string | undefined
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(init.body)
  }
  let response: Response
  try {
    response = await fetch(url, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(init.timeoutMs ?? 5000),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { reachable: false, status: 0, body: {}, error: { code: 'unreachable', message } }
  }
  let body: Record<string, unknown> = {}
  try {
    const parsed: unknown = await response.json()
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>
    }
  } catch {
    body = {}
  }
  const errorRecord =
    typeof body.error === 'object' && body.error !== null ? (body.error as Record<string, unknown>) : undefined
  const error =
    errorRecord
      ? {
          code: typeof errorRecord.code === 'string' ? errorRecord.code : 'error',
          message: typeof errorRecord.message === 'string' ? errorRecord.message : `HTTP ${response.status}`,
        }
      : undefined
  return { reachable: true, status: response.status, body, error }
}

export async function handshake(
  port: number,
  credential: string,
  timeoutMs = 5000,
): Promise<ControlResult & { handshake?: HandshakeResponse }> {
  const result = await callDaemon(port, credential, '/v1/handshake', {
    method: 'POST',
    body: { protocol_version: PROTOCOL_VERSION, client: CLIENT_IDENTITY },
    timeoutMs,
  })
  if (result.status === 200) {
    return { ...result, handshake: result.body as unknown as HandshakeResponse }
  }
  return result
}

export function providerStatusLines(response: Pick<HandshakeResponse, 'provider_catalog'>): string[] {
  return response.provider_catalog.map((entry) => {
    const status = entry.status
    return status.available
      ? `${entry.id} (${entry.label}): available`
      : `${entry.id} (${entry.label}): unavailable (${status.code}): ${status.reason}`
  })
}

export function describeError(result: ControlResult): string {
  if (!result.reachable) return `daemon is not reachable on 127.0.0.1 (${result.error?.message ?? 'connection failed'})`
  if (result.error) {
    const code = result.error.code as ErrorCode | string
    return `daemon returned ${result.status} ${code}: ${result.error.message}`
  }
  return `daemon returned HTTP ${result.status}`
}
