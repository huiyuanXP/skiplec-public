import type { EndpointConfig } from '../../services/api'

export type TranscriptionModelSource = Pick<EndpointConfig, 'base_url' | 'model_ids'>

const ENDPOINT_TRANSCRIPTION_MODELS: readonly {
  hosts: readonly string[]
  models: readonly string[]
}[] = [
  { hosts: ['openrouter.ai'], models: ['openai/whisper-large-v3-turbo', 'openai/whisper-1'] },
  { hosts: ['api.openai.com'], models: ['whisper-1', 'gpt-4o-transcribe'] },
  { hosts: ['api.groq.com'], models: ['whisper-large-v3-turbo'] },
  { hosts: ['mistral.ai'], models: ['voxtral-mini-latest'] },
]

const TRANSCRIPTION_MODEL_KEYWORDS = [
  'whisper',
  'transcribe',
  'voxtral',
  'asr',
  'stt',
  'parakeet',
  'sensevoice',
]

function hostnameOf(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return null
  }
}

function hostMatches(host: string, pattern: string): boolean {
  return host === pattern || host.endsWith(`.${pattern}`)
}

export function transcriptionModelSuggestions(
  endpoint: TranscriptionModelSource | null | undefined,
): string[] {
  if (!endpoint) return []
  const host = hostnameOf(endpoint.base_url)
  const suggestions: string[] = []
  const seen = new Set<string>()
  function add(model: string): void {
    if (!model || seen.has(model)) return
    seen.add(model)
    suggestions.push(model)
  }

  if (host) {
    for (const entry of ENDPOINT_TRANSCRIPTION_MODELS) {
      if (entry.hosts.some((pattern) => hostMatches(host, pattern))) {
        for (const model of entry.models) add(model)
      }
    }
  }
  for (const id of endpoint.model_ids) {
    const trimmed = id.trim()
    if (!trimmed) continue
    const lower = trimmed.toLowerCase()
    if (TRANSCRIPTION_MODEL_KEYWORDS.some((keyword) => lower.includes(keyword))) add(trimmed)
  }
  return suggestions
}

export function modelAfterEndpointChange(
  previousSuggestions: readonly string[],
  nextSuggestions: readonly string[],
  currentModel: string,
): string {
  const model = currentModel.trim()
  if (!model || previousSuggestions.includes(model)) return nextSuggestions[0] ?? ''
  return currentModel
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  if (parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false
  const [a, b] = parts.map(Number)
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  )
}

function isPrivateIpv6(host: string): boolean {
  if (!host.includes(':')) return false
  return (
    host === '::' ||
    host === '::1' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80')
  )
}

/** Mirrors the backend's private-address rule for keyless local connections. */
export function isPrivateAddress(baseUrl: string): boolean {
  const host = hostnameOf(baseUrl)
  if (!host) return false
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true
  }
  const bare = host.replace(/^\[|\]$/g, '')
  if (bare.includes(':')) return isPrivateIpv6(bare)
  if (isPrivateIpv4(bare)) return true
  return !bare.includes('.')
}

export function isLoopbackHost(baseUrl: string): boolean {
  const host = hostnameOf(baseUrl)
  return host === 'localhost' || host === '127.0.0.1'
}
