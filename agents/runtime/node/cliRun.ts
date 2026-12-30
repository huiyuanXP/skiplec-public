import type { StreamFn } from '@mariozechner/pi-agent-core'
import { AgentRunError, runNodeAgent, type NodeAgentEnv, type NodeAgentInput } from './runNodeAgent.ts'

/** Minimum gap between streamed partial drafts; the completed `check_length` call is always sent. */
const DRAFT_INTERVAL_MS = 200

/**
 * One CLI run over the raw stdin text; returns the exit code.
 *
 * Default mode writes one JSON object (the output, or `{"error"}` plus the partial output) with no newline.
 * `"stream": true` writes NDJSON: `{"event":"draft","text"}` lines with the current `markdown` argument of an
 * in-progress `check_length` call, then one `{"result": <output>}` line, or one `{"error", ...partial}` line.
 */
export async function runCli(
  raw: string,
  env: NodeAgentEnv,
  write: (chunk: string) => void,
  streamFn?: StreamFn,
): Promise<number> {
  let stream = false
  try {
    const input = JSON.parse(raw) as NodeAgentInput
    stream = input.stream === true
    if (!stream) {
      write(JSON.stringify(await runNodeAgent(input, env, streamFn)))
      return 0
    }
    let lastText: string | undefined
    let lastAt = Number.NEGATIVE_INFINITY
    const onDraft = (text: string, final: boolean) => {
      const now = Date.now()
      if (text === lastText || (!final && now - lastAt < DRAFT_INTERVAL_MS)) return
      lastText = text
      lastAt = now
      write(`${JSON.stringify({ event: 'draft', text })}\n`)
    }
    const output = await runNodeAgent(input, env, streamFn, { onDraft })
    write(`${JSON.stringify({ result: output })}\n`)
    return 0
  } catch (error) {
    const partial = error instanceof AgentRunError ? error.output : {}
    const line = JSON.stringify({ ...partial, error: error instanceof Error ? error.message : String(error) })
    write(stream ? `${line}\n` : line)
    return 1
  }
}
