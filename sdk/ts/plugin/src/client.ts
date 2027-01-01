import {
  createOperationClient,
  postOperation,
  type AgentResult,
  type AgentTurn,
  type JobHandle,
  type OperationInput,
  type OperationTransport,
  type PluginDocumentContent,
  type PluginDocumentDeleted,
  type PluginDocumentExport,
  type PluginDocumentList,
  type PluginDocumentVersions,
} from '@skiplec/client'

export interface PluginCallOptions {
  signal?: AbortSignal
}

export interface PluginDocumentClient {
  /** List this plugin's documents, filtered by collection, key or link. */
  list(filters?: Omit<OperationInput<'plugin_document.list'>, 'plugin_id'>): Promise<PluginDocumentList>
  get(documentId: string, version?: number): Promise<PluginDocumentContent>
  /** List versions from newest to oldest. */
  history(
    documentId: string,
    page?: Omit<OperationInput<'plugin_document.history'>, 'document_id'>,
  ): Promise<PluginDocumentVersions>
  export(documentId: string, format?: 'markdown' | 'json'): Promise<PluginDocumentExport>
  delete(documentId: string): Promise<PluginDocumentDeleted>
}

export interface AgentFollowOptions {
  /** Receives each batch of new events from `agent.get`. */
  onEvents: (events: AgentResult['events']) => void
  signal?: AbortSignal
  /** Delay between two `agent.get` polls. */
  intervalMs?: number
}

export interface PluginAgentClient {
  get(turnId: string, after?: number): Promise<AgentResult>
  cancel(turnId: string): Promise<AgentTurn>
  /** Poll until the turn reaches a terminal status and return its last result. */
  follow(turnId: string, options: AgentFollowOptions): Promise<AgentResult>
}

/**
 * Browser client for one plugin. Writing documents, calling models and starting
 * Agent sessions happen in the plugin's server tools; the browser triggers them
 * through `call`, so the gateway records their usage under the plugin.
 */
export interface PluginClient {
  readonly id: string
  /** Invoke one of the plugin's server tools at `/operations/<id>.<tool>`. */
  call<T = unknown>(tool: string, input?: unknown, options?: PluginCallOptions): Promise<T>
  /** Start one of the plugin's background tasks through `job.start`. */
  startJob(task: string, input?: unknown): Promise<JobHandle>
  /** Call kernel Operations with the signed-in user's permissions. */
  readonly operations: ReturnType<typeof createOperationClient>
  /** Read and manage this plugin's documents. */
  readonly documents: PluginDocumentClient
  /** Read, follow and stop this plugin's Agent turns. */
  readonly agent: PluginAgentClient
}

const TERMINAL_STATUSES: ReadonlySet<AgentResult['status']> = new Set(['completed', 'stopped', 'failed'])

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms))
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function createPluginClient(id: string, transport: OperationTransport): PluginClient {
  const operations = createOperationClient(transport)

  const documents: PluginDocumentClient = {
    list: (filters = {}) => operations.call('plugin_document.list', { ...filters, plugin_id: id }),
    get: (documentId, version) =>
      operations.call(
        'plugin_document.get',
        version === undefined ? { document_id: documentId } : { document_id: documentId, version },
      ),
    history: (documentId, page = {}) =>
      operations.call('plugin_document.history', { ...page, document_id: documentId }),
    export: (documentId, format) =>
      operations.call(
        'plugin_document.export',
        format === undefined ? { document_id: documentId } : { document_id: documentId, format },
      ),
    delete: (documentId) => operations.call('plugin_document.delete', { document_id: documentId }),
  }

  const getTurn = (turnId: string, after?: number, options?: PluginCallOptions): Promise<AgentResult> =>
    operations.call(
      'agent.get',
      after === undefined ? { turn_id: turnId } : { turn_id: turnId, after },
      options,
    )

  const agent: PluginAgentClient = {
    get: (turnId, after) => getTurn(turnId, after),
    cancel: (turnId) => operations.call('agent.cancel', { turn_id: turnId }),
    async follow(turnId, { onEvents, signal, intervalMs = 1000 }) {
      let after = 0
      for (;;) {
        if (signal?.aborted) throw abortError()
        const result = await getTurn(turnId, after, { signal })
        if (signal?.aborted) throw abortError()
        if (result.events.length > 0) onEvents(result.events)
        if (signal?.aborted) throw abortError()
        after = result.next
        if (TERMINAL_STATUSES.has(result.status)) return result
        await delay(intervalMs, signal)
      }
    },
  }

  return {
    id,
    call: <T = unknown>(tool: string, input: unknown = {}, options?: PluginCallOptions) =>
      postOperation<T>(transport, `${id}.${tool}`, input, options),
    startJob: (task: string, input: unknown = {}) =>
      postOperation<JobHandle>(transport, `${id}.${task}`, { operation: `${id}.${task}`, input }, {
        path: '/operations/job.start',
      }),
    operations,
    documents,
    agent,
  }
}
