export * from './client.ts'
export { OperationError } from '@skiplec/client'
export type { Context } from '@deepseek-ai/cordis'
export { registerWorkbenchPanel, registerPaperPanel } from '@/platform/workbenchPanels'
export type { PanelContribution, PanelLayoutMeta, PanelSlot } from '@/platform/workbenchPanels'
export { registerSlotContribution } from '@/platform/register'
export { registerMessages } from '@/platform/pluginMessages'
export { registerPurpose } from '@/platform/purposes'
export type { PurposeContribution } from '@/platform/purposes'
export { registerSettingsItem } from '@/platform/settingsItems'
export type { SettingsItemContribution } from '@/platform/settingsItems'
export { lazyComponent } from '@/platform/lazyComponent'
export type { LazyComponentOptions } from '@/platform/lazyComponent'
export type * from '@/platform/slots'

import type { PluginClient } from './client.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    skiplec: PluginClient
  }
}
