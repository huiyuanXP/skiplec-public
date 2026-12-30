import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { ChatInterface } from '../../components/ChatInterface'

export default function ChatPanel(props: PropsRuntime<'workbench.panel'>) {
  const { chat } = props
  return (
    <ChatInterface
      selectedModelId={chat.selectedModelId}
      onModelSelect={chat.onModelSelect}
      noteId={chat.noteId}
      documentMarkdown={chat.documentMarkdown}
      openSession={chat.openSession}
      resourceScope={chat.resourceScope}
      noteWriteback={chat.noteWriteback}
      provider={chat.provider}
      quotedContext={chat.quotedContext}
      quotedContextVersion={chat.quotedContextVersion}
      autoConfirmQuotedContext={chat.autoConfirmQuotedContext}
      onClearQuotedContext={chat.onClearQuotedContext}
      onConfirmQuotedContext={chat.onConfirmQuotedContext}
      onNoteSaved={chat.onNoteSaved}
      onOpenNote={chat.onOpenNote}
      surface="note"
      opening={chat.opening}
    />
  )
}
