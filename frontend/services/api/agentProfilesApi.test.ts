import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./client')>()
  return { ...actual, authFetch: vi.fn() }
})

import { authFetch, type ApiClient } from './client'
import { registerAgentProfilesApi } from './agentProfilesApi'
import type { ProfileInput } from './types'

function setup() {
  const client = {
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
  }
  return { client, api: registerAgentProfilesApi(client as unknown as ApiClient) }
}

const profileInput: ProfileInput = {
  name: 'Fast notes',
  provider_id: 'pi',
  endpoint_id: 'openrouter',
  model: 'model-a',
  mode: 'plan',
  thinking: 'high',
  system_prompt: 'Be brief.',
}

beforeEach(() => {
  vi.mocked(authFetch)
    .mockReset()
    .mockResolvedValue(new Response(null, { status: 204 }))
})

describe('agent profiles API', () => {
  it('lists agent providers and updates one provider settings', async () => {
    const { client, api } = setup()
    const provider = { provider_id: 'claude', enabled: false }

    client.put.mockResolvedValue(provider)

    await api.getAgentProviders()
    expect(client.get).toHaveBeenCalledWith('/settings/agent-providers')

    await expect(api.updateAgentProvider('acp/custom', { enabled: false, hidden_models: ['m2'] })).resolves.toEqual(
      provider,
    )
    expect(client.put).toHaveBeenCalledWith('/settings/agent-providers/acp%2Fcustom', {
      enabled: false,
      hidden_models: ['m2'],
    })
  })

  it('lists, creates and updates profiles', async () => {
    const { client, api } = setup()
    const profile = { profile_id: 'p1', ...profileInput }

    client.post.mockResolvedValue(profile)
    client.put.mockResolvedValue({ ...profile, name: 'Updated' })

    await api.getProfiles()
    expect(client.get).toHaveBeenCalledWith('/settings/profiles')

    await expect(api.createProfile(profileInput)).resolves.toEqual(profile)
    expect(client.post).toHaveBeenCalledWith('/settings/profiles', profileInput)

    await expect(api.updateProfile('p/1', profileInput)).resolves.toEqual({ ...profile, name: 'Updated' })
    expect(client.put).toHaveBeenCalledWith('/settings/profiles/p%2F1', profileInput)
  })

  it('deletes a profile through the 204 response without JSON decoding', async () => {
    const { api } = setup()

    await expect(api.deleteProfile('p/1')).resolves.toBeUndefined()

    expect(authFetch).toHaveBeenCalledWith('/api/settings/profiles/p%2F1', { method: 'DELETE' })
  })
})
