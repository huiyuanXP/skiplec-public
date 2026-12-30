import { afterEach, describe, expect, it } from 'vitest'
import type { Note } from '../types'
import { loadNoteSortMode, NOTE_SORT_STORAGE_KEY, noteDetails, noteLabel, saveNoteSortMode, sortNotes } from './sidebarNotes'
import { matchesTitle } from './Library/libraryModel'

const note = (id: string, title: string, created: number, modified?: number): Note => ({
  id,
  title,
  htmlContent: '',
  createdAt: new Date(created),
  modifiedAt: modified === undefined ? undefined : new Date(modified),
})

const notes = [note('b', 'Beta 10', 100, 900), note('a', 'alpha', 300, 100), note('c', 'Beta 9', 200, 500)]
const ids = (list: Note[]) => list.map((n) => n.id)

afterEach(() => localStorage.clear())

describe('note labels', () => {
  it('uses a nonblank heading only for the default file name', () => {
    expect(noteLabel({ title: 'note', heading: '  Matrices  ' })).toBe('Matrices')
    expect(noteLabel({ title: 'Lecture 1', heading: 'Matrices' })).toBe('Lecture 1')
    expect(noteLabel({ title: 'Note', heading: 'Matrices' })).toBe('Note')
    expect(noteLabel({ title: 'note', heading: '   ' })).toBe('note')
    expect(noteLabel({ title: 'note', heading: null })).toBe('note')
    expect(noteLabel({ title: 'note' })).toBe('note')
  })

  it('shows only duplicate labels with distinct headings when all headings distinguish them', () => {
    const list = [
      { ...note('x', 'Week 1', 0), heading: '  Vectors ' },
      { ...note('y', '  WEEK 1 ', 0), heading: 'Matrices' },
      { ...note('z', 'note', 0), heading: 'Other' },
    ]
    expect(noteDetails(list, 'en')).toEqual(new Map([['x', 'Vectors'], ['y', 'Matrices']]))
  })

  it('adds the local time only on shared days when headings are missing or repeated', () => {
    const morning = new Date(2026, 5, 10, 9, 0)
    const afternoon = new Date(2026, 5, 10, 13, 0)
    const next = new Date(2026, 5, 11)
    const details = noteDetails([
      note('x', 'note', +morning),
      { ...note('y', 'note', +afternoon), heading: null },
      { ...note('z', 'note', +next), heading: '' },
    ], 'zh-CN')
    expect(details.get('x')).toContain(morning.toLocaleDateString('zh-CN'))
    expect(details.get('x')).toContain('09:00')
    expect(details.get('y')).toContain('13:00')
    expect(details.get('z')).toBe(next.toLocaleDateString('zh-CN'))
  })

  it.each([['Week', 'Intro'], ['Intro', ' intro ']])('falls back to dates for headings %s and %s', (a, b) => {
    const list = [
      { ...note('a', 'Week', 0), heading: a },
      { ...note('b', 'Week', 86400000), heading: b },
    ]
    expect(noteDetails(list, 'en').get('a')).toBe(list[0].createdAt.toLocaleDateString('en'))
  })
})

describe('sortNotes', () => {
  it('sorts by the displayed heading of a default name', () => {
    const list = [note('a', 'Beta', 0), { ...note('b', 'note', 0), heading: 'Alpha' }]
    expect(ids(sortNotes(list, 'name'))).toEqual(['b', 'a'])
  })

  it('keeps the given order in manual mode', () => {
    expect(sortNotes(notes, 'manual')).toBe(notes)
  })

  it('sorts by name, ignoring case and comparing digits numerically', () => {
    expect(ids(sortNotes(notes, 'name'))).toEqual(['a', 'c', 'b'])
  })

  it('puts the most recently modified note first', () => {
    expect(ids(sortNotes(notes, 'modified'))).toEqual(['b', 'c', 'a'])
  })

  it('falls back to the creation time when a note has no modification time', () => {
    const list = [note('x', 'x', 10), note('y', 'y', 50), note('z', 'z', 1, 30)]
    expect(ids(sortNotes(list, 'modified'))).toEqual(['y', 'z', 'x'])
  })

  it('puts the most recently created note first', () => {
    expect(ids(sortNotes(notes, 'created'))).toEqual(['a', 'c', 'b'])
  })

  it('leaves the input untouched', () => {
    const before = ids(notes)
    sortNotes(notes, 'name')
    expect(ids(notes)).toEqual(before)
  })
})

describe('matchesTitle', () => {
  it('matches case-insensitively anywhere in the title', () => {
    expect(matchesTitle('Linear Algebra', 'ALGE')).toBe(true)
    expect(matchesTitle('Linear Algebra', 'calculus')).toBe(false)
  })

  it('ignores surrounding whitespace and matches everything for an empty filter', () => {
    expect(matchesTitle('Linear Algebra', '  linear ')).toBe(true)
    expect(matchesTitle('Linear Algebra', '   ')).toBe(true)
  })
})

describe('stored sort mode', () => {
  it('defaults to manual', () => {
    expect(loadNoteSortMode()).toBe('manual')
  })

  it('restores the saved mode', () => {
    saveNoteSortMode('modified')
    expect(loadNoteSortMode()).toBe('modified')
  })

  it('ignores an unknown stored value', () => {
    localStorage.setItem(NOTE_SORT_STORAGE_KEY, 'sideways')
    expect(loadNoteSortMode()).toBe('manual')
  })
})
