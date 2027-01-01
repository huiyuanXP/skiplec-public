import type { Logger } from '../log.js'
import type { ProviderName, RunImage, RunSession, RunTool, TokenUsage, ToolResult } from '../protocol.js'
import type { ProviderDescriptor } from './catalog.js'

export interface ProviderRunInput {
  runId: string
  model: string
  prompt: string
  systemPrompt?: string
  outputSchema?: Record<string, unknown>
  effort?: string
  maxTurns?: number
  images?: RunImage[]
  onText?(delta: string): void
  mode?: string
  tools?: RunTool[]
  callTool?(name: string, args: Record<string, unknown>): Promise<ToolResult>
  session?: RunSession
  signal: AbortSignal
  registerChild(pid: number): void
  unregisterChild(pid: number): void
  log: Logger
}

export interface ProviderResult {
  text: string
  structured_output?: unknown
  usage: TokenUsage
  provider_meta?: Record<string, unknown>
  harness_session_id?: string
}

export interface AgentProvider {
  readonly name: ProviderName
  /** Synchronous directory entry with live availability and capabilities; no network or long probes. */
  describe(): ProviderDescriptor
  run(input: ProviderRunInput): Promise<ProviderResult>
}

export interface ProviderConfig {
  claudeBin: string
  codexBin: string
  agyBin?: string
  stateDir: string
  sandboxBin?: string
  securityBin?: string
  platform?: NodeJS.Platform
  credentialLockTimeoutMs?: number
  runWriteLimitBytes?: number
  runProviderWriteLimitBytes?: number
  runWriteLimitCheckIntervalMs?: number
}

function reportedNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : null
}

/** Normalize reported token counts; unreported numbers stay null and only reported zeros are zero. */
export function makeUsage(raw: Partial<TokenUsage>): TokenUsage {
  const input = reportedNumber(raw.input_tokens)
  const output = reportedNumber(raw.output_tokens)
  const cacheRead = reportedNumber(raw.cache_read_tokens)
  const cacheWrite = reportedNumber(raw.cache_write_tokens)
  let total = reportedNumber(raw.total_tokens)
  if (
    total === null &&
    input !== null &&
    output !== null &&
    cacheRead !== null &&
    cacheWrite !== null
  ) {
    total = input + output + cacheRead + cacheWrite
  }
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    total_tokens: total,
  }
}
