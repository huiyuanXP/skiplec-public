import type { ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { Catalog, CatalogSnapshot } from './catalog'
import type { SlotRender } from './slots'
import type { PanelCatalogSnapshot } from './workbenchPanels'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'

export interface RouteRenderContext {
  renderSlot?: SlotRender
  useWorkbenchPanels?: SnapshotSelectorHook<PanelCatalogSnapshot>
  usePaperPanels?: SnapshotSelectorHook<PanelCatalogSnapshot<'paper.panel'>>
}

export interface RouteContribution {
  id: string
  path: string
  guard: 'public' | 'auth' | 'admin'
  layout: 'none' | 'app'
  render: (ctx: RouteRenderContext) => ReactNode
}

export type RouteCatalogSnapshot = CatalogSnapshot<RouteContribution>

declare module '@deepseek-ai/cordis' {
  interface Context {
    routeCatalog: Catalog<RouteContribution>
  }
}

export function registerRoute(ctx: Context, route: RouteContribution): void {
  ctx.effect(() => ctx.routeCatalog.add(route), `route:${route.id}`)
}
