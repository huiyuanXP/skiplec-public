import type { ApiClient } from './client'
import type { ModelDefaultsResponse, ModelDefaultUpdateRequest, ModelPurpose } from './types'

export function registerModelDefaultsApi(api: ApiClient) {
  return {
    getModelDefaults(): Promise<ModelDefaultsResponse> {
      return api.get<ModelDefaultsResponse>('/settings/model-defaults')
    },

    saveModelDefault(
      purpose: ModelPurpose,
      request: ModelDefaultUpdateRequest,
    ): Promise<ModelDefaultsResponse> {
      return api.put<ModelDefaultsResponse>(`/settings/model-defaults/${purpose}`, request)
    },
  }
}
