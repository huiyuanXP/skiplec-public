import type { ApiClient } from './client'
import type {
  AccountDeletionCancelled,
  AccountDeletionScheduled,
  AccountDeletionStatus,
  AccountExportDownloadLink,
  AccountExportStartResponse,
} from './types'

export function registerAccountApi(api: ApiClient) {
  return {
    /** Starts the async account export; a request already in flight returns that task with `existing: true`. */
    startAccountExport(): Promise<AccountExportStartResponse> {
      return api.post('/account/export')
    },

    /** Creates a one-time download link for a completed export. */
    createAccountExportDownloadLink(exportId: string): Promise<AccountExportDownloadLink> {
      return api.post(`/account/exports/${encodeURIComponent(exportId)}/download-link`)
    },

    getAccountDeletion(): Promise<AccountDeletionStatus> {
      return api.get('/account/deletion')
    },

    requestAccountDeletion(confirmation: string): Promise<AccountDeletionScheduled> {
      return api.post('/account/deletion', { confirmation })
    },

    cancelAccountDeletion(): Promise<AccountDeletionCancelled> {
      return api.post('/account/deletion/cancel')
    },
  }
}
