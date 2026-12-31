import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { announceModelConfigChange } from '../lib/modelConfigSync'
import type { ModelCatalogResponse, ModelCatalogSource } from '../services/api'
import { ModelCatalogProvider, useModelCatalog } from './ModelCatalogContext'

const api = vi.hoisted(() => ({ getModelCatalog: vi.fn() }))

vi.mock('../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/api')>()),
  apiService: api,
}))

const auth = vi.hoisted(() => ({
  user: { username: 'alice' } as { username: string } | null,
  isLoading: false,
}))

vi.mock('./AuthContext', () => ({ useAuth: () => auth }))

vi.mock('../lib/errors', () => ({
  captureError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

function source(sourceId: string, modelId: string): ModelCatalogSource {
  return {
    source: sourceId,
    provider_id: 'pi',
    endpoint_id: sourceId,
    label: sourceId,
    kind: 'endpoint',
    driver: 'openai_chat',
    is_default: false,
    usable: true,
    code: '',
    reason: '',
    models: [{ id: modelId, label: modelId, thinking_options: [], blocked: {} }],
  }
}

function catalog(responseSource: ModelCatalogSource): ModelCatalogResponse {
  return { sources: [responseSource] }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function Wrapper({ children }: { children: ReactNode }): JSX.Element {
  return <ModelCatalogProvider>{children}</ModelCatalogProvider>
}

beforeEach(() => {
  vi.clearAllMocks()
  auth.user = { username: 'alice' }
  auth.isLoading = false
  api.getModelCatalog.mockResolvedValue(catalog(source('openrouter', 'gpt-x')))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('ModelCatalogContext', () => {
  it('reloads after a config change and keeps the previous catalog while reading', async () => {
    const { result } = renderHook(useModelCatalog, { wrapper: Wrapper })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.sources.map((entry) => entry.source)).toEqual(['openrouter'])

    const pending = deferred<ModelCatalogResponse>()
    api.getModelCatalog.mockReturnValueOnce(pending.promise)
    act(() => announceModelConfigChange())

    expect(api.getModelCatalog).toHaveBeenCalledTimes(2)
    expect(result.current.status).toBe('ready')
    expect(result.current.sources.map((entry) => entry.source)).toEqual(['openrouter'])

    await act(async () => pending.resolve(catalog(source('agent:claude', 'sonnet'))))
    await waitFor(() => expect(result.current.sources.map((entry) => entry.source)).toEqual(['agent:claude']))
    expect(result.current.status).toBe('ready')
    expect(result.current.error).toBeNull()
  })

  it('keeps the newest catalog when an older request answers later', async () => {
    const first = deferred<ModelCatalogResponse>()
    const second = deferred<ModelCatalogResponse>()
    api.getModelCatalog.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const { result } = renderHook(useModelCatalog, { wrapper: Wrapper })
    expect(api.getModelCatalog).toHaveBeenCalledTimes(1)
    expect(result.current.status).toBe('loading')

    act(() => {
      void result.current.refresh()
    })
    expect(api.getModelCatalog).toHaveBeenCalledTimes(2)

    await act(async () => second.resolve(catalog(source('newer', 'm2'))))
    await waitFor(() => expect(result.current.sources.map((entry) => entry.source)).toEqual(['newer']))

    await act(async () => first.resolve(catalog(source('older', 'm1'))))
    expect(result.current.sources.map((entry) => entry.source)).toEqual(['newer'])
    expect(result.current.status).toBe('ready')
  })

  it('keeps the catalog and reports the error when a refresh fails', async () => {
    const { result } = renderHook(useModelCatalog, { wrapper: Wrapper })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    api.getModelCatalog.mockRejectedValueOnce(new Error('catalog offline'))
    act(() => {
      void result.current.refresh()
    })
    await waitFor(() => expect(result.current.error).toBe('catalog offline'))
    expect(result.current.status).toBe('ready')
    expect(result.current.sources.map((entry) => entry.source)).toEqual(['openrouter'])
  })

  it('clears and reloads the catalog when the account changes', async () => {
    const { result, rerender } = renderHook(useModelCatalog, { wrapper: Wrapper })
    await waitFor(() => expect(result.current.sources.map((entry) => entry.source)).toEqual(['openrouter']))

    const pending = deferred<ModelCatalogResponse>()
    api.getModelCatalog.mockReturnValueOnce(pending.promise)
    auth.user = { username: 'bob' }
    rerender()

    expect(result.current.status).toBe('loading')
    expect(result.current.sources).toEqual([])
    await act(async () => pending.resolve(catalog(source('bob-endpoint', 'bob-model'))))
    await waitFor(() => expect(result.current.sources.map((entry) => entry.source)).toEqual(['bob-endpoint']))
  })

  it('reloads on focus only after the catalog read is older than ten seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))

    const { result } = renderHook(useModelCatalog, { wrapper: Wrapper })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(api.getModelCatalog).toHaveBeenCalledTimes(1)

    vi.setSystemTime(new Date('2026-01-01T00:00:05Z'))
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(api.getModelCatalog).toHaveBeenCalledTimes(1)

    vi.setSystemTime(new Date('2026-01-01T00:00:11Z'))
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(api.getModelCatalog).toHaveBeenCalledTimes(2)
  })
})
