import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { controlButton, controlDangerButton, controlField, controlPrimaryButton } from '@/components/ui/controls'
import { useEndpointConfig } from '@/contexts/EndpointConfigContext'
import { useOptionalModelDefaults } from '@/contexts/ModelDefaultsContext'
import { useProfiles } from '@/contexts/ProfilesContext'
import { useTrashUndo } from '@/hooks/useTrashUndo'
import { isEndpointEnabled } from '@/lib/endpointState'
import { explainError } from '@/lib/providerErrors'
import { usePurposeSnapshot } from '@/platform/purposeContext'
import { purposeLabel } from '@/platform/purposes'
import type { EndpointConfig } from '@/services/api'

interface EndpointActionDialogProps {
  endpoint: EndpointConfig
  action: 'delete' | 'disable'
  onClose: () => void
  onSuccess: () => void
  onRestored: () => void
}

export function EndpointActionDialog({
  endpoint,
  action,
  onClose,
  onSuccess,
  onRestored,
}: EndpointActionDialogProps): JSX.Element {
  const { t } = useTranslation()
  const { endpoints, deleteEndpoint, setEndpointEnabled, setEndpoint, refreshEndpoints } = useEndpointConfig()
  const showUndo = useTrashUndo()
  const profiles = useProfiles()
  const defaults = useOptionalModelDefaults()
  const purposes = usePurposeSnapshot().items
  const id = endpoint.endpoint_id
  const deleting = action === 'delete'
  const candidates = endpoints.filter((item) => item.endpoint_id !== id)
  const preferred = candidates.find((item) => isEndpointEnabled(item) && item.api_key_configured && item.model_ids.length)
  const [choice, setChoice] = useState((preferred ?? candidates[0])?.endpoint_id)
  const successor = endpoint.is_active ? candidates.find((item) => item.endpoint_id === choice) : undefined
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const affectedProfiles = profiles.profiles.filter((profile) => profile.endpoint_id === id)
  const affectedPurposes = Object.entries(defaults?.defaults ?? {})
    .filter(([, entry]) => {
      // Automatic choices follow the new default. Only explicit references need repair.
      const saved = entry.invalidated ?? (entry.source === 'saved' ? entry : null)
      return saved?.endpoint_id === id
    })
    .map(([key]) => purposeLabel(purposes.find((purpose) => purpose.id === key), key, t))
  const loading = profiles.loading || defaults?.loading
  const successorNotes = successor ? [
    successor.endpoint_id,
    !isEndpointEnabled(successor) && t('Will be enabled'),
    !successor.api_key_configured && t('Missing key'),
    !successor.model_ids.length && t('No models selected'),
  ].filter(Boolean) : []
  const incomplete = profiles.error || !defaults?.defaults

  async function confirm(): Promise<void> {
    if (busy || (endpoint.is_active && !successor)) return
    setBusy(true)
    setError(null)
    try {
      if (deleting) {
        await deleteEndpoint(id, successor?.endpoint_id)
        showUndo('endpoint', id, endpoint.display_name, async () => {
          await refreshEndpoints()
          if (endpoint.is_active) await setEndpoint(id)
          onRestored()
        })
      } else {
        await setEndpointEnabled(id, false, successor?.endpoint_id)
      }
      onSuccess()
    } catch (cause) {
      setError(explainError(cause, t) || t(deleting ? 'Failed to delete endpoint.' : 'Failed to update the endpoint.'))
      setBusy(false)
    }
  }

  return (
    <ModalFrame
      title={deleting ? t('Delete endpoint') : t('Disable endpoint')}
      onClose={onClose}
      busy={busy}
      className="min-w-0"
      footer={
        <>
          <button type="button" className={controlButton} disabled={busy} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className={deleting ? controlDangerButton : controlPrimaryButton}
            disabled={busy || loading || (endpoint.is_active && !successor)}
            onClick={() => void confirm()}
          >
            {deleting ? t('Delete') : t('Disable')}
          </button>
        </>
      }
    >
      <div className="grid min-w-0 gap-row text-sm [overflow-wrap:anywhere]">
        <p>
          {deleting
            ? t('Move {{name}} and its saved key to Trash?', { name: endpoint.display_name })
            : t('Disable {{name}}?', { name: endpoint.display_name })}
        </p>
        {endpoint.is_active && (
          candidates.length ? (
            <div className="grid min-w-0 gap-tight">
              <label className="grid min-w-0 gap-tight">
                {t('New default endpoint')}
                <select
                  className={`${controlField} h-9`}
                  value={successor?.endpoint_id ?? ''}
                  disabled={busy}
                  onChange={(event) => setChoice(event.target.value)}
                >
                  {!successor && <option value="">{t('Select an Endpoint')}</option>}
                  {candidates.map((item) => (
                    <option key={item.endpoint_id} value={item.endpoint_id}>
                      {isEndpointEnabled(item)
                        ? item.display_name
                        : t('{{name}} (will be enabled)', { name: item.display_name })}
                    </option>
                  ))}
                </select>
              </label>
              <p role="status" className="text-muted-foreground empty:hidden">
                {successorNotes.join(' · ')}
              </p>
            </div>
          ) : (
            <p role="alert">{t('Add another endpoint before disabling the default.')}</p>
          )
        )}
        {loading ? (
          <p role="status">{t('Loading affected profiles and defaults…')}</p>
        ) : (
          <>
            {incomplete && <p role="alert">{t('Some references could not be loaded. You can still continue.')}</p>}
            <dl className="grid gap-row" aria-live="polite">
              {!profiles.error && (
                <div>
                  <dt className="font-medium">{t('Affected profiles')}</dt>
                  <dd>{affectedProfiles.map((profile) => profile.name).join(', ') || t('None')}</dd>
                </div>
              )}
              {defaults?.defaults && (
                <div>
                  <dt className="font-medium">{t('Affected model defaults')}</dt>
                  <dd>{affectedPurposes.join(', ') || t('None')}</dd>
                </div>
              )}
            </dl>
          </>
        )}
        {busy && <p role="status">{t('Saving...')}</p>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </div>
    </ModalFrame>
  )
}
