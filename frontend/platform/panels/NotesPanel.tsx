import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Sidebar } from '../../components/Sidebar'

export default function NotesPanel(props: PropsRuntime<'workbench.panel'>) {
  return (
    <Sidebar
      {...props.notes.props}
      highlightFolderId={props.notes.highlightFolderId}
      clearFilterToken={props.notes.clearFilterToken}
    />
  )
}
