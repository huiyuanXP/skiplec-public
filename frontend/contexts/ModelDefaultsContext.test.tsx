import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { usePurposeModelSelection } from '../hooks/usePurposeModelSelection'
import { ModelDefaultsProvider, useModelDefaults } from './ModelDefaultsContext'

const api = vi.hoisted(() => ({
  getModelDefaults: vi.fn(),
  saveModelDefault: vi.fn(),
}))

vi.mock('../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/api')>()),
  apiService: api,
}))

vi.mock('./AuthContext', () => ({
  useAuth: () => ({ user: { username: 'alice' }, isLoading: false }),
}))

const endpointState = {
  configStatus: 'ready',
  isLoading: false,
  endpoints: [{ endpoint_id: 'e1', model_ids: ['m1'] }],
}

vi.mock('./EndpointConfigContext', () => ({ useEndpointConfig: () => endpointState }))

vi.mock('../lib/errors', () => ({
  captureError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

function defaultsResponse(entry: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    defaults: {
      chat: entry,
      ...extra,
    },
  }
}

const savedProfile = {
  profile_id: 'p1',
  profile_name: 'Profile One',
  endpoint_id: 'e1',
  model: 'm1',
  source: 'saved',
  invalidated: null,
}

function pendingRead() {
  let finish!: () => void
  let reject!: (error: Error) => void
  api.getModelDefaults.mockReturnValueOnce(new Promise((resolve, fail) => {
    finish = () => resolve(defaultsResponse(savedProfile))
    reject = fail
  }))
  return { finish, reject }
}

beforeEach(() => {
  vi.clearAllMocks()
  endpointState.configStatus = 'ready'
  endpointState.isLoading = false
  endpointState.endpoints = [{ endpoint_id: 'e1', model_ids: ['m1'] }]
  api.getModelDefaults.mockResolvedValue(defaultsResponse(savedProfile))
})

describe('ModelDefaultsContext profile defaults', () => {
  it('waits for endpoint configuration and clears defaults during and after a failed signature refresh', async () => {
    endpointState.configStatus = 'loading'
    const { result, rerender } = renderHook(useModelDefaults, { wrapper: ModelDefaultsProvider })
    expect(api.getModelDefaults).not.toHaveBeenCalled()

    endpointState.configStatus = 'ready'
    endpointState.isLoading = true
    rerender()
    await waitFor(() => expect(result.current.defaults?.chat).toEqual(savedProfile))
    endpointState.isLoading = false
    rerender()
    expect(api.getModelDefaults).toHaveBeenCalledOnce()

    const { reject } = pendingRead()
    endpointState.endpoints = [{ endpoint_id: 'e1', model_ids: ['m1', 'm2'] }]
    rerender()
    expect(api.getModelDefaults).toHaveBeenCalledTimes(2)
    expect(result.current.loading).toBe(true)
    expect(result.current.defaults).toBeNull()
    await act(async () => reject(new Error('refresh failed')))
    expect(result.current.error).toBe('refresh failed')
    expect(result.current.defaults).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it('saves a profile default and stores the returned defaults', async () => {
    const updated = {
      profile_id: 'p2',
      profile_name: 'Profile Two',
      endpoint_id: 'e1',
      model: 'm2',
      source: 'saved',
      invalidated: null,
    }
    api.saveModelDefault.mockResolvedValue(defaultsResponse(updated))

    const { result } = renderHook(useModelDefaults, { wrapper: ModelDefaultsProvider })
    await waitFor(() => expect(result.current.defaults?.chat.model).toBe('m1'))

    let saved = false
    await act(async () => {
      saved = await result.current.saveProfileDefault('chat', 'p2')
    })

    expect(saved).toBe(true)
    expect(api.saveModelDefault).toHaveBeenCalledWith('chat', { profile_id: 'p2' })
    expect(result.current.defaults?.chat).toEqual(updated)
    expect(result.current.error).toBeNull()
  })

  it('returns a purpose to automatic selection with a null profile', async () => {
    const automatic = {
      profile_id: null,
      profile_name: null,
      endpoint_id: 'e1',
      model: 'm1',
      source: 'fallback',
      invalidated: null,
    }
    api.saveModelDefault.mockResolvedValue(defaultsResponse(automatic))

    const { result } = renderHook(useModelDefaults, { wrapper: ModelDefaultsProvider })
    await waitFor(() => expect(result.current.defaults?.chat.profile_id).toBe('p1'))

    let saved = false
    await act(async () => {
      saved = await result.current.saveProfileDefault('chat', null)
    })

    expect(saved).toBe(true)
    expect(api.saveModelDefault).toHaveBeenCalledWith('chat', { profile_id: null })
    expect(result.current.defaults?.chat).toEqual(automatic)
  })

  it('keeps a successful save when an earlier read finishes later', async () => {
    const { result } = renderHook(useModelDefaults, { wrapper: ModelDefaultsProvider })
    await waitFor(() => expect(result.current.defaults?.chat).toEqual(savedProfile))
    const { finish } = pendingRead()
    act(() => { void result.current.refreshDefaults() })
    expect(result.current.loading).toBe(true)

    const updated = { ...savedProfile, model: 'm2' }
    api.saveModelDefault.mockResolvedValueOnce(defaultsResponse(updated))
    await act(async () => {
      expect(await result.current.saveDefault('chat', 'e1', 'm2')).toBe(true)
    })
    expect(result.current.loading).toBe(false)
    await act(async () => finish())
    expect(result.current.defaults?.chat).toEqual(updated)
    expect(result.current.error).toBeNull()
  })

  it('clears a save error when reloading and keeps a read error during retry', async () => {
    const { result } = renderHook(useModelDefaults, { wrapper: ModelDefaultsProvider })
    await waitFor(() => expect(result.current.defaults?.chat).toEqual(savedProfile))
    api.saveModelDefault.mockRejectedValueOnce(new Error('save failed'))
    await act(async () => { await result.current.saveProfileDefault('chat', 'p2') })
    expect(result.current.error).toBe('save failed')

    const { reject } = pendingRead()
    act(() => { void result.current.refreshDefaults() })
    expect(result.current.loading).toBe(true)
    expect(result.current.error).toBeNull()
    await act(async () => reject(new Error('read failed')))
    expect(result.current.error).toBe('read failed')

    const { finish } = pendingRead()
    act(() => { void result.current.refreshDefaults() })
    expect(result.current.loading).toBe(true)
    expect(result.current.error).toBe('read failed')
    await act(async () => finish())
    expect(result.current.error).toBeNull()
  })

  it.each(['profile', 'model'])('keeps the previous default when saving a %s fails', async (kind) => {
    api.saveModelDefault.mockRejectedValue(new Error('save failed'))

    const { result } = renderHook(useModelDefaults, { wrapper: ModelDefaultsProvider })
    await waitFor(() => expect(result.current.defaults?.chat.model).toBe('m1'))
    const before = result.current.defaults

    let saved = true
    await act(async () => {
      saved = kind === 'profile'
        ? await result.current.saveProfileDefault('chat', 'p2')
        : await result.current.saveDefault('chat', 'e1', 'm2')
    })

    expect(saved).toBe(false)
    expect(result.current.defaults).toBe(before)
    expect(result.current.defaults?.chat).toEqual(savedProfile)
    expect(result.current.error).toBe('save failed')
    expect(result.current.savingPurpose).toBeNull()
  })
})

describe('usePurposeModelSelection', () => {
  const fallback = { fallbackModel: 'first', fallbackProvider: 'active' }

  function useSelection(resetKey: boolean | string | null = false) {
    const { refreshDefaults } = useModelDefaults()
    return { ...usePurposeModelSelection('chat', { ...fallback, resetKey }), refreshDefaults }
  }

  it('uses the caller fallback outside the provider and when a loaded purpose has no model', async () => {
    const outside = renderHook(() => usePurposeModelSelection('chat', fallback))
    expect(outside.result.current).toMatchObject({ model: 'first', provider: 'active' })
    api.getModelDefaults.mockResolvedValueOnce(defaultsResponse({ model: '', endpoint_id: 'other' }))
    const { result } = renderHook(useSelection, { wrapper: ModelDefaultsProvider })
    await waitFor(() => expect(result.current).toMatchObject({ model: 'first', provider: 'active' }))
  })

  it('keeps manual choices until cleared and retains the provider only for the same model', async () => {
    const { result } = renderHook(useSelection, { wrapper: ModelDefaultsProvider })
    const { select, selectAuto } = result.current
    act(() => selectAuto('first', 'active'))
    expect(result.current).toMatchObject({ model: '', provider: '' })
    await waitFor(() => expect(result.current.model).toBe('m1'))
    act(() => select('m1', ''))
    expect(result.current.provider).toBe('e1')
    api.getModelDefaults.mockResolvedValueOnce(defaultsResponse({ ...savedProfile, model: 'm2' }))
    await act(() => result.current.refreshDefaults())
    expect(result.current).toMatchObject({ model: 'm1', provider: 'e1', select, selectAuto })
    act(() => select('new', ''))
    expect(result.current.provider).toBe('active')
    act(() => select('', ''))
    expect(result.current).toMatchObject({ model: 'm2', provider: 'e1' })
  })

  it.each(['endpoint_missing', 'endpoint_disabled'])('preserves the saved pair on %s until manual selection or restoration', async (reason) => {
    api.getModelDefaults.mockResolvedValueOnce(defaultsResponse({
      model: 'automatic', endpoint_id: 'other', source: 'fallback', invalidated: { ...savedProfile, reason },
    }))
    const { result } = renderHook(useSelection, { wrapper: ModelDefaultsProvider })
    await waitFor(() => expect(result.current).toMatchObject({ model: 'm1', provider: 'e1' }))
    act(() => result.current.select('automatic', 'other'))
    expect(result.current).toMatchObject({ model: 'automatic', provider: 'other' })
    act(() => result.current.select('', ''))
    await act(() => result.current.refreshDefaults())
    expect(result.current).toMatchObject({ model: 'm1', provider: 'e1' })
  })

  it('tracks new defaults after automatic correction to the server pair', async () => {
    const { result } = renderHook(useSelection, { wrapper: ModelDefaultsProvider })
    await waitFor(() => expect(result.current.model).toBe('m1'))
    const { selectAuto } = result.current
    act(() => selectAuto('m1', 'other'))
    expect(result.current.provider).toBe('other')
    act(() => selectAuto('m1', 'e1'))
    api.getModelDefaults.mockResolvedValueOnce(defaultsResponse({ ...savedProfile, model: 'm2' }))
    await act(() => result.current.refreshDefaults())
    expect(result.current.model).toBe('m2')
  })

  it('skips rendering when clearing an already empty choice', () => {
    const rendered = vi.fn()
    const { result } = renderHook(() => {
      rendered()
      return usePurposeModelSelection('chat', fallback)
    })
    act(() => result.current.select('temporary', 'other'))
    act(() => result.current.select('', ''))
    expect(result.current.model).toBe('first')
    rendered.mockClear()
    act(() => result.current.select('', ''))
    expect(rendered).not.toHaveBeenCalled()
  })

  it('clears a temporary choice when the document key becomes null', async () => {
    const { result, rerender } = renderHook(useSelection, { initialProps: 'note', wrapper: ModelDefaultsProvider })
    await waitFor(() => expect(result.current.model).toBe('m1'))
    act(() => result.current.select('manual', 'other'))
    rerender(null)
    expect(result.current).toMatchObject({ model: 'm1', provider: 'e1' })
  })

  it('clears a temporary choice when a dialog closes or opens', async () => {
    const { result, rerender } = renderHook(useSelection, { initialProps: true, wrapper: ModelDefaultsProvider })
    await waitFor(() => expect(result.current.model).toBe('m1'))
    act(() => result.current.select('manual', 'other'))
    rerender(false)
    expect(result.current).toMatchObject({ model: 'm1', provider: 'e1' })
    act(() => result.current.select('manual', 'other'))
    rerender(true)
    expect(result.current).toMatchObject({ model: 'm1', provider: 'e1' })
  })
})
