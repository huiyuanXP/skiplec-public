import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { PaperReaderLibrary } from '../../pages/PaperReader/PaperReaderLibrary'

export default function PaperFilesPanel(props: PropsRuntime<'paper.panel'>) {
  return <PaperReaderLibrary {...props.library} />
}
