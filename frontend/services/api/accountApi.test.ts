import { describe, expect, it, vi } from 'vitest'
import { registerAccountApi } from './accountApi'

function fakeClient() {
  return {
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
  }
}

describe('account API', () => {
  it('starts an export and follows the returned task through the task endpoint', async () => {
    const client = fakeClient()
    const api = registerAccountApi(client as never)

    await api.startAccountExport()

    expect(client.post).toHaveBeenCalledWith('/account/export')
  })

  it('creates a download link for an encoded export id', async () => {
    const client = fakeClient()

    await registerAccountApi(client as never).createAccountExportDownloadLink('a/b')

    expect(client.post).toHaveBeenCalledWith('/account/exports/a%2Fb/download-link')
  })

  it('reads, schedules and cancels account deletion', async () => {
    const client = fakeClient()
    const api = registerAccountApi(client as never)

    await api.getAccountDeletion()
    await api.requestAccountDeletion('alice@example.com')
    await api.cancelAccountDeletion()

    expect(client.get).toHaveBeenCalledWith('/account/deletion')
    expect(client.post).toHaveBeenCalledWith('/account/deletion', { confirmation: 'alice@example.com' })
    expect(client.post).toHaveBeenCalledWith('/account/deletion/cancel')
  })
})
