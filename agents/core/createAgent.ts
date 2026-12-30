import {
  Agent,
  type AgentMessage,
  type AgentTool,
  type StreamFn,
  type ThinkingLevel,
} from '@mariozechner/pi-agent-core'
import { streamSimple, type Api, type Model, type Usage } from '@mariozechner/pi-ai'
import { clipToolResultContent, fitContextToBudget, type ContextBudget } from './contextBudget.ts'

const PROVIDER_TURN_LIMIT_MARKER = 'maximum provider turn limit'
const PROVIDER_TURN_LIMIT_PREFIX = 'Agent exceeded the maximum provider turn limit'

export function providerTurnLimitMessage(maxProviderTurns: number): string {
  return `${PROVIDER_TURN_LIMIT_PREFIX} (${maxProviderTurns})`
}

/** True when a failed run stopped because the provider kept asking for tools past the turn limit. */
export function isProviderTurnLimitError(message: string | null | undefined): boolean {
  return typeof message === 'string' && message.includes(PROVIDER_TURN_LIMIT_MARKER)
}

const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

export interface TextHistoryMessage {
  role: string
  content: string
}

export interface CreateAgentOptions {
  model: Model<Api>
  systemPrompt: string
  messages?: AgentMessage[]
  tools?: AgentTool[]
  thinkingLevel?: ThinkingLevel
  /** Provider stream; defaults to pi-ai `streamSimple`, which Node workers point at the gateway loopback. */
  streamFn?: StreamFn
  getApiKey?: (provider: string) => string | undefined
  /** Provider calls allowed for one prompt; the next call fails the run. */
  maxProviderTurns: number
  budget: ContextBudget
}

/** Convert plain user/assistant text history to pi Agent messages; other roles are dropped. */
export function toAgentMessages(history: readonly TextHistoryMessage[], model: Model<Api>): AgentMessage[] {
  return history.flatMap((message): AgentMessage[] => {
    if (message.role === 'user') {
      return [{ role: 'user', content: message.content, timestamp: Date.now() }]
    }
    if (message.role === 'assistant') {
      return [
        {
          role: 'assistant',
          content: [{ type: 'text', text: message.content }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: EMPTY_USAGE,
          stopReason: 'stop',
          timestamp: Date.now(),
        },
      ]
    }
    return []
  })
}

/** A pi Agent with sequential tools, a provider-turn limit, and the shared context budget. */
export function createAgent(options: CreateAgentOptions): Agent {
  const { budget, maxProviderTurns } = options
  const stream = options.streamFn ?? streamSimple
  let providerTurns = 0
  const agent: Agent = new Agent({
    initialState: {
      model: options.model,
      thinkingLevel: options.thinkingLevel ?? 'off',
      systemPrompt: options.systemPrompt,
      messages: options.messages ?? [],
      tools: options.tools ?? [],
    },
    streamFn: (model, context, streamOptions) => {
      providerTurns += 1
      if (providerTurns > maxProviderTurns) {
        throw new Error(providerTurnLimitMessage(maxProviderTurns))
      }
      return stream(model, context, streamOptions)
    },
    getApiKey: options.getApiKey,
    transformContext: async (messages) => fitContextToBudget(agent.state.systemPrompt, messages, budget),
    afterToolCall: async ({ result }) => ({
      content: clipToolResultContent(result.content, budget.maxToolResultChars),
    }),
    toolExecution: 'sequential',
  })
  return agent
}
