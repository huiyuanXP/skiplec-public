import type { ApiClient } from './client'
import type { ToolbarPreferencesDocument, ToolbarPreferencesResponse } from './types'

export function registerToolbarPreferencesApi(api: ApiClient) {
  return {
    getToolbarPreferences(): Promise<ToolbarPreferencesResponse> {
      return api.get<ToolbarPreferencesResponse>('/settings/toolbar-preferences')
    },

    saveToolbarPreferences(preferences: ToolbarPreferencesDocument): Promise<ToolbarPreferencesResponse> {
      return api.put<ToolbarPreferencesResponse>('/settings/toolbar-preferences', preferences)
    },
  }
}
