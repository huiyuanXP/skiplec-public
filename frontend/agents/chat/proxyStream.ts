import { streamProxy, type ProxyStreamOptions } from '@mariozechner/pi-agent-core'
// Vite aliases the pi-ai root to the browser runtime, which omits this event-stream factory.
import { createAssistantMessageEventStream } from '../../../node_modules/@mariozechner/pi-ai/dist/utils/event-stream.js'
import type { Api, AssistantMessage, AssistantMessageEventStream, Context, Model } from '@mariozechner/pi-ai'
import { ApiError, DATABASE_RESUMING_DETAIL, retryWhileDatabaseResumes } from '../../services/api/client'

const RESUME_ERROR_MESSAGE = `Proxy error: 503 ${DATABASE_RESUMING_DETAIL}`

function emptyAssistantMessage(model: Model<Api>): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    timestamp: Date.now(),
  }
}

/**
 * Same as `streamProxy`, but resends the request while the backend reports that its database is
 * resuming. The resuming error is the first event and nothing else is forwarded, so a retry never
 * duplicates output.
 */
export function streamProxyWhenReady(
  model: Model<Api>,
  context: Context,
  options: ProxyStreamOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream()
  void (async () => {
    let resumingError: AssistantMessage | undefined
    try {
      await retryWhileDatabaseResumes(async () => {
        for await (const event of streamProxy(model, context, options)) {
          if (event.type === 'error' && event.error.errorMessage === RESUME_ERROR_MESSAGE) {
            resumingError = event.error
            throw new ApiError(DATABASE_RESUMING_DETAIL, 503, 'Service Unavailable', DATABASE_RESUMING_DETAIL)
          }
          stream.push(event)
        }
      }, options.signal)
    } catch (error) {
      const reason = options.signal?.aborted ? 'aborted' : 'error'
      const message = error instanceof Error ? error.message : String(error)
      const failure: AssistantMessage = {
        ...(resumingError ?? emptyAssistantMessage(model)),
        stopReason: reason,
        errorMessage: message,
      }
      stream.push({ type: 'error', reason, error: failure })
    } finally {
      stream.end()
    }
  })()
  return stream
}
