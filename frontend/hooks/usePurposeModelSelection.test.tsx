import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelDefaultEntry } from '../services/api'

const state = vi.hoisted(() => ({
  local: true,
  current: null as { defaults: Record<string, ModelDefaultEntry> | null; loading: boolean; error: string | null } | null,
}))

vi.mock('../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return state.local
  },
}))
vi.mock('../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => state.current,
}))

import { usePurposeModelSelection } from './usePurposeModelSelection'

const fallback = { model: 'endpoint-model', provider: 'endpoint-1' }

beforeEach(() => {
  state.local = true
  state.current = { defaults: null, loading: false, error: null }
})

describe('usePurposeModelSelection', () => {
  it('selects an external Agent default and its saved model', () => {
    state.current = {
      defaults: {
        chat: {
          profile_id: 'p-codex',
          profile_name: 'Codex Fast',
          endpoint_id: 'agent:codex',
          model: 'gpt-5-codex',
          source: 'saved',
          invalidated: null,
        },
      },
      loading: false,
      error: null,
    }
    const { result } = renderHook(() => usePurposeModelSelection('chat', fallback))
    expect(result.current.model).toBe('gpt-5-codex')
    expect(result.current.provider).toBe('agent:codex')
  })

  it('keeps an offline external Agent default selected in the self-hosted edition', () => {
    state.current = {
      defaults: {
        chat: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'endpoint-1',
          model: 'endpoint-model',
          source: 'fallback',
          invalidated: {
            profile_id: 'p-codex',
            profile_name: 'Codex Fast',
            endpoint_id: 'agent:codex',
            model: 'gpt-5-codex',
            reason: 'provider_unavailable',
          },
        },
      },
      loading: false,
      error: null,
    }
    const { result } = renderHook(() => usePurposeModelSelection('chat', fallback))
    expect(result.current.model).toBe('gpt-5-codex')
    expect(result.current.provider).toBe('agent:codex')
  })

  it('uses the automatic fallback for an offline external Agent default in the hosted edition', () => {
    state.local = false
    state.current = {
      defaults: {
        chat: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'endpoint-1',
          model: 'endpoint-model',
          source: 'fallback',
          invalidated: {
            profile_id: 'p-codex',
            profile_name: 'Codex Fast',
            endpoint_id: 'agent:codex',
            model: 'gpt-5-codex',
            reason: 'provider_unavailable',
          },
        },
      },
      loading: false,
      error: null,
    }
    const { result } = renderHook(() => usePurposeModelSelection('chat', fallback))
    expect(result.current.model).toBe('endpoint-model')
    expect(result.current.provider).toBe('endpoint-1')
  })
})
