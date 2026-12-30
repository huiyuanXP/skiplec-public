import { describe, expect, it, vi } from 'vitest'
import type { ApiClient } from './client'
import { registerConfigApi } from './configApi'

function setup() {
  const client = {
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    deleteRequest: vi.fn().mockResolvedValue({}),
  }
  return { client, api: registerConfigApi(client as unknown as ApiClient) }
}

describe('config API endpoint management', () => {
  it('tests an endpoint with the connection check alone, or with a probe model', async () => {
    const { client, api } = setup()

    await api.testEndpointConnection('my/endpoint')
    await api.testEndpointConnection('my/endpoint', 'gpt-x')

    expect(client.post).toHaveBeenNthCalledWith(1, '/config/endpoints/my%2Fendpoint/test', undefined)
    expect(client.post).toHaveBeenNthCalledWith(2, '/config/endpoints/my%2Fendpoint/test', { model: 'gpt-x' })
  })

  it('toggles the enabled flag of an endpoint', async () => {
    const { client, api } = setup()

    await api.setEndpointEnabled('openrouter', false)

    expect(client.post).toHaveBeenCalledWith('/config/endpoints/openrouter/enabled', { enabled: false })
  })

  it('sends a successor in the delete query and the disable body', async () => {
    const { client, api } = setup()
    await api.deleteEndpointConfig('my/endpoint', 'a+b')
    await api.deleteEndpointConfig('other')
    await api.setEndpointEnabled('my/endpoint', false, 'a+b')
    expect(client.deleteRequest).toHaveBeenCalledWith('/config/endpoints/my%2Fendpoint?successor=a%2Bb')
    expect(client.deleteRequest).toHaveBeenCalledWith('/config/endpoints/other')
    expect(client.post).toHaveBeenCalledWith('/config/endpoints/my%2Fendpoint/enabled', { enabled: false, successor: 'a+b' })
  })

  it('stores the endpoint order with a PUT', async () => {
    const { client, api } = setup()

    await api.reorderEndpointConfigs(['b', 'a'])

    expect(client.put).toHaveBeenCalledWith('/config/endpoints/order', { endpoint_ids: ['b', 'a'] })
  })
})
