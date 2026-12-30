import type { ChatSessionSummary } from '../../types'

export type HistoryGroupLabel = 'Today' | 'Yesterday' | 'Earlier'

export interface HistoryGroup {
  readonly label: HistoryGroupLabel
  readonly sessions: ReadonlyArray<ChatSessionSummary>
}

function startOfDay(timestamp: number): number {
  const day = new Date(timestamp)
  day.setHours(0, 0, 0, 0)
  return day.getTime()
}

/**
 * Splits conversations (most recently updated first) into Today / Yesterday / Earlier by the reader's calendar
 * day, dropping empty groups.
 */
export function groupSessionsByDay(
  sessions: ReadonlyArray<ChatSessionSummary>,
  now: number = Date.now(),
): HistoryGroup[] {
  const today = startOfDay(now)
  const yesterday = startOfDay(today - 1)
  const groups: Record<HistoryGroupLabel, ChatSessionSummary[]> = { Today: [], Yesterday: [], Earlier: [] }
  for (const session of sessions) {
    const day = startOfDay(session.updatedAt)
    groups[day >= today ? 'Today' : day === yesterday ? 'Yesterday' : 'Earlier'].push(session)
  }
  return (['Today', 'Yesterday', 'Earlier'] as const)
    .filter((label) => groups[label].length > 0)
    .map((label) => ({ label, sessions: groups[label] }))
}

/** Conversations whose title contains `query`, ignoring case and surrounding spaces. */
export function filterSessionsByTitle(
  sessions: ReadonlyArray<ChatSessionSummary>,
  query: string,
): ReadonlyArray<ChatSessionSummary> {
  const needle = query.trim().toLowerCase()
  return needle ? sessions.filter((session) => session.title.toLowerCase().includes(needle)) : sessions
}
