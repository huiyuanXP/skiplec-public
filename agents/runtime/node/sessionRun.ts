import type { AgentTool, AgentToolResult, StreamFn } from '@mariozechner/pi-agent-core'
import type { Model, StopReason } from '@mariozechner/pi-ai'
import { streamSimpleOpenAICompletions } from '@mariozechner/pi-ai/openai-completions'
import {
  createAgent,
  isProviderTurnLimitError,
  subscribeAgentSteps,
  summarizeRun,
  toAgentMessages,
  type AgentStep,
  type AgentUsageTotals,
} from '../../core/index.ts'
import { operationParameters } from '../../core/registry.ts'
import { createMcpClient, type Endpoint, type McpResult } from './mcpClient.ts'

interface SessionTool {
  name: string
  label: string
  operation: string
  description: string
  input_schema: Record<string, unknown>
  bound: Record<string, unknown>
  empty_text?: string
}

export interface SessionInput {
  system: string
  messages: {
    role: 'user' | 'assistant'
    content: string
    images?: { data: string; mime_type: string }[]
  }[]
  model: {
    id: string
    accepts_images: boolean
    max_tokens: number
    temperature?: number
    context_window?: number
    effort?: string
  }
  gateway: Endpoint
  mcp?: Endpoint
  tools: SessionTool[]
  max_turns: number
  budget: { max_tool_result_chars: number; max_context_chars: number }
}

interface SessionOptions {
  streamFn?: StreamFn
  fetch?: typeof fetch
  signal?: AbortSignal
}

export type SessionEvent =
  | { event: 'text'; delta: string }
  | { event: 'step'; step: AgentStep }
  | { event: 'result'; final_text: string; stop_reason: StopReason | null; usage: AgentUsageTotals }
  | { event: 'error'; message: string; kind: 'turn_limit' | 'failed'; final_text: string }

function toolResult(result: McpResult, tool: SessionTool): AgentToolResult<unknown> {
  const data = result.structuredContent
  const details = { items: data?.items, truncated: data?.truncated }
  if (typeof data?.content !== 'string') {
    return { content: result.content.filter((block) => block.type === 'text'), details }
  }
  const content: AgentToolResult<unknown>['content'] = []
  if (data.truncated && typeof data.next_offset === 'number') {
    content.push({
      type: 'text',
      text: `This is only part of the document. To read on, call ${tool.name} again with the same query and sources and offset ${data.next_offset}.`,
    })
  }
  content.push({ type: 'text', text: data.content || tool.empty_text || '' })
  for (const block of result.content) {
    if (block.type === 'image') content.push(block)
  }
  return { content, details }
}

function sessionTools(input: SessionInput, request?: typeof fetch): AgentTool[] {
  if (!input.tools.length) return []
  if (!input.mcp) throw new Error('Session tools require an MCP endpoint')
  const client = createMcpClient(input.mcp, request)
  return input.tools.map((tool): AgentTool => {
    const keys = Object.keys(tool.bound)
    return {
      name: tool.name,
      label: tool.label,
      description: tool.description,
      parameters: operationParameters(tool.input_schema, keys),
      prepareArguments(args) {
        // Strict schemas validate only the fields the model controls.
        if (!args || typeof args !== 'object' || Array.isArray(args)) return args
        return Object.fromEntries(Object.entries(args).filter(([key]) => !keys.includes(key)))
      },
      async execute(_id, params, signal) {
        const args = { ...(params as Record<string, unknown>), ...tool.bound }
        return toolResult(await client.callTool(tool.operation, args, signal), tool)
      },
    }
  })
}

function sessionModel({ model, gateway }: SessionInput): Model<'openai-completions'> {
  return {
    id: model.id,
    name: model.id,
    api: 'openai-completions',
    provider: 'skiplec',
    baseUrl: gateway.url,
    reasoning: false,
    input: model.accepts_images ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: model.context_window ?? 128000,
    maxTokens: model.max_tokens,
    compat: { supportsDeveloperRole: false, maxTokensField: 'max_tokens' },
  }
}

function sessionMessages(input: SessionInput, model: Model<'openai-completions'>) {
  return input.messages.flatMap((message) => {
    if (message.role === 'user' && message.images?.length && input.model.accepts_images) {
      return [
        {
          role: 'user' as const,
          timestamp: Date.now(),
          content: [
            { type: 'text' as const, text: message.content },
            ...message.images.map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.mime_type })),
          ],
        },
      ]
    }
    return toAgentMessages([message], model)
  })
}

export async function runSession(
  input: SessionInput,
  write: (event: SessionEvent) => void,
  options: SessionOptions = {},
): Promise<number> {
  const { signal, streamFn = streamSimpleOpenAICompletions } = options
  let finalText = ''
  try {
    signal?.throwIfAborted()
    if (input.messages.at(-1)?.role !== 'user') throw new Error('The last message must be a user message')
    const model = sessionModel(input)
    const effort = input.model.effort
    const agent = createAgent({
      model,
      systemPrompt: input.system,
      messages: sessionMessages(input, model),
      tools: sessionTools(input, options.fetch),
      maxProviderTurns: input.max_turns,
      budget: {
        maxToolResultChars: input.budget.max_tool_result_chars,
        maxContextChars: input.budget.max_context_chars,
      },
      getApiKey: () => input.gateway.token,
      streamFn: (_model, context, settings) => {
        signal?.throwIfAborted()
        return streamFn(model, context, {
          ...settings,
          maxRetries: 0,
          maxTokens: model.maxTokens,
          temperature: input.model.temperature ?? 0.7,
          ...(effort
            ? {
                // pi's ThinkingLevel has no "none" or "max", so write the gateway's field directly.
                onPayload: (payload: unknown) => ({
                  ...(payload as Record<string, unknown>),
                  reasoning_effort: effort,
                }),
              }
            : {}),
        })
      },
    })
    // pi 0.73 dispatches every tool call after message_end, including incomplete arguments at the token limit.
    agent.subscribe((event) => {
      if (event.type === 'message_end' && event.message.role === 'assistant' && event.message.stopReason === 'length') {
        event.message.content = event.message.content.filter((part) => part.type !== 'toolCall')
      }
    })
    subscribeAgentSteps(agent, {
      onTextDelta: (delta) => write({ event: 'text', delta }),
      onStep: (step) => write({ event: 'step', step }),
    })
    const abort = () => agent.abort()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      await agent.continue()
    } finally {
      signal?.removeEventListener('abort', abort)
    }
    const summary = summarizeRun(agent.state.messages)
    finalText = summary.finalText
    signal?.throwIfAborted()
    if (agent.state.errorMessage) throw new Error(agent.state.errorMessage)
    write({ event: 'result', final_text: finalText, stop_reason: summary.stopReason, usage: summary.usage })
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const kind = isProviderTurnLimitError(message) ? 'turn_limit' : 'failed'
    write({ event: 'error', kind, message, final_text: finalText })
    return 1
  }
}
