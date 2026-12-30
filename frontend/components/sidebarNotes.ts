/** Shared note labels and sidebar list controls. */

import type { Note } from '../types'
import { sortLibraryItems } from './Library/libraryModel'
import type { SortMode } from './Library/types'

export function noteLabel({ title, heading }: Pick<Note, 'title' | 'heading'>): string {
  return title === 'note' ? heading?.trim() || title : title
}

type NoteSummary = Pick<Note, 'id' | 'title' | 'heading' | 'createdAt'>

/** A duplicate group shares one kind of detail so each row can be compared at a glance. */
export function noteDetails(notes: readonly NoteSummary[], locale?: string): Map<string, string> {
  const normalize = (text: string) => text.trim().toLocaleLowerCase(locale)
  const groups = new Map<string, NoteSummary[]>()
  for (const note of notes) {
    const key = normalize(noteLabel(note))
    const group = groups.get(key)
    if (group) group.push(note)
    else groups.set(key, [note])
  }

  const details = new Map<string, string>()
  let date: Intl.DateTimeFormat | undefined
  let time: Intl.DateTimeFormat | undefined
  for (const [label, group] of groups) {
    if (group.length < 2) continue
    const headings = group.map((note) => note.heading?.trim() ?? '')
    const distinct = new Set(headings.map(normalize))
    if (!distinct.has('') && !distinct.has(label) && distinct.size === group.length) {
      group.forEach((note, index) => details.set(note.id, headings[index]))
      continue
    }

    const counts = new Map<string, number>()
    const days = group.map((note) => {
      date ??= new Intl.DateTimeFormat(locale)
      const day = date.format(note.createdAt)
      counts.set(day, (counts.get(day) ?? 0) + 1)
      return day
    })
    group.forEach((note, index) => {
      const day = days[index]
      if (counts.get(day) === 1) {
        details.set(note.id, day)
      } else {
        time ??= new Intl.DateTimeFormat(locale, { timeStyle: 'medium', hourCycle: 'h23' })
        details.set(note.id, `${day} ${time.format(note.createdAt)}`)
      }
    })
  }
  return details
}

export const NOTE_SORT_MODES = ['manual', 'name', 'modified', 'created'] as const
export type NoteSortMode = SortMode

export const NOTE_SORT_STORAGE_KEY = 'skiplec.notes.sortMode'

export function loadNoteSortMode(): NoteSortMode {
  try {
    const stored = localStorage.getItem(NOTE_SORT_STORAGE_KEY)
    return NOTE_SORT_MODES.find((mode) => mode === stored) ?? 'manual'
  } catch {
    return 'manual'
  }
}

export function saveNoteSortMode(mode: NoteSortMode): void {
  try {
    localStorage.setItem(NOTE_SORT_STORAGE_KEY, mode)
  } catch {
    // The choice then lasts for this session only.
  }
}

/** Orders one group of notes. `manual` keeps the given order (the user's drag order). */
export function sortNotes<T extends Note>(notes: T[], mode: NoteSortMode): T[] {
  return sortLibraryItems(notes, mode, noteLabel)
}
