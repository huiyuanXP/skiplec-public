import type { NoteShareStatus } from '@/services/api'

export function isShareUsable(row: NoteShareStatus, now: number = Date.now()): boolean {
  if (!row.is_active || row.is_revoked) return false
  return row.expires_at === null || new Date(row.expires_at).getTime() > now
}
