import type { EndpointConfig, EndpointConfigUpsertRequest } from '../../services/api'

export type Driver = EndpointConfigUpsertRequest['driver']

/** The backend keeps at most this many model ids per endpoint. */
export const MAX_ENDPOINT_MODELS = 200
const MAX_MODEL_ID_LENGTH = 256

export interface EndpointFormState {
  presetId?: string
  endpoint_id: string
  display_name: string
  driver: Driver
  base_url: string
  models_url: string
  api_key: string
  /** Explicitly clear the stored key on save; a blank key field alone keeps it. */
  clearApiKey: boolean
  default_model: string
  model_ids: string[]
  max_output_tokens: string
}

export const emptyForm: EndpointFormState = {
  endpoint_id: '',
  display_name: '',
  driver: 'openai_chat',
  base_url: '',
  models_url: '',
  api_key: '',
  clearApiKey: false,
  default_model: '',
  model_ids: [],
  max_output_tokens: '',
}

export interface EndpointPreset {
  id: string
  label: string
  driver: Driver
  base_url: string
  /** Placeholder key for servers that ignore authentication but still expect one. */
  api_key?: string
}

export const ENDPOINT_PRESETS: readonly EndpointPreset[] = [
  { id: 'openai', label: 'OpenAI', driver: 'openai_chat', base_url: 'https://api.openai.com/v1' },
  { id: 'anthropic', label: 'Anthropic', driver: 'openai_chat', base_url: 'https://api.anthropic.com/v1' },
  {
    id: 'gemini',
    label: 'Gemini',
    driver: 'openai_chat',
    base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
  },
  { id: 'ollama', label: 'Ollama', driver: 'openai_chat', base_url: 'http://host.docker.internal:11434/v1', api_key: 'ollama' },
  { id: 'dmxapi', label: 'DMXAPI', driver: 'openai_chat', base_url: 'https://www.dmxapi.cn/v1' },
  { id: 'newapi', label: 'New API', driver: 'openai_chat', base_url: '' },
  { id: 'mistral', label: 'Mistral', driver: 'openai_chat', base_url: 'https://api.mistral.ai/v1' },
  { id: 'codex-proxy', label: 'Codex proxy', driver: 'openai_responses', base_url: 'http://host.docker.internal:8080/v1' },
  { id: 'whisper', label: 'Local Whisper server', driver: 'openai_chat', base_url: 'http://host.docker.internal:8000/v1' },
]

export function formFromEndpoint(endpoint: EndpointConfig): EndpointFormState {
  return {
    endpoint_id: endpoint.endpoint_id,
    display_name: endpoint.display_name,
    driver: endpoint.driver,
    base_url: endpoint.base_url,
    models_url: endpoint.models_url ?? '',
    api_key: '',
    clearApiKey: false,
    default_model: endpoint.default_model,
    model_ids: endpoint.model_ids,
    max_output_tokens:
      typeof endpoint.max_output_tokens === 'number' ? String(endpoint.max_output_tokens) : '',
  }
}

export function endpointFormChanged(form: EndpointFormState, initial: EndpointFormState): boolean {
  const keys = Object.keys(form) as (keyof EndpointFormState)[]
  return keys.some((key) => {
    if (key !== 'model_ids') return form[key] !== initial[key]
    return form.model_ids.length !== initial.model_ids.length ||
      form.model_ids.some((id, index) => id !== initial.model_ids[index])
  })
}

export function formFromPreset(preset: EndpointPreset | null, existingIds: string[]): EndpointFormState {
  const prefix = preset?.id ?? 'endpoint'
  let id: string
  do {
    const random = crypto.getRandomValues(new Uint32Array(1))[0]
    id = `${prefix}-${random.toString(16).padStart(8, '0')}`
  } while (existingIds.includes(id))
  return {
    ...emptyForm,
    presetId: preset?.id,
    endpoint_id: id,
    display_name: preset?.label ?? '',
    driver: preset?.driver ?? emptyForm.driver,
    base_url: preset?.base_url ?? '',
    api_key: preset?.api_key ?? '',
  }
}

export function toRequest(form: EndpointFormState, isActive: boolean): EndpointConfigUpsertRequest {
  const modelIds = form.model_ids.filter(Boolean)
  const defaultModel = modelIds.length && !modelIds.includes(form.default_model) ? modelIds[0] : form.default_model
  const maxOutputTokens = form.max_output_tokens.trim()
  return {
    endpoint_id: form.endpoint_id.trim(),
    display_name: form.display_name.trim(),
    driver: form.driver,
    base_url: form.base_url.trim(),
    models_url: form.models_url.trim(),
    api_key: form.clearApiKey ? '' : form.api_key.trim() || undefined,
    default_model: defaultModel,
    model_ids: modelIds,
    ...(maxOutputTokens ? { max_output_tokens: Number(maxOutputTokens) } : {}),
    is_active: isActive,
  }
}

/** The model selection with a default model that is always one of the selected ids. */
export function withModelIds(form: EndpointFormState, modelIds: string[]): EndpointFormState {
  return {
    ...form,
    model_ids: modelIds,
    default_model: modelIds.includes(form.default_model) ? form.default_model : (modelIds[0] ?? ''),
  }
}

export type AddModelError = 'empty' | 'too-long' | 'duplicate' | 'limit'

/** Append one manually typed model id; the list stays unique and within the backend limit. */
export function addModelId(
  modelIds: string[],
  raw: string,
): { modelIds: string[]; error: AddModelError | null } {
  const modelId = raw.trim()
  if (!modelId) return { modelIds, error: 'empty' }
  if (modelId.length > MAX_MODEL_ID_LENGTH) return { modelIds, error: 'too-long' }
  if (modelIds.includes(modelId)) return { modelIds, error: 'duplicate' }
  if (modelIds.length >= MAX_ENDPOINT_MODELS) return { modelIds, error: 'limit' }
  return { modelIds: [...modelIds, modelId], error: null }
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function needsKeyDecision(form: EndpointFormState, endpoint: EndpointConfig | null): boolean {
  if (!endpoint?.api_key_configured || form.clearApiKey || form.api_key.trim()) return false
  try {
    return new URL(endpoint.base_url).origin !== new URL(form.base_url).origin
  } catch {
    return true
  }
}

export function validateForm(form: EndpointFormState, hostedAdmin: boolean): string | null {
  const baseUrl = form.base_url.trim()
  if (!baseUrl && !hostedAdmin) return 'Base URL is required.'
  if (baseUrl && !isHttpUrl(baseUrl)) return 'Base URL must use http:// or https://.'
  const modelsUrl = form.models_url.trim()
  if (modelsUrl && !isHttpUrl(modelsUrl)) return 'Models endpoint must use http:// or https://.'
  const maxOutputTokens = form.max_output_tokens.trim()
  if (maxOutputTokens) {
    const parsed = Number(maxOutputTokens)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1_000_000) {
      return 'Max output tokens must be an integer between 1 and 1000000.'
    }
  }
  if (!form.display_name.trim()) return 'Display name cannot be empty.'
  return null
}

/** `••••abcd` for a stored key, from the last characters the backend reports. */
export function maskedKey(hint: string | undefined): string {
  return hint ? `••••${hint}` : '••••'
}
