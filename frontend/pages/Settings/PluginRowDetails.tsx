import { useTranslation } from 'react-i18next'
import type { PluginView } from '@/services/api/pluginsApi'
import { describePermissions } from './pluginPermissions'

/** The expanded details of one plugin row: version, readable permissions and agent tools. */
export function PluginRowDetails({ plugin }: { plugin: PluginView }): JSX.Element {
  const { t } = useTranslation()
  const permissions = describePermissions(plugin.permissions, t)

  return (
    <div className="grid gap-3">
      <div className="grid justify-items-start gap-1">
        <span className="text-xs text-muted-foreground">{t('Version')}</span>
        <span className="text-sm [overflow-wrap:anywhere]">{plugin.version}</span>
      </div>
      <div className="grid justify-items-start gap-1">
        <span className="text-xs text-muted-foreground">{t('Can use')}</span>
        {permissions.length === 0 ? (
          <p className="text-sm">{t('Only uses the interface and asks for no permissions')}</p>
        ) : (
          <ul className="flex flex-col gap-0.5 text-sm">
            {permissions.map((permission) => (
              <li key={permission}>{permission}</li>
            ))}
          </ul>
        )}
      </div>
      {plugin.operations.length > 0 && (
        <div className="grid justify-items-start gap-1">
          <span className="text-xs text-muted-foreground">{t('Tools provided to agents')}</span>
          <div className="flex flex-wrap gap-1.5">
            {plugin.operations.map((operation) => (
              <span
                key={operation}
                className="rounded-sm bg-foreground/[0.06] px-1.5 py-0.5 font-mono text-[13px] [overflow-wrap:anywhere]"
              >
                {operation}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
