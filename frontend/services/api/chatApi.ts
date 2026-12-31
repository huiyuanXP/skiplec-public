import type { ApiClient } from './client'
import { API_BASE_URL, ApiError, authFetch } from './client'
import type {
  ChatAttachment,
  ChatCustomInstructionResponse,
  ChatSourceScope,
  Conversation,
  ConversationExport,
  ConversationMessageFeedback,
  ConversationMessageInput,
  ConversationSummary,
  ExportedNote,
  StartTurnRequest,
} from './types'
import { submitTurn, toAgentTurn, type AgentTurn, type TurnItem } from '../agentTurns'
export class TurnActiveError extends ApiError {
  readonly turn: AgentTurn

  constructor(error: ApiError, turn: AgentTurn) {
    super(error.message, error.statusCode, error.statusText, error.detail, error.headers, 'TURN_ACTIVE')
    this.name = 'TurnActiveError'
    this.turn = turn
  }
}

export class ReplyNotReplaceableError extends ApiError {
  constructor(error: ApiError) {
    super(error.message, error.statusCode, error.statusText, error.detail, error.headers, 'REPLY_NOT_REPLACEABLE')
    this.name = 'ReplyNotReplaceableError'
  }
}

export function registerChatApi(api: ApiClient) {
  return {
    async startTurn(
      conversationId: string,
      body: StartTurnRequest,
      signal?: AbortSignal,
    ): Promise<{ turn: AgentTurn; conversation: ConversationSummary }> {
      const endpoint = `/conversations/${encodeURIComponent(conversationId)}/turns`
      // A lost response can mean the server already accepted this exact turn.
      const serialized = JSON.stringify(body)
      try {
        const { turn, conversation } = await submitTurn(
          (signal) =>
            api.request<{ turn: TurnItem; conversation: ConversationSummary }>(endpoint, {
              method: 'POST',
              body: serialized,
              signal,
            }),
          signal,
        )
        return { turn: toAgentTurn(turn), conversation }
      } catch (error) {
        if (error instanceof ApiError && error.statusCode === 409) {
          const detail = error.detail as { code?: string; turn?: TurnItem } | null
          if (detail?.code === 'TURN_ACTIVE' && detail.turn) {
            throw new TurnActiveError(error, toAgentTurn(detail.turn))
          }
          if (detail?.code === 'REPLY_NOT_REPLACEABLE') {
            throw new ReplyNotReplaceableError(error)
          }
        }
        throw error
      }
    },

    // Conversation endpoints (server-side chat history)
    listConversations(
      options: { noteId?: string; limit?: number; offset?: number } = {},
    ): Promise<ConversationSummary[]> {
      const params = new URLSearchParams()
      if (options.noteId) {
        params.set('note_id', options.noteId)
        params.set('note_id_format', 'canonical')
      }
      if (options.limit !== undefined) params.set('limit', String(options.limit))
      if (options.offset !== undefined) params.set('offset', String(options.offset))
      const query = params.toString()
      return api.get(`/conversations/${query ? `?${query}` : ''}`)
    },

    getConversation(id: string): Promise<Conversation> {
      return api.get(`/conversations/${encodeURIComponent(id)}`)
    },

    /** Uploads one chat attachment; the server stores the file and returns the attachment metadata. */
    async uploadChatAttachment(file: File): Promise<ChatAttachment> {
      const form = new FormData()
      form.append('file', file)
      const response = await authFetch(`${API_BASE_URL}/chat/attachments`, {
        method: 'POST',
        body: form,
      })
      return response.json() as Promise<ChatAttachment>
    },

    /** Deletes one pending attachment through the server-owned storage cleanup. */
    async deleteChatAttachment(id: string): Promise<void> {
      try {
        await authFetch(`${API_BASE_URL}/chat/attachments/${encodeURIComponent(id)}`, { method: 'DELETE' })
      } catch (error) {
        if (error instanceof ApiError && error.statusCode === 409) {
          const detail = error.detail as { code?: string } | null
          if (detail?.code === 'ATTACHMENT_IN_USE') return
        }
        throw error
      }
    },

    /** Whether an uploaded chat attachment still exists; only the status code matters. */
    async chatAttachmentExists(id: string): Promise<boolean> {
      try {
        const response = await authFetch(`${API_BASE_URL}/chat/attachments/${encodeURIComponent(id)}`, {
          method: 'GET',
        })
        void response.body?.cancel().catch(() => undefined)
        return true
      } catch (error) {
        if (error instanceof ApiError && error.statusCode === 404) return false
        throw error
      }
    },

    getChatInstruction(): Promise<ChatCustomInstructionResponse> {
      return api.get('/chat/instruction')
    },

    saveChatInstruction(instruction: string): Promise<ChatCustomInstructionResponse> {
      return api.put('/chat/instruction', { instruction })
    },

    resetChatInstruction(): Promise<ChatCustomInstructionResponse> {
      return api.deleteRequest('/chat/instruction')
    },

    /** Creates a conversation holding the messages of its first turn; the server evicts the oldest beyond 50. */
    createConversation(body: {
      title?: string
      import_id?: string
      import_last_message_at?: string
      note_id?: string
      model?: string
      provider?: string | null
      thinking?: string | null
      messages?: ConversationMessageInput[]
      rebuild?: boolean
      resource_scope?: ChatSourceScope | null
      custom_instruction?: string | null
    }): Promise<Conversation> {
      return api.post('/conversations/', body.note_id ? { ...body, note_id_format: 'canonical' } : body)
    },

    /** Appends a finished turn; `replace_from` drops that message and the ones after it first (a retry). */
    appendConversationMessages(
      id: string,
      body: { messages: ConversationMessageInput[]; title?: string; model?: string; replace_from?: string },
    ): Promise<ConversationSummary> {
      return api.post(`/conversations/${encodeURIComponent(id)}/messages`, body)
    },

    updateConversation(
      id: string,
      body: {
        title?: string
        model?: string
        provider?: string | null
        thinking?: string | null
        resource_scope?: ChatSourceScope | null
        custom_instruction?: string | null
      },
    ): Promise<{ id: string; title: string }> {
      return api.patch(`/conversations/${encodeURIComponent(id)}`, body)
    },

    deleteConversation(id: string): Promise<void> {
      return api.deleteRequest(`/conversations/${encodeURIComponent(id)}`)
    },

    /** Stores or clears (`rating: null`) a like or dislike on one of the caller's assistant messages. */
    setConversationMessageFeedback(
      id: string,
      messageId: string,
      body: { rating: 'up' | 'down' | null; reason?: string },
    ): Promise<ConversationMessageFeedback> {
      return api.put(
        `/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/feedback`,
        body,
      )
    },

    clearConversationMessageFeedback(id: string, messageId: string): Promise<ConversationMessageFeedback> {
      return api.deleteRequest(
        `/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/feedback`,
      )
    },

    /** The branch ending at `leafId` (the newest leaf when omitted) as a Markdown file. */
    exportConversation(id: string, leafId?: string): Promise<ConversationExport> {
      const query = leafId ? `?leaf_id=${encodeURIComponent(leafId)}` : ''
      return api.get(`/conversations/${encodeURIComponent(id)}/export${query}`)
    },

    /** Saves the branch ending at `leafId` (the newest leaf when omitted) as a new Markdown note. */
    saveConversationAsNote(id: string, leafId?: string): Promise<ExportedNote> {
      return api.post(`/conversations/${encodeURIComponent(id)}/export/note`, leafId ? { leaf_id: leafId } : {})
    },
  }
}
