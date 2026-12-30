import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { ChatInterface } from '../../components/ChatInterface'

export default function PaperChatPanel(props: PropsRuntime<'paper.panel'>) {
  return <ChatInterface {...props.chat} />
}
