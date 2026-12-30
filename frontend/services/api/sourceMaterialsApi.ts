import type { ApiClient } from './client'
import { uploadMaterialReplacementPresigned, type PresignedUploadProgress } from './presignedUpload'
import type {
  DeleteSourceMaterialResponse,
  ReplaceSourceMaterialResponse,
  SourceChangeState,
  SourceMaterialsLibrary,
} from './types'

export function registerSourceMaterialsApi(api: ApiClient) {
  return {
    listSourceMaterials(): Promise<SourceMaterialsLibrary> {
      return api.get('/notes/materials')
    },

    getSourceChange(taskFolder: string): Promise<SourceChangeState> {
      return api.get(`/notes/${encodeURIComponent(taskFolder)}/source-change`)
    },

    dismissSourceChange(taskFolder: string): Promise<SourceChangeState> {
      return api.post(`/notes/${encodeURIComponent(taskFolder)}/source-change/dismiss`, {})
    },

    /**
     * Replace a material's stored file. The upload goes to the note's dedicated staging prefix
     * so the existing material stays intact until the backend accepts the replacement; a failed
     * final request removes the staging object.
     */
    async replaceSourceMaterial(
      taskFolder: string,
      materialId: string,
      file: File,
      onProgress?: (percent: number) => void,
      signal?: AbortSignal,
    ): Promise<ReplaceSourceMaterialResponse> {
      let uploadedKey: string | null = null
      try {
        const uploaded = await uploadMaterialReplacementPresigned(
          file,
          taskFolder,
          materialId,
          (progress: PresignedUploadProgress) => {
            if (onProgress) onProgress(Math.min(95, Math.round(progress.percent * 0.95)))
          },
          signal,
          (s3Key) => {
            uploadedKey = s3Key
          },
        )
        uploadedKey = uploaded.s3Key
        const form = new FormData()
        form.append('uploaded_s3_key', uploaded.s3Key)
        form.append('uploaded_filename', file.name)
        const result = await api.postForm<ReplaceSourceMaterialResponse>(
          `/notes/${encodeURIComponent(taskFolder)}/materials/${encodeURIComponent(materialId)}/replace`,
          form,
        )
        if (onProgress) onProgress(100)
        return result
      } catch (error) {
        if (uploadedKey) {
          try {
            await api.post('/file_parser/upload/delete-key', { s3_key: uploadedKey })
          } catch {
            // The staging object is unreferenced; the replacement error is the actionable one.
          }
        }
        throw error
      }
    },

    deleteSourceMaterial(taskFolder: string, materialId: string): Promise<DeleteSourceMaterialResponse> {
      return api.deleteRequest(`/notes/${encodeURIComponent(taskFolder)}/materials/${encodeURIComponent(materialId)}`)
    },
  }
}
