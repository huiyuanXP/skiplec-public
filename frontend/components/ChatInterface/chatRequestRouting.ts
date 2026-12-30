import type { ChatResourceScope, ChatSourceScope } from '../../services/api'

interface RoutingInput {
  sourceScope: ChatSourceScope | null
  documentScope?: ChatResourceScope
  conversationInstruction?: string | null
}

/** Attachments belong to the question and work with either source boundary. */
export function buildChatRequestRouting({ sourceScope, documentScope, conversationInstruction }: RoutingInput) {
  // Omitting the override lets the server resolve account settings afresh for each turn.
  const instruction = conversationInstruction?.trim()
  return {
    ...(sourceScope ? { resourceScope: sourceScope } : documentScope ? { documentScope } : {}),
    ...(instruction ? { customInstruction: instruction } : {}),
  }
}
