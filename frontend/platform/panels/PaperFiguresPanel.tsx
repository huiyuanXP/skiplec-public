import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { PaperReaderLensPanel } from '../../pages/PaperReader/PaperReaderLensPanel'

export default function PaperFiguresPanel(props: PropsRuntime<'paper.panel'>) {
  return <PaperReaderLensPanel {...props.lens} view="figures" />
}
