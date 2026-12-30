import { coreCatalogPlugin, rootHooksPlugin } from './plugins/catalogs'
import { corePanelPlugins } from './plugins/corePanels'
import { paperPanelsPlugin } from './plugins/paperPanels'
import { noteSlotsPlugin } from './plugins/noteSlots'
import { routesPlugin } from './routes'
import { settingsSectionsPlugin } from './plugins/settingsSections'

/** Core client plugins that always load; optional plugins live under plugins/<id>/client.tsx. */
export const coreFeaturePlugins = [
  ...corePanelPlugins,
  paperPanelsPlugin,
  noteSlotsPlugin,
  settingsSectionsPlugin,
  routesPlugin,
]

export { coreCatalogPlugin, rootHooksPlugin }
