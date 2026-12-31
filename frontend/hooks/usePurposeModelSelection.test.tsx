import { act, renderHook } from '@testing-library/react'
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

beforeEach(() => {
  state.local = true
  state.current = { defaults: null, loading: false, error: null }
})

describe('usePurposeModelSelection', () => {
  it('selects an external Agent default with its source and thinking', () => {
    state.current = {
      defaults: {
        chat: {
          profile_id: 'p-codex',
          profile_name: 'Codex Fast',
          endpoint_id: 'agent:codex',
          model: 'gpt-5-codex',
          thinking: 'high',
          source: 'saved',
          invalidated: null,
        },
      },
      loading: false,
      error: null,
    }
    const { result } = renderHook(() => usePurposeModelSelection('chat'))
    expect(result.current).toMatchObject({
      model: 'gpt-5-codex',
      provider: 'agent:codex',
      thinking: 'high',
    })
  })

  it('keeps an offline external Agent default selected in the self-hosted edition', () => {
    state.current = {
      defaults: {
        chat: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'endpoint-1',
          model: 'endpoint-model',
          thinking: '',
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
    const { result } = renderHook(() => usePurposeModelSelection('chat'))
    expect(result.current).toMatchObject({ model: 'gpt-5-codex', provider: 'agent:codex' })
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
          thinking: 'low',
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
    const { result } = renderHook(() => usePurposeModelSelection('chat'))
    expect(result.current).toMatchObject({
      model: 'endpoint-model',
      provider: 'endpoint-1',
      thinking: 'low',
    })
  })

  it('returns a manual choice with its thinking and returns to the default when cleared', () => {
    state.current = {
      defaults: {
        chat: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'endpoint-1',
          model: 'endpoint-model',
          thinking: 'medium',
          source: 'fallback',
          invalidated: null,
        },
      },
      loading: false,
      error: null,
    }
    const { result } = renderHook(() => usePurposeModelSelection('chat'))
    expect(result.current).toMatchObject({ model: 'endpoint-model', provider: 'endpoint-1', thinking: 'medium' })
    act(() => result.current.select('other-model', 'agent:claude', 'high'))
    expect(result.current).toMatchObject({ model: 'other-model', provider: 'agent:claude', thinking: 'high' })
    act(() => result.current.select('other-model', 'agent:claude'))
    expect(result.current).toMatchObject({ model: 'other-model', provider: 'agent:claude', thinking: '' })
    act(() => result.current.select('', ''))
    expect(result.current).toMatchObject({ model: 'endpoint-model', provider: 'endpoint-1', thinking: 'medium' })
  })

  it('starts over when the reset key changes', () => {
    state.current = {
      defaults: {
        chat: {
          profile_id: null,
          profile_name: null,
          endpoint_id: 'endpoint-1',
          model: 'endpoint-model',
          thinking: '',
          source: 'fallback',
          invalidated: null,
        },
      },
      loading: false,
      error: null,
    }
    const { result, rerender } = renderHook(
      ({ resetKey }) => usePurposeModelSelection('chat', { resetKey }),
      { initialProps: { resetKey: 'note' as string | null } },
    )
    act(() => result.current.select('manual', 'other'))
    expect(result.current.model).toBe('manual')
    rerender({ resetKey: null })
    expect(result.current).toMatchObject({ model: 'endpoint-model', provider: 'endpoint-1' })
  })

  it('leaves the selection empty outside the defaults provider', () => {
    state.current = null
    const { result } = renderHook(() => usePurposeModelSelection('chat'))
    expect(result.current).toMatchObject({ model: '', provider: '', thinking: '' })
  })
})
