import { useAuth, IS_LOCAL_AUTH_MODE } from '../../contexts/AuthContext'
import { useEndpointConfig } from '../../contexts/EndpointConfigContext'
import { HostedModelCatalog } from './HostedModelCatalog'
import { EndpointSettings } from './EndpointSettings'

export function ModelsSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { isAdmin } = useAuth()
  const hostedEdition = !IS_LOCAL_AUTH_MODE
  const { endpoints, isLoading, modelsError, refreshEndpoints } = useEndpointConfig()

  if (hostedEdition && !isAdmin) {
    if (!active) return null
    return (
      <HostedModelCatalog
        endpoints={endpoints}
        isLoading={isLoading}
        modelsError={modelsError}
        onRetry={() => void refreshEndpoints()}
      />
    )
  }
  return <EndpointSettings active={active} hostedAdmin={hostedEdition && isAdmin} />
}
