import type { Context } from '@deepseek-ai/cordis'
import { useEffect, useState, type ComponentType } from 'react'
import { ProfilesProvider } from '../../contexts/ProfilesContext'
import { lazyComponent } from '../lazyComponent'
import { assertSettingsId, CORE_SETTINGS_ITEMS, CORE_SETTINGS_SECTIONS, type SettingsSectionMeta } from '../settingsCatalog'
import { registerSettingsItem } from '../settingsItems'
import { pluginStore } from '../optionalPlugins'
import { registerSlotContribution } from '../register'
import type { SettingsSectionOwner } from '../slots'

type GroupProps = { groupId: string; activeId: string; items: SettingsSectionOwner['items']; renderSlot?: SettingsSectionOwner['renderSlot'] }

const SettingsGroup = lazyComponent<GroupProps>(
  () => import('../../pages/Settings/SettingsSections').then((m) => ({ default: m.SettingsGroup })),
  { inline: true, fallback: null },
)

const ITEM_COMPONENTS: Record<string, ComponentType<{ active?: boolean }>> = {
  profile: lazyComponent(() => import('../../pages/Settings/ProfileCard').then((m) => ({ default: m.ProfileCard }))),
  'account-data': lazyComponent(() =>
    import('../../pages/Settings/ExportDataSettings').then((m) => ({ default: m.ExportDataSettings })),
  ),
  'delete-account': lazyComponent(() =>
    import('../../pages/Settings/DeleteAccountSettings').then((m) => ({ default: m.DeleteAccountSettings })),
  ),
  endpoints: lazyComponent(() => import('../../pages/Settings/ModelsSettings').then((m) => ({ default: m.ModelsSettings }))),
  transcription: lazyComponent(() =>
    import('../../pages/Settings/TranscriptionSettings').then((m) => ({ default: m.TranscriptionSettings })),
  ),
  mineru: lazyComponent(() => import('../../pages/Settings/MinerUSettings').then((m) => ({ default: m.MinerUSettings }))),
  providers: lazyComponent(() =>
    import('../../pages/Settings/AgentProvidersSettings').then((m) => ({ default: m.AgentProvidersSettings })),
  ),
  profiles: lazyComponent(() =>
    import('../../pages/Settings/ProfilesSettings').then((m) => ({ default: m.ProfilesSettings })),
  ),
  defaults: lazyComponent(() =>
    import('../../pages/Settings/DefaultModelsSettings').then((m) => ({ default: m.DefaultModelsSettings })),
  ),
  toolbars: lazyComponent(() =>
    import('../../pages/Settings/ToolbarSettings').then((m) => ({ default: m.ToolbarSettings })),
  ),
  translation: lazyComponent(() =>
    import('../../pages/Settings/TranslationSettings').then((m) => ({ default: m.TranslationSettings })),
  ),
  'font-size': lazyComponent(() =>
    import('../../pages/Settings/ReadingFontSizeSettings').then((m) => ({ default: m.ReadingFontSizeSettings })),
  ),
  'chat-instruction': lazyComponent(() =>
    import('../../pages/Settings/ChatInstructionSettings').then((m) => ({ default: m.ChatInstructionSettings })),
  ),
  'suggested-prompts': lazyComponent(() =>
    import('../../pages/Settings/SuggestedPromptsSettings').then((m) => ({
      default: m.SuggestedPromptsSettings,
    })),
  ),
  'access-tokens': lazyComponent(() =>
    import('../../pages/Settings/AccessTokensSettings').then((m) => ({ default: m.AccessTokensSettings })),
  ),
  'agent-proposals': lazyComponent(() =>
    import('../../components/AgentProposals/AgentProposalsSettings').then((m) => ({
      default: m.AgentProposalsSettings,
    })),
  ),
  shares: lazyComponent(() => import('../../pages/Settings/SharesSettings').then((m) => ({ default: m.SharesSettings }))),
  plugins: lazyComponent(() => import('../../pages/Settings/PluginsSettings').then((m) => ({ default: m.PluginsSettings }))),
}

const UNINSTALLED_PLUGINS_COMPONENT = lazyComponent<{ active?: boolean }>(() =>
  import('../../pages/Settings/UninstalledPluginsSettings').then((m) => ({ default: m.UninstalledPluginsSettings })),
)

function settingsSectionSlot(id: string) {
  return function SettingsSectionSlot(props: SettingsSectionOwner) {
    const active = props.activeId === id
    const [mounted, setMounted] = useState(active)
    useEffect(() => {
      if (active) setMounted(true)
    }, [active])
    if (!mounted) return null
    const group = (
      <SettingsGroup groupId={id} activeId={props.activeId} items={props.items} renderSlot={props.renderSlot} />
    )
    return id === 'models' ? <ProfilesProvider>{group}</ProfilesProvider> : group
  }
}

export interface SettingsSectionContribution {
  id: string
  labelKey: string
  order: number
  component: unknown
}

export function registerSettingsSection(ctx: Context, contribution: SettingsSectionContribution): void {
  assertSettingsId(contribution.id, 'Settings section id')
  const meta: SettingsSectionMeta = {
    id: contribution.id,
    labelKey: contribution.labelKey,
    order: contribution.order,
  }
  registerSlotContribution(
    ctx,
    'settings.section',
    { id: contribution.id, order: contribution.order, label: contribution.labelKey, meta },
    contribution.component as never,
  )
}

export const settingsSectionsPlugin = {
  name: 'skiplec-settings-sections',
  inject: ['slots'],
  apply(ctx: Context) {
    for (const section of CORE_SETTINGS_SECTIONS) {
      registerSettingsSection(ctx, {
        ...section,
        component: settingsSectionSlot(section.id),
      })
    }
    for (const item of CORE_SETTINGS_ITEMS) {
      const component = ITEM_COMPONENTS[item.id]
      if (!component) throw new Error(`Missing settings item component for "${item.id}"`)
      registerSettingsItem(ctx, { ...item, component, ownHeading: true })
    }
    registerPluginContentItem(ctx)
  },
}

/** Show the leftover-content module only while some uninstalled plugin still holds documents. */
function registerPluginContentItem(ctx: Context): void {
  let contentFiber: ReturnType<Context['plugin']> | null = null
  const sync = () => {
    const hasContent = pluginStore.getSnapshot().uninstalled.length > 0
    if (hasContent && !contentFiber) {
      contentFiber = ctx.plugin({
        name: 'skiplec-plugin-content-settings',
        inject: ['slots'],
        apply(child: Context) {
          registerSettingsItem(child, {
            id: 'plugin-content',
            groupId: 'plugins',
            order: 10,
            ownHeading: true,
            component: UNINSTALLED_PLUGINS_COMPONENT,
          })
        },
      })
    } else if (!hasContent && contentFiber) {
      void contentFiber.dispose()
      contentFiber = null
    }
  }
  sync()
  ctx.effect(() => {
    const unsubscribe = pluginStore.subscribe(sync)
    return () => {
      unsubscribe()
      void contentFiber?.dispose()
      contentFiber = null
    }
  }, 'skiplec-plugin-content-settings')
}
