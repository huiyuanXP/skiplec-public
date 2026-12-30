import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelDefaultEntry } from '../services/api'

const authMode = vi.hoisted(() => ({ local: true }))

vi.mock('../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return authMode.local
  },
}))

import {
  agentProviderId,
  endpointIssue,
  hasAvailableModel,
  isAgentSource,
  retainedInvalidatedDefault,
} from './endpointState'

const ready = {
  configStatus: 'ready' as const,
  endpoints: [
    { endpoint_id: 'open', display_name: 'Open', enabled: true },
    { endpoint_id: 'closed', display_name: 'Closed', enabled: false },
  ],
}

function invalidated(overrides: Partial<NonNullable<ModelDefaultEntry['invalidated']>> = {}): ModelDefaultEntry {
  return {
    profile_id: null,
    profile_name: null,
    endpoint_id: 'open',
    model: 'fallback',
    source: 'fallback',
    invalidated: {
      profile_id: 'p1',
      profile_name: 'Codex Fast',
      endpoint_id: 'agent:codex',
      model: 'gpt-5-codex',
      reason: 'provider_unavailable',
      ...overrides,
    },
  }
}

beforeEach(() => {
  authMode.local = true
})

describe('agent sources', () => {
  it('recognizes only the agent: prefix and extracts the provider id', () => {
    expect(isAgentSource('agent:codex')).toBe(true)
    expect(isAgentSource('codex')).toBe(false)
    expect(isAgentSource('')).toBe(false)
    expect(isAgentSource(undefined)).toBe(false)
    expect(agentProviderId('agent:acp/custom')).toBe('acp/custom')
  })
})

describe('endpointIssue', () => {
  it('returns null for an agent source while endpoint configuration loads or fails', () => {
    expect(endpointIssue({ configStatus: 'loading', endpoints: [] }, 'agent:codex')).toBeNull()
    expect(endpointIssue({ configStatus: 'failed', endpoints: [] }, 'agent:codex')).toBeNull()
    expect(endpointIssue(undefined, 'agent:codex')).toBeNull()
  })

  it('still reports endpoint state for an endpoint source', () => {
    expect(endpointIssue({ configStatus: 'loading', endpoints: [] }, 'open')).toBe('Loading...')
    expect(endpointIssue({ configStatus: 'failed', endpoints: [] }, 'open')).toBe(
      'Failed to load endpoint configuration.',
    )
    expect(endpointIssue(ready, 'open')).toBeNull()
    expect(endpointIssue(ready, 'closed')).toBe('Endpoint disabled')
    expect(endpointIssue(ready, 'gone')).toBe('Endpoint removed')
    expect(endpointIssue(ready, 'agent:codex')).toBeNull()
  })
})

describe('hasAvailableModel', () => {
  const agentDefault = (overrides: Partial<ModelDefaultEntry> = {}): ModelDefaultEntry => ({
    profile_id: 'p-codex',
    profile_name: 'Codex Fast',
    endpoint_id: 'agent:codex',
    model: 'gpt-5-codex',
    source: 'saved',
    invalidated: null,
    ...overrides,
  })

  it('accepts an enabled endpoint with a key and a selected model', () => {
    const endpoints = [
      { endpoint_id: 'off', enabled: false, api_key_configured: true, model_ids: ['m'] },
      { endpoint_id: 'nokey', api_key_configured: false, model_ids: ['m'] },
      { endpoint_id: 'nomodels', api_key_configured: true, model_ids: [] },
      { endpoint_id: 'ready', api_key_configured: true, model_ids: ['m'] },
    ]
    expect(hasAvailableModel(endpoints)).toBe(true)
  })

  it('treats an external Agent purpose default as a configured model without endpoints', () => {
    expect(hasAvailableModel([], { chat: agentDefault() })).toBe(true)
    expect(
      hasAvailableModel(undefined, {
        chat: agentDefault({
          endpoint_id: '',
          source: 'fallback',
          invalidated: {
            profile_id: 'p-codex',
            profile_name: 'Codex Fast',
            endpoint_id: 'agent:codex',
            model: 'gpt-5-codex',
            reason: 'provider_unavailable',
          },
        }),
      }),
    ).toBe(true)
  })

  it('reports no model when endpoints and non-agent defaults offer none', () => {
    expect(hasAvailableModel([], null)).toBe(false)
    expect(hasAvailableModel([{ endpoint_id: 'nokey', api_key_configured: false, model_ids: [] }])).toBe(false)
    expect(
      hasAvailableModel([], {
        chat: agentDefault({ endpoint_id: 'open' }),
      }),
    ).toBe(false)
  })

  it('ignores an external Agent default in the hosted edition', () => {
    authMode.local = false
    expect(hasAvailableModel([], { chat: agentDefault() })).toBe(false)
  })
})

describe('retainedInvalidatedDefault', () => {
  it('keeps a missing or disabled endpoint default selected', () => {
    expect(retainedInvalidatedDefault(invalidated({ endpoint_id: 'open', reason: 'endpoint_missing' }))).not.toBeNull()
    expect(retainedInvalidatedDefault(invalidated({ endpoint_id: 'open', reason: 'endpoint_disabled' }))).not.toBeNull()
    expect(retainedInvalidatedDefault({ ...invalidated(), invalidated: null })).toBeNull()
  })

  it('keeps an unavailable agent default selected in the self-hosted edition', () => {
    for (const reason of ['provider_unavailable', 'model_unavailable', 'provider_unsupported'] as const) {
      expect(retainedInvalidatedDefault(invalidated({ reason }))).toMatchObject({
        endpoint_id: 'agent:codex',
        model: 'gpt-5-codex',
        reason,
      })
    }
  })

  it('lets a hosted edition agent default fall back to the automatic choice', () => {
    authMode.local = false
    expect(retainedInvalidatedDefault(invalidated({ reason: 'provider_unavailable' }))).toBeNull()
    expect(retainedInvalidatedDefault(invalidated({ reason: 'endpoint_missing', endpoint_id: 'open' }))).not.toBeNull()
  })

  it('leaves a non-agent provider failure on the automatic choice in self-hosted mode', () => {
    authMode.local = true
    expect(retainedInvalidatedDefault(invalidated({ endpoint_id: 'open', reason: 'provider_unavailable' }))).toBeNull()
  })
})
