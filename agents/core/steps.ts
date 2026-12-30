import type { Agent, AgentMessage } from '@mariozechner/pi-agent-core'
import type { AssistantMessage, StopReason } from '@mariozechner/pi-ai'

/** A tool call the agent made while preparing its reply, with its outcome. */
export interface AgentToolStep {
  kind: 'tool'
  /** Tool call id; later steps with the same id replace the step. */
  id: string
  tool: string
  status: 'running' | 'done' | 'error'
  query?: string
  sources?: string[]
  /** Search scope the agent chose (`current`, `neighbors`, `lecture`). */
  scope?: string
  pages?: number[]
  found?: { count: number; labels: string[]; truncated: boolean }
  error?: string
}

/** Text the agent wrote before calling a tool; it leaves the streamed draft and joins the step trail. */
interface AgentNoteStep {
  kind: 'note'
  id: string
  text: string
}

export type AgentStep = AgentToolStep | AgentNoteStep

export interface AgentUsageTotals {
  /** Prompt tokens outside the provider cache (pi-ai `usage.input`). */
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  cost: number
}

const MAX_FOUND_LABELS = 5

export function assistantText(message: AssistantMessage): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

function startedToolStep(id: string, tool: string, args: unknown): AgentToolStep {
  const { query, sources, scope, pages } = (args ?? {}) as Record<string, unknown>
  return {
    kind: 'tool',
    id,
    tool,
    status: 'running',
    ...(typeof query === 'string' ? { query } : {}),
    ...(Array.isArray(sources) ? { sources: sources.map(String) } : {}),
    ...(typeof scope === 'string' ? { scope } : {}),
    ...(Array.isArray(pages) ? { pages: pages.map(Number) } : {}),
  }
}

interface ToolResultShape {
  content?: Array<{ type: string; text?: string }>
  details?: {
    items?: Array<{ label: string; page?: number | null }>
    truncated?: boolean
  }
}

/** Tools that return `details.items` (each with `label`/`page`) get a `found` summary on their step. */
function finishedToolStep(started: AgentToolStep, result: unknown, isError: boolean): AgentToolStep {
  const { content, details } = (result ?? {}) as ToolResultShape
  if (isError) {
    const error = content?.find((part) => part.type === 'text')?.text
    return { ...started, status: 'error', ...(error ? { error } : {}) }
  }
  if (!Array.isArray(details?.items)) return { ...started, status: 'done' }
  const labels = [...new Set(details.items.map((item) => (item.page != null ? `p.${item.page}` : item.label)))]
  return {
    ...started,
    status: 'done',
    found: {
      count: details.items.length,
      labels: labels.slice(0, MAX_FOUND_LABELS),
      truncated: Boolean(details.truncated),
    },
  }
}

export interface AgentStepHandlers {
  onTextDelta?: (delta: string) => void
  onStep: (step: AgentStep) => void
}

/** Map pi Agent events to text deltas plus tool/note steps. Returns the unsubscribe function. */
export function subscribeAgentSteps(agent: Agent, { onTextDelta, onStep }: AgentStepHandlers): () => void {
  const toolSteps = new Map<string, AgentToolStep>()
  let noteCount = 0
  return agent.subscribe((event) => {
    switch (event.type) {
      case 'message_update':
        if (event.assistantMessageEvent.type === 'text_delta') onTextDelta?.(event.assistantMessageEvent.delta)
        return
      case 'message_end': {
        // Text written alongside a tool call narrates the agent's next move, not the answer.
        if (event.message.role !== 'assistant') return
        const narration = assistantText(event.message).trim()
        if (!narration || !event.message.content.some((part) => part.type === 'toolCall')) return
        noteCount += 1
        onStep({ kind: 'note', id: `note-${noteCount}`, text: narration })
        return
      }
      case 'tool_execution_start': {
        const step = startedToolStep(event.toolCallId, event.toolName, event.args)
        toolSteps.set(event.toolCallId, step)
        onStep(step)
        return
      }
      case 'tool_execution_end': {
        const started = toolSteps.get(event.toolCallId) ?? startedToolStep(event.toolCallId, event.toolName, {})
        onStep(finishedToolStep(started, event.result, event.isError))
        return
      }
    }
  })
}

/** Non-finite, missing or negative usage values count as zero. */
function finiteUsage(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** Final assistant text, its stop reason and summed token/cost usage of one run. */
export function summarizeRun(messages: AgentMessage[]): {
  finalText: string
  stopReason: StopReason | null
  usage: AgentUsageTotals
} {
  const assistantMessages = messages.filter((message): message is AssistantMessage => message.role === 'assistant')
  const finalMessage = assistantMessages.at(-1)
  const usage = assistantMessages.reduce(
    (total, message) => ({
      input_tokens: total.input_tokens + finiteUsage(message.usage?.input),
      output_tokens: total.output_tokens + finiteUsage(message.usage?.output),
      cache_read_tokens: total.cache_read_tokens + finiteUsage(message.usage?.cacheRead),
      cache_write_tokens: total.cache_write_tokens + finiteUsage(message.usage?.cacheWrite),
      cost: total.cost + finiteUsage(message.usage?.cost?.total),
    }),
    { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost: 0 },
  )
  return {
    finalText: finalMessage ? assistantText(finalMessage) : '',
    stopReason: finalMessage?.stopReason ?? null,
    usage,
  }
}
