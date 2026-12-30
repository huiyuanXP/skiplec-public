import { describe, expect, it } from 'vitest'
import type { ChatSessionSummary } from '../../types'
import { filterSessionsByTitle, groupSessionsByDay } from './chatHistoryGroups'

function session(id: string, updatedAt: Date, title = id): ChatSessionSummary {
  return { id, noteId: 'n', title, messageCount: 1, createdAt: updatedAt.getTime(), updatedAt: updatedAt.getTime() }
}

describe('groupSessionsByDay', () => {
  const now = new Date(2026, 11, 10, 15, 30)

  it('groups by the reader calendar day, keeping the given order inside each group', () => {
    const sessions = [
      session('late-today', new Date(2026, 11, 10, 23, 59)),
      session('early-today', new Date(2026, 11, 10, 0, 0)),
      session('late-yesterday', new Date(2026, 11, 9, 23, 59)),
      session('early-yesterday', new Date(2026, 11, 9, 0, 0)),
      session('day-before', new Date(2026, 11, 8, 23, 59)),
      session('last-year', new Date(2025, 0, 1)),
    ]

    const groups = groupSessionsByDay(sessions, now.getTime())

    expect(groups.map((group) => [group.label, group.sessions.map((s) => s.id)])).toEqual([
      ['Today', ['late-today', 'early-today']],
      ['Yesterday', ['late-yesterday', 'early-yesterday']],
      ['Earlier', ['day-before', 'last-year']],
    ])
  })

  it('omits empty groups and handles no conversations', () => {
    expect(groupSessionsByDay([], now.getTime())).toEqual([])
    const onlyEarlier = groupSessionsByDay([session('old', new Date(2026, 0, 1))], now.getTime())
    expect(onlyEarlier.map((group) => group.label)).toEqual(['Earlier'])
  })

  it('treats a just-after-midnight conversation as Today and the previous evening as Yesterday', () => {
    const justAfterMidnight = new Date(2026, 11, 10, 0, 5)
    const groups = groupSessionsByDay(
      [session('now', justAfterMidnight), session('evening', new Date(2026, 11, 9, 23, 55))],
      justAfterMidnight.getTime(),
    )

    expect(groups.map((group) => group.label)).toEqual(['Today', 'Yesterday'])
  })
})

describe('filterSessionsByTitle', () => {
  const sessions = [
    session('a', new Date(), 'Entropy basics'),
    session('b', new Date(), 'Markov chains'),
    session('c', new Date(), '熵与信息'),
  ]

  it('matches titles by substring, ignoring case and surrounding spaces', () => {
    expect(filterSessionsByTitle(sessions, '  ENTROPY ').map((s) => s.id)).toEqual(['a'])
    expect(filterSessionsByTitle(sessions, '信息').map((s) => s.id)).toEqual(['c'])
    expect(filterSessionsByTitle(sessions, 'zzz')).toEqual([])
  })

  it('returns everything for a blank query', () => {
    expect(filterSessionsByTitle(sessions, '   ')).toHaveLength(3)
  })
})
