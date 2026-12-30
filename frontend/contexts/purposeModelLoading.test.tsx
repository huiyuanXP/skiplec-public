import { useEffect } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { initReactI18next } from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { UserModelSelector } from '../components/UserModelSelector'
import { usePurposeModelSelection } from '../hooks/usePurposeModelSelection'
import { createLocaleI18n } from '../test/localeI18n'
import { EndpointConfigProvider, useEndpointConfig } from './EndpointConfigContext'
import { ModelDefaultsProvider, useModelDefaults } from './ModelDefaultsContext'

const api = vi.hoisted(() => ({
  getEndpointConfigs: vi.fn(),
  getEndpointModels: vi.fn(),
  getModelDefaults: vi.fn(),
}))
vi.mock('../services/api', () => ({ apiService: api }))
vi.mock('./AuthContext', () => {
  const user = { username: 'alice' }
  return { IS_LOCAL_AUTH_MODE: true, useAuth: () => ({ user, isLoading: false }) }
})
vi.mock('../lib/errors', () => ({ captureError: (error: Error) => error.message }))

createLocaleI18n('en', initReactI18next)
const active = {
  endpoint_id: 'alpha',
  display_name: 'Alpha',
  model_ids: ['first', 'automatic'],
  default_model: 'automatic',
  api_key_configured: true,
  is_active: true,
}
const other = {
  ...active,
  endpoint_id: 'beta',
  display_name: 'Beta',
  model_ids: ['saved-model'],
  default_model: 'saved-model',
  is_active: false,
}
const saved = { defaults: { chat: { model: 'saved-model', endpoint_id: 'beta', source: 'saved' } } }
const onModelSelect = vi.fn()
const onModelSelectAuto = vi.fn()
const selectionChanged = vi.fn()

function Picker() {
  const { chatModels, isLoading } = useEndpointConfig()
  const { refreshDefaults, error } = useModelDefaults()
  const { model, provider, select, selectAuto } = usePurposeModelSelection('chat', {
    fallbackModel: chatModels[0]?.id,
    fallbackProvider: chatModels[0]?.endpoint_id,
  })
  // A new chat can start on any committed render, including while requests are pending.
  useEffect(() => { selectionChanged(model, provider) }, [model, provider])
  return (
    <>
      <output>{provider}/{model}</output>
      {isLoading && <span>Catalog pending</span>}
      {error && <button onClick={() => void refreshDefaults()}>Retry defaults</button>}
      <UserModelSelector
        purpose="chat"
        selectedModel={model}
        selectedProvider={provider}
        onModelSelect={(id, endpoint) => {
          onModelSelect(id, endpoint)
          select(id, endpoint)
        }}
        onModelSelectAuto={(id, endpoint) => {
          onModelSelectAuto(id, endpoint)
          selectAuto(id, endpoint)
        }}
      />
    </>
  )
}

function renderPicker() {
  render(
    <EndpointConfigProvider>
      <ModelDefaultsProvider>
        <Picker />
      </ModelDefaultsProvider>
    </EndpointConfigProvider>,
  )
}

async function expectSavedSelection() {
  expect(await screen.findByText('beta/saved-model')).toBeVisible()
  expect(screen.getByRole('button', { name: 'chat model' })).toHaveTextContent('saved-model')
  await waitFor(() => expect(selectionChanged.mock.calls).toEqual([['', ''], ['saved-model', 'beta']]))
  expect(onModelSelect).not.toHaveBeenCalled()
  expect(onModelSelectAuto).not.toHaveBeenCalled()
}

beforeEach(() => {
  vi.clearAllMocks()
  api.getEndpointConfigs.mockResolvedValue({ endpoints: [active, other], active_endpoint_id: 'alpha' })
  api.getEndpointModels.mockResolvedValue({ models: [{ id: 'first', name: 'First' }] })
  api.getModelDefaults.mockResolvedValue(saved)
})

describe('Chat model selection during startup', () => {
  it('uses the saved endpoint while the vendor catalog is pending', async () => {
    api.getEndpointModels.mockReturnValue(new Promise(() => {}))
    renderPicker()
    await expectSavedSelection()
    expect(api.getEndpointModels).toHaveBeenCalledWith('alpha')
    expect(screen.getByText('Catalog pending')).toBeVisible()
  })

  it('never selects the first endpoint model when the vendor catalog fails', async () => {
    api.getEndpointModels.mockRejectedValue(new Error('catalog unavailable'))
    renderPicker()
    await expectSavedSelection()
    expect(api.getEndpointModels).toHaveBeenCalledWith('alpha')
    expect(screen.queryByText('Catalog pending')).toBeNull()
  })

  it('leaves the selection empty until the default arrives', async () => {
    let resolve!: (value: typeof saved) => void
    api.getModelDefaults.mockReturnValue(new Promise<typeof saved>((done) => { resolve = done }))
    renderPicker()
    await waitFor(() => expect(api.getModelDefaults).toHaveBeenCalledOnce())
    expect(screen.getByRole('status')).toHaveTextContent(/^\/$/)
    expect(screen.getByRole('button', { name: 'chat model' })).toHaveTextContent('Loading...')
    expect(onModelSelect).not.toHaveBeenCalled()
    expect(onModelSelectAuto).not.toHaveBeenCalled()
    await act(async () => resolve(saved))
    await expectSavedSelection()
  })

  it('keeps the selection empty after a defaults error until a retry succeeds', async () => {
    api.getModelDefaults.mockRejectedValueOnce(new Error('defaults unavailable'))
    renderPicker()
    const retry = await screen.findByRole('button', { name: 'Retry defaults' })
    expect(screen.getByRole('status')).toHaveTextContent(/^\/$/)
    expect(screen.getByRole('button', { name: 'chat model' })).toHaveTextContent('Select Model')
    fireEvent.click(retry)
    await expectSavedSelection()
  })

  it('uses the automatic default returned by the server even when it is second', async () => {
    api.getModelDefaults.mockResolvedValue({
      defaults: { chat: { model: 'automatic', endpoint_id: 'alpha', source: 'fallback' } },
    })
    renderPicker()
    expect(await screen.findByText('alpha/automatic')).toBeVisible()
    expect(selectionChanged.mock.calls).toEqual([['', ''], ['automatic', 'alpha']])
  })

  it('shows a configuration failure before the saved default and retries the read', async () => {
    api.getEndpointConfigs.mockRejectedValueOnce(new Error('configuration unavailable'))
    renderPicker()
    expect(await screen.findByRole('alert')).toHaveTextContent('configuration unavailable')
    expect(screen.queryByRole('button', { name: 'chat model' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'chat model' })).toHaveTextContent('saved-model')
    expect(onModelSelectAuto).not.toHaveBeenCalled()
  })
})
