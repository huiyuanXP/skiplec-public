import type { ApiClient } from './client'
import type { TaskStatus, UnfinishedTaskFolder, ProviderName, RetryTaskResponse, RetryImagesResponse } from './types'

export function registerTaskApi(api: ApiClient) {
  return {
    getTaskStatus(taskId: string, signal?: AbortSignal): Promise<TaskStatus> {
      return api.get(`/file_parser/task/${taskId}`, { signal })
    },

    cancelTask(taskId: string): Promise<{ message: string }> {
      return api.post(`/file_parser/task/${taskId}/cancel`)
    },

    /**
     * Retry a failed task with a new model.
     * @param taskId - The ID of the failed task to retry
     * @param model - The model to use for the retry
     * @param provider - The provider for the model
     */
    retryTask(taskId: string, model: string, provider: ProviderName): Promise<RetryTaskResponse> {
      const formData = new FormData()
      formData.append('model', model)
      formData.append('provider', provider)
      return api.postForm(`/file_parser/task/${taskId}/retry`, formData)
    },

    getAllTasks(): Promise<{ tasks: TaskStatus[] }> {
      return api.get('/file_parser/tasks')
    },

    getUnfinishedTaskFolders(): Promise<{ folders: UnfinishedTaskFolder[] }> {
      return api.get('/file_parser/tasks/unfinished-folders')
    },

    getActiveTasks(): Promise<{ tasks: TaskStatus[] }> {
      return api.get('/file_parser/tasks/active')
    },

    /**
     * Retry specific failed images for a completed task with partial failures.
     * @param taskId - The task ID containing failed images
     * @param imageKeys - List of page_keys to retry
     * @param model - The model to use for retrying
     * @param provider - The provider for the model
     */
    retryFailedImages(
      taskId: string,
      imageKeys: string[],
      model: string,
      provider: ProviderName,
    ): Promise<RetryImagesResponse> {
      return api.post(`/file_parser/task/${taskId}/retry-images`, {
        image_keys: imageKeys,
        model,
        provider,
      })
    },
  }
}
