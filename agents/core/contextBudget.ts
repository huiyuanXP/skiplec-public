import type { AgentMessage } from '@mariozechner/pi-agent-core'
import type { ImageContent, TextContent } from '@mariozechner/pi-ai'

/** Character budgets checked on every tool result and before every provider call. */
export interface ContextBudget {
  /** Upper bound for the text of one tool result. */
  maxToolResultChars: number
  /** Upper bound for system prompt plus all message text sent to the provider. */
  maxContextChars: number
}

export class ContextBudgetError extends Error {
  readonly contextChars: number
  readonly maxContextChars: number

  constructor(contextChars: number, maxContextChars: number) {
    super(`Agent context is ${contextChars} chars, over the ${maxContextChars}-char budget`)
    this.name = 'ContextBudgetError'
    this.contextChars = contextChars
    this.maxContextChars = maxContextChars
  }
}

/** Keep the head of `text` so the result, marker included, fits in `maxChars`. */
function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const marker = `\n…[truncated ${text.length - maxChars} chars]`
  if (marker.length >= maxChars) return text.slice(0, maxChars)
  return text.slice(0, maxChars - marker.length) + marker
}

/** Clip the text parts of a tool result so their total fits in `maxChars`; earlier parts keep priority. */
export function clipToolResultContent(
  content: (TextContent | ImageContent)[],
  maxChars: number,
): (TextContent | ImageContent)[] {
  let remaining = maxChars
  return content.map((part) => {
    if (part.type !== 'text') return part
    const text = truncateText(part.text, remaining)
    remaining = Math.max(0, remaining - text.length)
    return { ...part, text }
  })
}

function contentChars(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  return content.reduce(
    (total: number, part: { type?: string; text?: string; thinking?: string; arguments?: unknown }) => {
      if (part.type === 'text') return total + (part.text?.length ?? 0)
      if (part.type === 'thinking') return total + (part.thinking?.length ?? 0)
      if (part.type === 'toolCall') return total + JSON.stringify(part.arguments ?? {}).length
      return total
    },
    0,
  )
}

/** Text size of what the provider receives: system prompt, message text, thinking, and tool-call arguments. */
export function measureContextChars(systemPrompt: string, messages: AgentMessage[]): number {
  return messages.reduce(
    (total, message) => total + ('content' in message ? contentChars(message.content) : 0),
    systemPrompt.length,
  )
}

/**
 * Return messages that fit `maxContextChars`. Tool results are replaced by an omission
 * marker oldest first until the context fits; a context still over budget throws.
 */
export function fitContextToBudget(
  systemPrompt: string,
  messages: AgentMessage[],
  budget: ContextBudget,
): AgentMessage[] {
  let fitted = messages
  let size = measureContextChars(systemPrompt, fitted)
  for (let index = 0; index < fitted.length && size > budget.maxContextChars; index += 1) {
    const message = fitted[index]
    if (message.role !== 'toolResult') continue
    const omitted = contentChars(message.content)
    const marker: TextContent = { type: 'text', text: `[tool result omitted: ${omitted} chars over context budget]` }
    fitted = fitted.map((item, itemIndex) => (itemIndex === index ? { ...message, content: [marker] } : item))
    size = measureContextChars(systemPrompt, fitted)
  }
  if (size > budget.maxContextChars) throw new ContextBudgetError(size, budget.maxContextChars)
  return fitted
}
