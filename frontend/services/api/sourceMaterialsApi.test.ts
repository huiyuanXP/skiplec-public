import { beforeEach, describe, expect, it, vi } from 'vitest'
import { registerSourceMaterialsApi } from './sourceMaterialsApi'

const { uploadMaterialReplacementPresigned } = vi.hoisted(() => ({
  uploadMaterialReplacementPresigned: vi.fn(),
}))
vi.mock('./presignedUpload', () => ({ uploadMaterialReplacementPresigned }))

function makeApi() {
  return {
    get: vi.fn(),
    post: vi.fn(),
    postForm: vi.fn(),
    deleteRequest: vi.fn(),
  }
}

describe('sourceMaterialsApi', () => {
  beforeEach(() => vi.clearAllMocks())

  it('uses the note-scoped paths for listing, source-change state and deletion', async () => {
    const api = makeApi()
    const sourceMaterials = registerSourceMaterialsApi(api as never)
    api.get.mockResolvedValue({ courses: [] })
    api.post.mockResolvedValue({ changed: false, kinds: [], changed_at: null })
    api.deleteRequest.mockResolvedValue({ success: true, trash_id: 't', source_change: {} })

    await sourceMaterials.listSourceMaterials()
    await sourceMaterials.getSourceChange('task 1')
    await sourceMaterials.dismissSourceChange('task 1')
    await sourceMaterials.deleteSourceMaterial('task 1', 'mat/1')

    expect(api.get).toHaveBeenNthCalledWith(1, '/notes/materials')
    expect(api.get).toHaveBeenNthCalledWith(2, '/notes/task%201/source-change')
    expect(api.post).toHaveBeenCalledWith('/notes/task%201/source-change/dismiss', {})
    expect(api.deleteRequest).toHaveBeenCalledWith('/notes/task%201/materials/mat%2F1')
  })

  it('uploads to the replacement staging prefix, then replaces with the original filename and reports progress', async () => {
    const api = makeApi()
    const response = {
      success: true,
      material: { id: 'new', name: 'new.pdf', kind: 'slides', role: 'slides' },
      materials: [],
      source_change: { changed: true, kinds: ['slides'], changed_at: '2026-12-18T00:00:00Z' },
    }
    const file = new File(['pdf'], 'new.pdf', { type: 'application/pdf' })
    uploadMaterialReplacementPresigned.mockImplementation(async (_file, _folder, _materialId, onProgress) => {
      onProgress?.({ percent: 50, phase: 'uploading' })
      return { s3Key: 'users/u/tasks/task 1/.staging/materials/mat-1/token/new.pdf', filename: 'new.pdf' }
    })
    api.postForm.mockResolvedValue(response)
    const progress: number[] = []
    const signal = new AbortController().signal

    const result = await registerSourceMaterialsApi(api as never).replaceSourceMaterial(
      'task 1',
      'mat-1',
      file,
      (percent) => progress.push(percent),
      signal,
    )

    expect(result).toEqual(response)
    const [uploadedFile, folder, materialId, , uploadedSignal] = uploadMaterialReplacementPresigned.mock.calls[0]
    expect(uploadedFile).toBe(file)
    expect(folder).toBe('task 1')
    expect(materialId).toBe('mat-1')
    expect(uploadedSignal).toBe(signal)
    expect(progress).toEqual([48, 100])

    const [endpoint, form] = api.postForm.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/notes/task%201/materials/mat-1/replace')
    expect(form.get('uploaded_s3_key')).toBe('users/u/tasks/task 1/.staging/materials/mat-1/token/new.pdf')
    expect(form.get('uploaded_filename')).toBe('new.pdf')
  })

  it('removes the staging object when the replacement request fails', async () => {
    const api = makeApi()
    uploadMaterialReplacementPresigned.mockResolvedValue({
      s3Key: 'users/u/tasks/t/.staging/materials/mat/token/new.pdf',
      filename: 'new.pdf',
    })
    api.postForm.mockRejectedValueOnce(new Error('replacement rejected'))
    api.post.mockResolvedValue({ s3_key: 'users/u/tasks/t/.staging/materials/mat/token/new.pdf', status: 'deleted' })

    await expect(
      registerSourceMaterialsApi(api as never).replaceSourceMaterial(
        't',
        'mat',
        new File(['pdf'], 'new.pdf', { type: 'application/pdf' }),
      ),
    ).rejects.toThrow('replacement rejected')

    expect(api.postForm).toHaveBeenCalledTimes(1)
    expect(api.post).toHaveBeenCalledWith('/file_parser/upload/delete-key', {
      s3_key: 'users/u/tasks/t/.staging/materials/mat/token/new.pdf',
    })
  })

  it('removes the staging object when upload confirmation fails', async () => {
    const api = makeApi()
    uploadMaterialReplacementPresigned.mockImplementation(async (_file, _folder, _materialId, _onProgress, _signal, onUploaded) => {
      onUploaded?.('users/u/tasks/t/.staging/materials/mat/token/new.pdf')
      throw new Error('Size mismatch')
    })
    api.post.mockResolvedValue({ s3_key: 'users/u/tasks/t/.staging/materials/mat/token/new.pdf', status: 'deleted' })

    await expect(
      registerSourceMaterialsApi(api as never).replaceSourceMaterial(
        't',
        'mat',
        new File(['pdf'], 'new.pdf', { type: 'application/pdf' }),
      ),
    ).rejects.toThrow('Size mismatch')

    expect(api.postForm).not.toHaveBeenCalled()
    expect(api.post).toHaveBeenCalledWith('/file_parser/upload/delete-key', {
      s3_key: 'users/u/tasks/t/.staging/materials/mat/token/new.pdf',
    })
  })
})
