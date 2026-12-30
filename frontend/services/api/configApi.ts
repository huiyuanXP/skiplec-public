import type { ApiClient } from './client'
import type {
  AvailableModelsResponse,
  Model,
  EndpointConfig,
  EndpointConfigListResponse,
  EndpointConfigUpsertRequest,
  EndpointConnectionResponse,
  TaskCall,
} from './types'

export function registerConfigApi(api: ApiClient) {
  return {
    getAvailableModels(): Promise<AvailableModelsResponse> {
      return api.get('/config/available-models')
    },

    getTaskCalls(taskIds: string[]): Promise<{ calls: TaskCall[] }> {
      const params = new URLSearchParams()
      for (const id of taskIds) params.append('task_id', id)
      return api.get(`/config/task-calls?${params}`)
    },

    getEndpointConfigs(): Promise<EndpointConfigListResponse> {
      return api.get('/config/endpoints')
    },

    saveEndpointConfig(request: EndpointConfigUpsertRequest): Promise<EndpointConfig> {
      return api.post('/config/endpoints', request)
    },

    activateEndpointConfig(endpointId: string): Promise<EndpointConfig> {
      return api.post(`/config/endpoints/${encodeURIComponent(endpointId)}/activate`)
    },

    deleteEndpointConfig(endpointId: string, successor?: string): Promise<{ deleted: string; active_endpoint_id: string }> {
      const query = successor ? `?successor=${encodeURIComponent(successor)}` : ''
      return api.deleteRequest(`/config/endpoints/${encodeURIComponent(endpointId)}${query}`)
    },

    testEndpointConnection(endpointId: string, model?: string): Promise<EndpointConnectionResponse> {
      return api.post(`/config/endpoints/${encodeURIComponent(endpointId)}/test`, model ? { model } : undefined)
    },

    setEndpointEnabled(endpointId: string, enabled: boolean, successor?: string): Promise<EndpointConfig> {
      return api.post(`/config/endpoints/${encodeURIComponent(endpointId)}/enabled`, { enabled, successor })
    },

    reorderEndpointConfigs(endpointIds: string[]): Promise<EndpointConfigListResponse> {
      return api.put('/config/endpoints/order', { endpoint_ids: endpointIds })
    },

    getEndpointModels(endpointId: string): Promise<{ models: Model[] }> {
      return api.get(`/config/endpoints/${encodeURIComponent(endpointId)}/models`)
    },
  }
}
