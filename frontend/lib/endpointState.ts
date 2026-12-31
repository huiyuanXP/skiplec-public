import { IS_LOCAL_AUTH_MODE } from '../contexts/AuthContext'
import type { ProviderErrorTranslate } from './providerErrors'
import type { EndpointConfig, ModelDefaultEntry } from '../services/api'

const AGENT_SOURCE_PREFIX = 'agent:'

/** External Agent sources are `agent:<provider_id>` and stay independent of Endpoint configuration. */
export function isAgentSource(id?: string | null): id is string {
  return Boolean(id?.startsWith(AGENT_SOURCE_PREFIX))
}

/** The Provider id of an `agent:<provider_id>` source. */
export function agentProviderId(source: string): string {
  return source.slice(AGENT_SOURCE_PREFIX.length)
}

/** The `agent:<provider_id>` source id for an external Agent Provider. */
export function agentSource(providerId: string): string {
  return `${AGENT_SOURCE_PREFIX}${providerId}`
}

/** Result of the latest connection test of an endpoint in this session; endpoints never tested have no entry. */
export interface EndpointTestStatus {
  state: 'ok' | 'error'
  latencyMs: number | null
  message: string
}

/** An endpoint without an explicit flag is enabled. */
export function isEndpointEnabled(endpoint: EndpointConfig): boolean {
  return endpoint.enabled !== false
}

/** A saved default that stays selected after invalidation, until the reader chooses a replacement. */
export function retainedInvalidatedDefault(entry?: ModelDefaultEntry | null) {
  const saved = entry?.invalidated
  if (!saved) return null
  if (saved.reason === 'endpoint_missing' || saved.reason === 'endpoint_disabled') return saved
  // The self-hosted server refuses these too, so the work never moves to a model the user did not choose.
  if (IS_LOCAL_AUTH_MODE && (isAgentSource(saved.endpoint_id) || saved.reason === 'model_unavailable')) return saved
  return null
}

const INVALID_REASON_KEYS: Record<string, string> = {
  provider_unsupported: 'This Provider does not support this purpose',
  provider_unavailable: 'Provider unavailable',
  endpoint_missing: 'Endpoint removed',
  endpoint_disabled: 'Endpoint disabled',
  model_unavailable: 'Model unavailable',
}

export function invalidatedDefaultNotice(
  entry: ModelDefaultEntry | undefined,
  t: ProviderErrorTranslate,
  fallbackName?: string,
): string | null {
  const saved = entry?.invalidated
  if (!saved) return null
  return t(
    retainedInvalidatedDefault(entry)
      ? 'Saved default {{profile}} / {{model}} is unavailable ({{reason}}). Choose another model.'
      : 'Saved default {{profile}} / {{model}} is unavailable ({{reason}}). Using the automatic default.',
    {
      profile: saved.profile_name || fallbackName,
      model: saved.model,
      reason: t(INVALID_REASON_KEYS[saved.reason] ?? saved.reason),
    },
  )
}

/** Changes whenever the endpoints or models a user can pick change. */
export function endpointSignature(endpoints: EndpointConfig[] | undefined): string {
  return (endpoints ?? [])
    .map(
      (endpoint) =>
        `${endpoint.endpoint_id}:${endpoint.enabled !== false}:${endpoint.is_active}:${endpoint.api_key_configured}:${endpoint.model_ids.join(',')}`,
    )
    .sort()
    .join('|')
}
