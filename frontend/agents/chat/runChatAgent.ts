import type { Api, Model } from '@mariozechner/pi-ai'
import {
  createAgent,
  createToolRegistry,
  isProviderTurnLimitError,
  subscribeAgentSteps,
  summarizeRun,
  type ContextBudget,
} from '../../../agents/core/index.ts'
import type { ChatResourceScope, EndpointConfig, StreamingMessage } from '../../services/api'
import { IMAGE_REJECTION_MESSAGE, modelAcceptsImages } from '../../services/api/chatLimits'
import { API_BASE_URL, ApiError, getAuthToken } from '../../services/api/client'
import { MAX_OUTPUT_TOKENS, OUTPUT_LIMITS, outputLimitFor, type OutputPurpose } from '../outputLimits'
import {
  createCurrentDocumentTool,
  createPageImageTool,
  createPageTextTool,
  createTranscriptTool,
  createVideoFramesTool,
} from './documentTools'
import { streamProxyWhenReady } from './proxyStream'

export const TURN_LIMIT_MESSAGE =
  'The model used too many tool turns without answering. Try again or pick another model.'
export const THINKING_ONLY_MESSAGE =
  'The model used the whole output limit thinking and wrote no visible reply. Pick a model that thinks less, or retry.'

// Text tools return at most 20000 chars; the proxy model window is 128k tokens. Page images are sent beside the text budget.
const CHAT_BUDGET: ContextBudget = { maxToolResultChars: 20000, maxContextChars: 360000 }

const chatTools = createToolRegistry<ChatResourceScope>({
  read_current_document: createCurrentDocumentTool,
  get_page_image: createPageImageTool,
  get_page_text: createPageTextTool,
  get_video_frames: createVideoFramesTool,
  get_transcript: createTranscriptTool,
})

interface DocumentRequest {
  message: string
  model: string
  provider?: string
  driver?: EndpointConfig['driver']
  resource_scope: ChatResourceScope
  thinking?: string
}

// High thinking efforts spend much of the output limit on reasoning, so the reply needs the largest limit.
const HIGH_THINKING_EFFORTS = new Set(['high', 'xhigh', 'max'])

function outputLimitWithThinking(limit: number, thinking: string | undefined): number {
  return thinking && HIGH_THINKING_EFFORTS.has(thinking) ? MAX_OUTPUT_TOKENS : limit
}

function createProxyModel(request: DocumentRequest): Model<Api> {
  return {
    id: request.model,
    name: request.model,
    api: request.driver === 'openai_responses' ? 'openai-responses' : 'openai-completions',
    provider: request.provider ?? '',
    baseUrl: '',
    reasoning: false,
    input: modelAcceptsImages(request.model) ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: outputLimitWithThinking(OUTPUT_LIMITS.chat, request.thinking),
  }
}

function proxyError(message: string): Error {
  if (message === IMAGE_REJECTION_MESSAGE || message === `Proxy error: ${IMAGE_REJECTION_MESSAGE}`) {
    return new ApiError(IMAGE_REJECTION_MESSAGE, 422, 'Unprocessable Entity')
  }
  const statusMatch = message.match(/Proxy error:\s*(\d{3})/i)
  if (!statusMatch) return new Error(message)
  const statusCode = Number(statusMatch[1])
  return new ApiError(message, statusCode, statusCode === 402 ? 'Payment Required' : 'Proxy Error')
}

interface PiRunOptions {
  systemPrompt: string
  toolNames: string[]
  outputPurpose: Exclude<OutputPurpose, 'chat'>
  purpose: 'vibe_study'
  plugin: 'vibe-study'
  maxProviderTurns: number
}

export async function runPiChatAgent(
  request: DocumentRequest,
  onChunk: (chunk: StreamingMessage) => void,
  signal: AbortSignal | undefined,
  options: PiRunOptions,
): Promise<void> {
  signal?.throwIfAborted()
  const purpose = options.outputPurpose
  const maxOutputTokens = outputLimitWithThinking(outputLimitFor(purpose), request.thinking)
  // `streamProxy` posts the model object, which carries the usage attribution and thinking effort to the proxy.
  const model = {
    ...createProxyModel(request),
    purpose: options.purpose,
    plugin: options.plugin,
    ...(request.thinking ? { effort: request.thinking } : {}),
  }
  const agent = createAgent({
    model,
    systemPrompt: options.systemPrompt,
    tools: chatTools.resolve(options.toolNames, request.resource_scope),
    streamFn: (streamModel, context, streamOptions) =>
      streamProxyWhenReady(streamModel, context, {
        ...streamOptions,
        // Vibe replies are long structured text, so thinking would consume the whole output limit.
        reasoning: 'minimal',
        maxTokens: maxOutputTokens,
        authToken: getAuthToken() || '',
        proxyUrl: `${API_BASE_URL}/chat/pi`,
      }),
    maxProviderTurns: options.maxProviderTurns,
    budget: CHAT_BUDGET,
  })
  subscribeAgentSteps(agent, {
    onTextDelta: (delta) => onChunk({ content: delta, done: false }),
    onStep: (step) => onChunk({ content: '', done: false, step }),
  })

  const abortAgent = () => agent.abort()
  signal?.addEventListener('abort', abortAgent, { once: true })
  try {
    await agent.prompt(request.message)
  } finally {
    signal?.removeEventListener('abort', abortAgent)
  }
  signal?.throwIfAborted()
  if (agent.state.errorMessage) {
    if (isProviderTurnLimitError(agent.state.errorMessage)) throw new Error(TURN_LIMIT_MESSAGE)
    throw proxyError(agent.state.errorMessage)
  }

  const { finalText, stopReason, usage } = summarizeRun(agent.state.messages)
  onChunk({
    content: finalText,
    final_content: finalText,
    done: true,
    ...(stopReason ? { stop_reason: stopReason } : {}),
    usage: { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, cost: usage.cost },
  })
}
