import {
  lazyComponent,
  registerMessages,
  registerWorkbenchPanel,
  type Context,
  type PluginClient,
  type WorkbenchPanelOwner,
} from '@skiplec/plugin'
import { ListChecks } from 'lucide-react'
import { messages } from './messages'

export const name = 'skiplec-example'
export const inject = ['slots']

type ExamplePanelProps = WorkbenchPanelOwner & { skiplec: PluginClient }

const LazyExamplePanel = lazyComponent<ExamplePanelProps>(() =>
  import('./ExamplePanel').then((module) => ({ default: module.ExamplePanel })),
)

export function apply(ctx: Context): void {
  registerMessages(ctx, messages)
  registerWorkbenchPanel(ctx, {
    id: 'example',
    labelKey: 'Example plugin',
    icon: ListChecks,
    defaultSlot: 'right',
    order: 2,
    disabled: (owner) => !owner.note.taskId,
    disabledReason: (owner) => owner.t('Open a note to use the example plugin'),
    component: LazyExamplePanel as never,
    inject: () => ({ skiplec: ctx.skiplec }),
  })
}
