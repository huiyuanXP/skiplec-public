import { useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useTaskNotifications } from '@/components/NotificationSystem'
import { accountSession } from '@/lib/accountSession'
import { outcomeIsUncertain } from '@/lib/outcomeIsUncertain'
import { explainFailure } from '@/lib/providerErrors'
import { apiService, type AgentNoteWrite, type AgentNoteWrites } from '@/services/api'
import { publishNoteBodyChanged } from './proposalEvents'

const MAX_NOTICES = 3
const MAX_GROUPS = 100

interface Cursor {
  startedAt: string
  checkedAt: string
  groups: string[]
}

const memory = new Map<string, Cursor>()

function readCursor(key: string): Cursor | undefined {
  if (memory.has(key)) return memory.get(key)
  try {
    const raw = localStorage.getItem(key)
    if (raw) {
      const saved: Cursor = JSON.parse(raw)
      if (
        Number.isFinite(Date.parse(saved.startedAt)) &&
        Number.isFinite(Date.parse(saved.checkedAt)) &&
        Array.isArray(saved.groups)
      ) {
        return saved
      }
    }
  } catch {
    // Restricted storage and unreadable records both allow a fresh start in this tab.
  }
}

function saveCursor(key: string, cursor: Cursor) {
  try {
    localStorage.setItem(key, JSON.stringify(cursor))
    memory.delete(key)
  } catch {
    memory.set(key, cursor)
  }
}

function advance(previous: Cursor | undefined, { writes, checked_at }: AgentNoteWrites) {
  const startedAt = previous?.startedAt ?? checked_at
  const known = new Set(previous?.groups)
  const fresh = writes.filter(({ group_id, created_at }) => {
    // The overlap window also reaches behind the first check.
    if (!previous || Date.parse(created_at) <= Date.parse(startedAt) || known.has(group_id)) return false
    known.add(group_id)
    return true
  })
  const cursor = {
    startedAt,
    checkedAt: previous && Date.parse(previous.checkedAt) > Date.parse(checked_at) ? previous.checkedAt : checked_at,
    groups: [...fresh.map((write) => write.group_id), ...(previous?.groups ?? [])].slice(0, MAX_GROUPS),
  }
  return { cursor, fresh }
}

function useWriteNotice() {
  const { t } = useTranslation()
  const { notifySuccess, notifyError } = useTaskNotifications()

  return useCallback(
    (write: AgentNoteWrite, sameAccount: () => boolean) => {
      const title = write.title || t('Untitled note')
      let clicked = false
      const undo = async () => {
        if (clicked || !sameAccount()) return
        clicked = true
        let submitted = false
        try {
          const { writes } = await apiService.listAgentNoteWrites(write.created_at)
          if (!sameAccount()) return
          const latest = writes.find((item) => item.group_id === write.group_id)
          if (!latest?.undoable) {
            notifyError(title, t('This note has changed since then. Restore it from version history.'))
            return
          }
          submitted = true
          const result = await apiService.undoCheckpointGroup(write.group_id)
          if (!sameAccount()) return
          publishNoteBodyChanged(write.task_id)
          // A normal restore also reports the previous head in conflicts.
          const version = result.conflicts.find((item) => item.kind === 'note.final')?.previous_head_version
          const message =
            version == null
              ? title
              : t('See version {{version}} of “{{title}}” in history for the note before undo.', { title, version })
          notifySuccess(t('Note restored'), message)
        } catch (error) {
          if (!sameAccount()) return
          const uncertain = submitted && outcomeIsUncertain(error)
          if (uncertain) publishNoteBodyChanged(write.task_id)
          const action = uncertain ? 'Undo result unconfirmed. Check version history.' : 'Could not undo note changes'
          notifyError(title, explainFailure(action, error, t))
        }
      }
      notifySuccess(
        t('Note updated'),
        t('{{writer}} updated “{{title}}”', { writer: write.writer_label || t('External agent'), title }),
        true,
        write.undoable ? { label: t('Undo'), onClick: undo } : undefined,
      )
    },
    [notifySuccess, notifyError, t],
  )
}

export function useAgentNoteWrites() {
  const { t } = useTranslation()
  const { notifySuccess } = useTaskNotifications()
  const notifyWrite = useWriteNotice()
  const tab = useRef<{ key: string; cursor: Cursor }>()

  return useCallback(
    async (isCurrent: () => boolean) => {
      const account = accountSession.getSnapshot()
      if (!account) return
      const key = `skiplec.agentNoteWrites:${encodeURIComponent(account)}`
      const sameAccount = () => accountSession.getSnapshot() === account
      // Each open tab refreshes its own editor even if another tab showed the notice.
      const previous = tab.current?.key === key ? tab.current.cursor : readCursor(key)
      let response: AgentNoteWrites
      try {
        response = await apiService.listAgentNoteWrites(previous?.checkedAt)
      } catch {
        // Keep the cursor for a retry at the next banner refresh.
        return
      }

      const processWrites = () => {
        if (!isCurrent() || !sameAccount()) return
        // Another tab may have claimed a group while this request was in flight.
        const { cursor, fresh } = advance(readCursor(key) ?? previous, response)
        saveCursor(key, cursor)
        const local = advance(previous, response)
        tab.current = { key, cursor: local.cursor }
        for (const write of local.fresh) publishNoteBodyChanged(write.task_id)
        for (const write of fresh.slice(0, MAX_NOTICES)) notifyWrite(write, sameAccount)
        if (fresh.length > MAX_NOTICES) {
          notifySuccess(t('External agents'), t('{{count}} more changes', { count: fresh.length - MAX_NOTICES }))
        }
      }
      // Acquire the lock after the network request so slow checks leave other tabs free.
      try {
        if (navigator.locks?.request) await navigator.locks.request(key, processWrites)
        else processWrites()
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'SecurityError')) throw error
        processWrites()
      }
    },
    [notifySuccess, notifyWrite, t],
  )
}
