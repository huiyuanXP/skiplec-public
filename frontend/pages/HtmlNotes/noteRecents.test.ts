import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fuzzyMatchNotes,
  fuzzyScore,
  LAST_NOTE_BY_COURSE_STORAGE_KEY,
  lastNoteOfCourse,
  loadRecentNotes,
  loadRecentSearches,
  RECENT_NOTES_STORAGE_KEY,
  RECENT_SEARCHES_STORAGE_KEY,
  recordLastNoteOfCourse,
  recordRecentNote,
  recordRecentSearch,
} from './noteRecents'
import type { HtmlNoteView } from './types'

const note = (id: string, title: string): HtmlNoteView =>
  ({ id, taskId: id, fileName: `${title}.md`, title, noteType: 'markdown' }) as HtmlNoteView

beforeEach(() => localStorage.clear())

describe('fuzzyScore', () => {
  it('matches case-insensitively and rejects non-matches and blank queries', () => {
    expect(fuzzyScore('NEURO', 'Neuroscience')).not.toBeNull()
    expect(fuzzyScore('xyz', 'Neuroscience')).toBeNull()
    expect(fuzzyScore('  ', 'Neuroscience')).toBeNull()
  })

  it('matches characters in order across the title', () => {
    expect(fuzzyScore('nsc', 'Neuroscience')).not.toBeNull()
    expect(fuzzyScore('ncs', 'Neuroscience')).toBeNull()
  })

  it('ranks substring above scattered matches, and earlier or word-start matches higher', () => {
    const substring = fuzzyScore('brain', 'My brain notes') as number
    const scattered = fuzzyScore('brain', 'Basic RAINy Notes') as number
    expect(substring).toBeGreaterThan(fuzzyScore('bn', 'brain notes') as number)
    expect(fuzzyScore('brain', 'brain stem') as number).toBeGreaterThan(substring)
    expect(substring).toBeGreaterThan(fuzzyScore('brain', 'Mybrain notes') as number)
    expect(scattered).not.toBeNull()
  })
})

describe('fuzzyMatchNotes', () => {
  it('orders by score, keeps input order on ties and honours the limit', () => {
    const notes = [note('1', 'Lecture on brains'), note('2', 'Brain basics'), note('3', 'Brain notes'), note('4', 'Cooking')]
    expect(fuzzyMatchNotes(notes, 'brain').map((n) => n.id)).toEqual(['2', '3', '1'])
    expect(fuzzyMatchNotes(notes, 'brain', 1).map((n) => n.id)).toEqual(['2'])
    expect(fuzzyMatchNotes(notes, 'zzz')).toEqual([])
  })
})

describe('recent notes', () => {
  it('lists the most recently opened first without duplicates', () => {
    const notes = [note('a', 'A'), note('b', 'B'), note('c', 'C')]
    recordRecentNote(notes[0])
    recordRecentNote(notes[1])
    recordRecentNote(notes[2])
    recordRecentNote(notes[0])
    expect(loadRecentNotes(notes).map((n) => n.id)).toEqual(['a', 'c', 'b'])
  })

  it('keeps at most 10 and skips notes that no longer exist', () => {
    const notes = Array.from({ length: 12 }, (_, i) => note(`n${i}`, `Note ${i}`))
    notes.forEach(recordRecentNote)
    expect(JSON.parse(localStorage.getItem(RECENT_NOTES_STORAGE_KEY) as string)).toHaveLength(10)
    expect(loadRecentNotes(notes.slice(5)).map((n) => n.id)).toEqual(['n11', 'n10', 'n9', 'n8', 'n7', 'n6', 'n5'])
  })

  it('ignores corrupt stored data', () => {
    localStorage.setItem(RECENT_NOTES_STORAGE_KEY, '{not json')
    expect(loadRecentNotes([note('a', 'A')])).toEqual([])
    localStorage.setItem(RECENT_NOTES_STORAGE_KEY, JSON.stringify([1, null, { taskId: 'a' }, { taskId: 'a', fileName: 'A.md' }]))
    expect(loadRecentNotes([note('a', 'A')]).map((n) => n.id)).toEqual(['a'])
  })
})

describe('last note by course', () => {
  const inCourse = (taskId: string, courseId: string | null = null): HtmlNoteView =>
    ({ ...note(taskId, taskId), courseId }) as HtmlNoteView

  it('records and reads the last note of each course separately', () => {
    const a = inCourse('a', 'c1')
    const b = inCourse('b', 'c1')
    const c = inCourse('c', 'c2')
    const u = inCourse('u')
    const notes = [a, b, c, u]

    recordLastNoteOfCourse(notes, 'c1', 'a')
    recordLastNoteOfCourse(notes, 'c2', 'c')
    recordLastNoteOfCourse(notes, 'c1', 'b')
    recordLastNoteOfCourse(notes, null, 'u')

    expect(lastNoteOfCourse(notes, 'c1')?.taskId).toBe('b')
    expect(lastNoteOfCourse(notes, 'c2')?.taskId).toBe('c')
    expect(lastNoteOfCourse(notes, null)?.taskId).toBe('u')
    expect(JSON.parse(localStorage.getItem(LAST_NOTE_BY_COURSE_STORAGE_KEY) as string)).toEqual({
      c1: 'b',
      c2: 'c',
      '': 'u',
    })
  })

  it('finds the recorded note by task id after a rename', () => {
    const a = inCourse('a', 'c1')
    recordLastNoteOfCourse([a], 'c1', 'a')
    const renamed = { ...a, fileName: 'Renamed.md', title: 'Renamed' }
    expect(lastNoteOfCourse([renamed], 'c1')?.taskId).toBe('a')
  })

  it('ignores a recorded note that left its course or the list', () => {
    const a = inCourse('a', 'c1')
    const b = inCourse('b', 'c1')
    recordLastNoteOfCourse([a, b], 'c1', 'a')

    expect(lastNoteOfCourse([b], 'c1')).toBeUndefined()
    expect(lastNoteOfCourse([{ ...a, courseId: 'c2' }, b], 'c1')).toBeUndefined()
    expect(lastNoteOfCourse([a], 'c2')).toBeUndefined()
    expect(lastNoteOfCourse([], 'c1')).toBeUndefined()
  })

  it('migrates the recent notes once, taking the first listed note of each course', () => {
    const a = inCourse('a', 'c1')
    const a2 = inCourse('a2', 'c1')
    const b = inCourse('b', 'c2')
    const u = inCourse('u')
    const notes = [a, a2, b, u]
    for (const entry of [a, a2, b, u]) recordRecentNote(entry)

    expect(lastNoteOfCourse(notes, 'c1')?.taskId).toBe('a2')
    expect(lastNoteOfCourse(notes, 'c2')?.taskId).toBe('b')
    expect(lastNoteOfCourse(notes, null)?.taskId).toBe('u')
    expect(JSON.parse(localStorage.getItem(LAST_NOTE_BY_COURSE_STORAGE_KEY) as string)).toEqual({
      c1: 'a2',
      c2: 'b',
      '': 'u',
    })

    recordRecentNote(a)
    expect(lastNoteOfCourse(notes, 'c1')?.taskId).toBe('a2')
  })

  it('uses an existing per-course record instead of the recent notes', () => {
    const a = inCourse('a', 'c1')
    const b = inCourse('b', 'c1')
    recordRecentNote(a)
    localStorage.setItem(LAST_NOTE_BY_COURSE_STORAGE_KEY, JSON.stringify({ c1: 'b' }))

    expect(lastNoteOfCourse([a, b], 'c1')?.taskId).toBe('b')
  })

  it('treats corrupt records as empty', () => {
    const a = inCourse('a', 'c1')
    for (const raw of ['{not json', '[]', '"c1"', 'null']) {
      localStorage.setItem(LAST_NOTE_BY_COURSE_STORAGE_KEY, raw)
      expect(lastNoteOfCourse([a], 'c1')).toBeUndefined()
    }
    localStorage.setItem(LAST_NOTE_BY_COURSE_STORAGE_KEY, JSON.stringify({ c1: 'a', c2: 5 }))
    expect(lastNoteOfCourse([a], 'c1')?.taskId).toBe('a')
    expect(lastNoteOfCourse([a], 'c2')).toBeUndefined()
  })

  it('keeps the page working when localStorage throws', () => {
    const a = inCourse('a', 'c1')
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    try {
      expect(lastNoteOfCourse([a], 'c1')).toBeUndefined()
      expect(() => recordLastNoteOfCourse([a], 'c1', 'a')).not.toThrow()
    } finally {
      vi.restoreAllMocks()
    }
  })
})

describe('recent searches', () => {
  it('records trimmed queries newest first, moves repeats up and caps at 8', () => {
    for (const q of ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']) recordRecentSearch('first', q)
    recordRecentSearch('first', '  five ')
    recordRecentSearch('first', '   ')
    expect(loadRecentSearches('first')).toEqual(['five', 'nine', 'eight', 'seven', 'six', 'four', 'three', 'two'])
  })

  it('ignores corrupt stored data', () => {
    localStorage.setItem(RECENT_SEARCHES_STORAGE_KEY, JSON.stringify(['ok', 3, '', null]))
    expect(loadRecentSearches('first')).toEqual(['ok'])
  })
})
