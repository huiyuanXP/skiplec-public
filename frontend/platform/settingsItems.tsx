import type { ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { useTranslation } from 'react-i18next'
import { PageSection } from '@/components/ui/PageSection'
import { registerSlotContribution } from './register'
import { assertSettingsId, type SettingsItemMeta } from './settingsCatalog'

export type SettingsItemContribution = SettingsItemMeta & {
  component: ComponentType<{ active?: boolean }>
} & (
  | { labelKey: string; descriptionKey: string; ownHeading?: never }
  | { ownHeading: true; labelKey?: never; descriptionKey?: never }
)

/** Register a settings item into a group slot entry; the wrapper keeps the item mounted and hidden while its group is inactive. */
export function registerSettingsItem(ctx: Context, contribution: SettingsItemContribution): void {
  assertSettingsId(contribution.id, 'Settings item id')
  assertSettingsId(contribution.groupId, 'Settings group id')
  const Content = contribution.component
  const meta: SettingsItemMeta = {
    id: contribution.id,
    groupId: contribution.groupId,
    order: contribution.order,
  }
  function SettingsItemSlot(props: PropsRuntime<'settings.item'>) {
    const { t } = useTranslation()
    if (props.groupId !== contribution.groupId) return null
    const active = props.activeId === contribution.groupId
    const content = <Content active={active} />
    return (
      <div hidden={!active} className={active ? 'contents' : undefined}>
        {contribution.ownHeading ? content : (
          <PageSection title={t(contribution.labelKey)} note={t(contribution.descriptionKey)}>
            {content}
          </PageSection>
        )}
      </div>
    )
  }
  registerSlotContribution(
    ctx,
    'settings.item',
    { id: contribution.id, order: contribution.order, meta },
    SettingsItemSlot as never,
  )
}
