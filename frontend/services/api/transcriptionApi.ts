import type { ApiClient } from './client'
import type {
  TranscriptionSettingsResponse,
  TranscriptionSettingsUpdateRequest,
  TranscriptionTestRequest,
  TranscriptionTestResponse,
} from './types'

export function registerTranscriptionApi(api: ApiClient) {
  return {
    getTranscriptionSettings(): Promise<TranscriptionSettingsResponse> {
      return api.get<TranscriptionSettingsResponse>('/stt/settings')
    },

    saveTranscriptionSettings(request: TranscriptionSettingsUpdateRequest): Promise<TranscriptionSettingsResponse> {
      return api.put<TranscriptionSettingsResponse>('/stt/settings', request)
    },

    testTranscription(request: TranscriptionTestRequest): Promise<TranscriptionTestResponse> {
      return api.post<TranscriptionTestResponse>('/stt/settings/test', request)
    },
  }
}
