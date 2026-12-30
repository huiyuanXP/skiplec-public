import type { RefObject } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { QuickCheckLayer } from '../../components/QuickCheck/QuickCheckLayer'

/** Quick Check belongs to the reader's own Markdown notes, on the editor and reading surfaces. */
export default function QuickCheckDecoration(props: PropsRuntime<'note.decoration'>) {
  if ((props.surface !== 'edit' && props.surface !== 'read') || !props.taskId) return null
  return <QuickCheckLayer taskId={props.taskId} scrollerRef={props.scrollerRef as RefObject<HTMLElement>} />
}
