import type { ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime, SlotComponent, SlotMap, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SlotId } from '../components/Workbench/workbenchLayout'

export type PanelSlot = 'workbench.panel' | 'paper.panel'

export interface PanelLayoutMeta {
  id: string
  defaultSlot: SlotId
  order: number
  /** Higher wins when a slot picks its default panel (Vibe Study over Chat on the right). */
  priority?: number
  placeholder?: boolean
  minSplitExtent?: number
  shrinkOrder?: number
  widthShare?: number
  widthRange?: { min: number; max: number }
  /** Height in px the top slot opens at while the user has not resized it. */
  defaultHeight?: number
  urlPanel?: boolean
  urlOrder?: number
}

export interface PanelContribution<K extends PanelSlot = 'workbench.panel'> extends PanelLayoutMeta {
  labelKey: string
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>
  keepAlive?: boolean
  /** The panel renders its own `PanelHeader`; Workbench adds no automatic title row. */
  ownHeader?: boolean
  disabled?: (owner: SlotMap[K]['owner']) => boolean
  disabledReason?: (owner: SlotMap[K]['owner']) => string | undefined
  component: SlotComponent<PropsRuntime<K>>
  /** Registration-private props for the component (data and callbacks from the plugin). */
  inject?: () => object
}

export interface PanelCatalogSnapshot<K extends PanelSlot = 'workbench.panel'> {
  readonly panels: readonly PanelContribution<K>[]
}

const EMPTY_PANEL_CATALOG = { panels: [] } as const

export function useEmptyPanelCatalog<K extends PanelSlot, S>(selector: (snapshot: PanelCatalogSnapshot<K>) => S): S {
  return selector(EMPTY_PANEL_CATALOG)
}

/** Read panel contributions from the slot entries that own them. */
export function panelCatalogFromEntries<K extends PanelSlot = 'workbench.panel'>(
  entries: readonly StoredEntry[],
): PanelCatalogSnapshot<K> {
  const panels = entries.flatMap((entry) => {
    const meta = entry.options.meta as PanelContribution<K> | undefined
    return meta && typeof meta.id === 'string' ? [meta] : []
  })
  return { panels }
}

/** Register a panel's layout metadata and slot component together under the caller plugin's effect lifetime. */
function registerPanel<K extends PanelSlot>(ctx: Context, name: K, contribution: PanelContribution<K>): void {
  ctx.slots.inject(name, () =>
    ctx.slots.register(
      {
        name,
        id: contribution.id,
        order: contribution.order,
        label: contribution.labelKey,
        meta: contribution,
        ...(contribution.inject ? { inject: contribution.inject } : {}),
      } as never,
      contribution.component as never,
    ),
  )
}

export function registerWorkbenchPanel(ctx: Context, contribution: PanelContribution): void {
  registerPanel(ctx, 'workbench.panel', contribution)
}

export function registerPaperPanel(ctx: Context, contribution: PanelContribution<'paper.panel'>): void {
  registerPanel(ctx, 'paper.panel', contribution)
}

/** Panels of one slot in icon order. */
export function panelsInSlot<K extends PanelSlot>(
  panels: readonly PanelContribution<K>[],
  slot: SlotId,
): PanelContribution<K>[] {
  return panels.filter((panel) => panel.defaultSlot === slot).sort((a, b) => a.order - b.order)
}

/** URL-addressable panels in takeover order for `panel=`. */
export function urlPanelsOf<K extends PanelSlot>(panels: readonly PanelContribution<K>[]): PanelContribution<K>[] {
  return panels
    .filter((panel) => panel.urlPanel)
    .sort((a, b) => (a.urlOrder ?? 0) - (b.urlOrder ?? 0))
}

export function panelLayoutMeta(panels: readonly PanelLayoutMeta[]): PanelLayoutMeta[] {
  return panels.map((panel) => ({
    id: panel.id,
    defaultSlot: panel.defaultSlot,
    order: panel.order,
    ...(panel.priority === undefined ? {} : { priority: panel.priority }),
    ...(panel.placeholder === undefined ? {} : { placeholder: panel.placeholder }),
    ...(panel.minSplitExtent === undefined ? {} : { minSplitExtent: panel.minSplitExtent }),
    ...(panel.shrinkOrder === undefined ? {} : { shrinkOrder: panel.shrinkOrder }),
    ...(panel.widthShare === undefined ? {} : { widthShare: panel.widthShare }),
    ...(panel.widthRange === undefined ? {} : { widthRange: panel.widthRange }),
    ...(panel.defaultHeight === undefined ? {} : { defaultHeight: panel.defaultHeight }),
    ...(panel.urlPanel === undefined ? {} : { urlPanel: panel.urlPanel }),
    ...(panel.urlOrder === undefined ? {} : { urlOrder: panel.urlOrder }),
  }))
}
