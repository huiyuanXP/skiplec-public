import { describe, expect, it, vi } from 'vitest'
import { registerDocumentParsingApi } from './documentParsingApi'

describe('documentParsingApi', () => {
  it('deletes a presigned upload key with a JSON body', async () => {
    const api = { post: vi.fn().mockResolvedValue({ s3_key: 'users/u/tasks/t/a.pdf', status: 'deleted' }) }

    await registerDocumentParsingApi(api as never).deletePresignedKey('users/u/tasks/t/a.pdf')

    expect(api.post).toHaveBeenCalledWith('/file_parser/upload/delete-key', {
      s3_key: 'users/u/tasks/t/a.pdf',
    })
  })
})
