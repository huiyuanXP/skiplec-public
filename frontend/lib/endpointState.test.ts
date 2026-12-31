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
  isAgentSource,
  retainedInvalidatedDefault,
} from './endpointState'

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

  it('keeps an endpoint default selected after its model is deselected in the self-hosted edition', () => {
    const entry = invalidated({ endpoint_id: 'open', reason: 'model_unavailable' })
    expect(retainedInvalidatedDefault(entry)).not.toBeNull()
    authMode.local = false
    expect(retainedInvalidatedDefault(entry)).toBeNull()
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
