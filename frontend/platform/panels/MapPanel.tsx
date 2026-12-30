import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { NoteMapPanel } from '../../components/KnowledgeMap/NoteMapPanel'

export default function MapPanel(props: PropsRuntime<'workbench.panel'>) {
  const { map } = props
  return (
    <NoteMapPanel
      taskId={map.noteTaskId}
      activeNodeId={map.activeNodeId}
      onJump={map.onJump}
      onSelectNode={map.onSelectNode}
      revision={map.revision}
    />
  )
}
