import type { RefObject } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { KnowledgeLayer } from '../../pages/HtmlNotes/KnowledgeLayer'

export default function KnowledgeDecoration(props: PropsRuntime<'note.decoration'>) {
  if (props.surface !== 'edit' && props.surface !== 'read') return null
  return (
    <KnowledgeLayer
      scrollerRef={props.scrollerRef as RefObject<HTMLElement>}
      rootRef={props.surface === 'read' ? (props.rootRef as RefObject<HTMLElement>) : undefined}
      taskId={props.taskId}
      noteVersion={props.noteVersion}
      saveNote={props.saveNote}
      editable={props.editable}
      renderSlot={props.renderSlot}
      openPanel={props.openPanel}
      isPanelVisible={props.isPanelVisible}
      setUrlNode={props.setUrlNode}
      mobilePanel={props.mobilePanel}
      addTerm={props.addTerm}
      onAddClose={props.onAddClose}
    />
  )
}
