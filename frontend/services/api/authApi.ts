import type { ApiClient } from './client'
import { API_BASE_URL, authFetch, parseJsonResponse } from './client'
import type { MeResponse, AuthOptions } from './types'

interface ClerkSyncResponse {
  access_token: string
  needs_setup: boolean
}

interface ClerkSetupResponse {
  access_token: string
}

async function postClerkAuth<T>(
  path: string,
  getClerkToken: () => Promise<string>,
  fields: Record<string, string>,
  signal?: AbortSignal,
): Promise<T> {
  const response = await authFetch(
    `${API_BASE_URL}${path}`,
    async () => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...fields, clerk_token: await getClerkToken() }),
    }),
    { signal },
  )
  return parseJsonResponse<T>(response)
}

export function registerAuthApi(api: ApiClient) {
  return {
    warmDatabase(): Promise<{ status: 'ready' | 'warming' }> {
      return api.post('/auth/warmup')
    },

    clerkSync(getClerkToken: () => Promise<string>, signal?: AbortSignal): Promise<ClerkSyncResponse> {
      return postClerkAuth('/auth/clerk-sync', getClerkToken, {}, signal)
    },

    clerkSetup(getClerkToken: () => Promise<string>, displayName: string): Promise<ClerkSetupResponse> {
      return postClerkAuth('/auth/clerk-setup', getClerkToken, { display_name: displayName })
    },

    updateDisplayName(displayName: string): Promise<{ success: boolean }> {
      return api.put('/auth/display-name', { display_name: displayName })
    },

    me(): Promise<MeResponse> {
      return api.get('/auth/me')
    },

    authOptions(): Promise<AuthOptions> {
      return api.get('/auth/options')
    },

    logout(): Promise<{ success: boolean }> {
      return api.post('/auth/logout')
    },
  }
}
