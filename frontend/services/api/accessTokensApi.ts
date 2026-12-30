import { API_BASE_URL, authFetch, type ApiClient } from './client'
import type { AccessTokenList, CreateAccessTokenRequest, IssuedAccessToken } from './types'

export function registerAccessTokensApi(api: ApiClient) {
  return {
    listAccessTokens(): Promise<AccessTokenList> {
      return api.get('/access-tokens')
    },

    createAccessToken(request: CreateAccessTokenRequest): Promise<IssuedAccessToken> {
      return api.post('/access-tokens', request)
    },

    async revokeAccessToken(id: string): Promise<void> {
      // A successful revocation returns 204, so there is no JSON body to decode.
      await authFetch(`${API_BASE_URL}/access-tokens/${encodeURIComponent(id)}`, { method: 'DELETE' })
    },
  }
}
