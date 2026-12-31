import { useTranslation } from 'react-i18next'
import { IS_LOCAL_AUTH_MODE } from '@/contexts/AuthContext'
import { useWorkspaceNavigation } from '@/contexts/WorkspaceExitContext'
import { settingsSectionUrl } from '@/pages/Settings/settingsRouting'
import { focusRing } from '@/components/ui/controls'
import { cn } from '@/lib/utils'

interface ModelSetupLinkProps {
  /** Settings item fragment inside Models, such as `mineru`. */
  item?: string
  /** Visible text replacing the default link label. */
  label?: string
  /** Close the surrounding dialog or popover before leaving. */
  onBeforeNavigate?: () => void
  className?: string
}

/** Text link to the model settings that saves any open workspace before leaving. */
export function ModelSetupLink({ item, label, onBeforeNavigate, className }: ModelSetupLinkProps): JSX.Element | null {
  const { t } = useTranslation()
  const { navigate } = useWorkspaceNavigation()
  // Hosted accounts cannot edit Endpoints or keys, so the settings link stays self-hosted only.
  if (!IS_LOCAL_AUTH_MODE) return null
  return (
    <button
      type="button"
      className={cn(
        'rounded-sm font-medium text-foreground underline underline-offset-2 decoration-foreground/30 transition-colors hover:decoration-foreground/60',
        focusRing,
        className,
      )}
      onClick={() => {
        onBeforeNavigate?.()
        navigate(settingsSectionUrl('models', item))
      }}
    >
      {label ?? t('Open model settings')}
    </button>
  )
}
