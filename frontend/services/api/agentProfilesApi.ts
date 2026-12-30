import { API_BASE_URL, authFetch, type ApiClient } from './client'
import type { AgentProvider, AgentProviderUpdateRequest, Profile, ProfileInput } from './types'

export function registerAgentProfilesApi(api: ApiClient) {
  return {
    getAgentProviders(): Promise<{ providers: AgentProvider[] }> {
      return api.get('/settings/agent-providers')
    },

    updateAgentProvider(providerId: string, request: AgentProviderUpdateRequest): Promise<AgentProvider> {
      return api.put(`/settings/agent-providers/${encodeURIComponent(providerId)}`, request)
    },

    getProfiles(): Promise<{ profiles: Profile[] }> {
      return api.get('/settings/profiles')
    },

    createProfile(input: ProfileInput): Promise<Profile> {
      return api.post('/settings/profiles', input)
    },

    updateProfile(profileId: string, input: ProfileInput): Promise<Profile> {
      return api.put(`/settings/profiles/${encodeURIComponent(profileId)}`, input)
    },

    /** The server answers 204 with no body, so it bypasses the JSON-decoding client. */
    async deleteProfile(profileId: string): Promise<void> {
      await authFetch(`${API_BASE_URL}/settings/profiles/${encodeURIComponent(profileId)}`, {
        method: 'DELETE',
      })
    },
  }
}
