import type { StreamFn, ThinkingLevel } from '@mariozechner/pi-agent-core'
import type { Model } from '@mariozechner/pi-ai'
import {
  assistantText,
  createAgent,
  subscribeAgentSteps,
  summarizeRun,
  toAgentMessages,
  type AgentStep,
  type AgentUsageTotals,
  type ContextBudget,
  type TextHistoryMessage,
} from '../../core/index.ts'
import { LATEST_ASSISTANT_TEXT } from './tools/checkLength.ts'
import { nodeTools, type NodeToolContext } from './tools/index.ts'

export interface NodeAgentInput {
  system: string
  /** Text history; the last message is the user turn the agent answers. */
  messages: TextHistoryMessage[]
  tools?: string[]
  model: string
  effort?: ThinkingLevel
  max_turns?: number
  budget?: { max_tool_result_chars?: number; max_context_chars?: number }
  tool_context?: NodeToolContext
  /** CLI only: stream NDJSON draft events before the result line (see `cliRun.ts`). */
  stream?: boolean
}

export interface NodeAgentOutput {
  final_text: string
  /** Last state of each step, in first-seen order. */
  steps: AgentStep[]
  usage: AgentUsageTotals
  /** The input `tool_context` after the run; tools such as `edit_block` mutate it. */
  tool_context: NodeToolContext
}

/** A failed run; `output` holds the steps and usage accumulated before the failure. */
export class AgentRunError extends Error {
  output: NodeAgentOutput

  constructor(message: string, output: NodeAgentOutput) {
    super(message)
    this.output = output
  }
}

export type NodeAgentEnv = Record<string, string | undefined>

/**
 * Run observers. `onDraft` receives the current draft while it streams: the text of the assistant message so far
 * (`final` at `text_end`), or the `markdown` argument of a `check_length` call (`final` at `toolcall_end`).
 * Each assistant message starts a new snapshot, so a rewrite can be shorter than the previous draft.
 */
export interface NodeAgentHooks {
  onDraft?: (text: string, final: boolean) => void
}

const DRAFT_TOOL = 'check_length'
const DEFAULT_MAX_TURNS = 8
const DEFAULT_BUDGET: ContextBudget = { maxToolResultChars: 20000, maxContextChars: 600000 }

function gatewayModel(id: string, baseUrl: string): Model<'openai-completions'> {
  return {
    id,
    name: id,
    api: 'openai-completions',
    provider: 'skiplec',
    baseUrl,
    reasoning: true,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 32000,
    compat: { supportsDeveloperRole: false, maxTokensField: 'max_tokens' },
  }
}

export async function runNodeAgent(
  input: NodeAgentInput,
  env: NodeAgentEnv,
  streamFn?: StreamFn,
  hooks: NodeAgentHooks = {},
): Promise<NodeAgentOutput> {
  if (input.messages.at(-1)?.role !== 'user') throw new Error('The last message must be a user message')
  const { GATEWAY_BASE_URL: baseUrl, GATEWAY_API_KEY: apiKey } = env
  if (!streamFn && (!baseUrl || !apiKey)) throw new Error('GATEWAY_BASE_URL and GATEWAY_API_KEY are required')

  const toolContext = input.tool_context ?? {}
  const model = gatewayModel(input.model, baseUrl ?? '')
  const agent = createAgent({
    model,
    systemPrompt: input.system,
    messages: toAgentMessages(input.messages, model),
    tools: nodeTools.resolve(input.tools ?? [], toolContext),
    thinkingLevel: input.effort ?? 'off',
    streamFn,
    getApiKey: () => apiKey,
    maxProviderTurns: input.max_turns ?? DEFAULT_MAX_TURNS,
    budget: {
      maxToolResultChars: input.budget?.max_tool_result_chars ?? DEFAULT_BUDGET.maxToolResultChars,
      maxContextChars: input.budget?.max_context_chars ?? DEFAULT_BUDGET.maxContextChars,
    },
  })
  const steps = new Map<string, AgentStep>()
  subscribeAgentSteps(agent, { onStep: (step) => steps.set(step.id, step) })
  // Tools that read the reply text (check_length without `markdown`) see the message that made the call.
  agent.subscribe((event) => {
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      toolContext[LATEST_ASSISTANT_TEXT] = assistantText(event.message)
    }
  })
  const { onDraft } = hooks
  if (onDraft) {
    agent.subscribe((event) => {
      if (event.type !== 'message_update') return
      const update = event.assistantMessageEvent
      if (update.type === 'text_delta' || update.type === 'text_end') {
        onDraft(assistantText(update.partial), update.type === 'text_end')
        return
      }
      if (update.type !== 'toolcall_delta' && update.type !== 'toolcall_end') return
      const call = update.type === 'toolcall_end' ? update.toolCall : update.partial.content[update.contentIndex]
      if (call?.type !== 'toolCall' || call.name !== DRAFT_TOOL) return
      const markdown = (call.arguments as Record<string, unknown> | undefined)?.markdown
      if (typeof markdown === 'string') onDraft(markdown, update.type === 'toolcall_end')
    })
  }

  try {
    await agent.continue()
  } finally {
    delete toolContext[LATEST_ASSISTANT_TEXT]
  }
  const { finalText, usage } = summarizeRun(agent.state.messages)
  const output = { final_text: finalText, steps: [...steps.values()], usage, tool_context: toolContext }
  if (agent.state.errorMessage) throw new AgentRunError(agent.state.errorMessage, output)
  return output
}
