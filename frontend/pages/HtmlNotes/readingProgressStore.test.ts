import { getSchema } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { describe, expect, it, vi } from 'vitest'
import { createReadingProgressStore, matchChapters } from './readingProgressStore'
import type { ReadingMeasurement } from './readingProgress'

const titles = (count: number) => Array.from({ length: count }, (_, index) => `Chapter ${index + 1}`)

const measurement = (overrides: Partial<ReadingMeasurement> = {}): ReadingMeasurement => ({
  position: 0,
  furthest: 0,
  titles: titles(3),
  chapters: [],
  ...overrides,
})

describe('reading progress store', () => {
  it('starts empty and names no note', () => {
    const store = createReadingProgressStore()

    expect(store.get()).toEqual({ taskId: null, position: 0, reads: [] })
  })

  it('keeps the furthest read of every chapter and rounds to whole percents', () => {
    const store = createReadingProgressStore()
    store.reset('a')

    store.measure('a', measurement({ position: 0.4, chapters: [{ index: 0, read: 0.5 }, { index: 1, read: 0.123 }] }))
    store.measure('a', measurement({ position: 0.1, chapters: [{ index: 0, read: 0.2 }, { index: 1, read: 0.3 }] }))

    expect(store.get().reads).toEqual([0.5, 0.3, 0])
    expect(store.get().position).toBe(0.1)
  })

  it('ignores measurements of another note', () => {
    const store = createReadingProgressStore()
    store.reset('a')
    const listener = vi.fn()
    store.subscribe(listener)

    store.measure('b', measurement({ chapters: [{ index: 0, read: 1 }] }))

    expect(store.get().reads).toEqual([])
    expect(listener).not.toHaveBeenCalled()
  })

  it('notifies only when something visible changed', () => {
    const store = createReadingProgressStore()
    store.reset('a')
    const listener = vi.fn()
    store.subscribe(listener)

    store.measure('a', measurement({ position: 0.501, chapters: [{ index: 0, read: 0.5 }] }))
    store.measure('a', measurement({ position: 0.5004, chapters: [{ index: 0, read: 0.5001 }] }))

    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('replaces every chapter read with whole percents and leaves the position in place', () => {
    const store = createReadingProgressStore()
    store.reset('a')
    store.measure('a', measurement({ position: 0.4, chapters: [{ index: 0, read: 0.9 }] }), 'v1')

    store.replace('a', [0.4, 0.123, 1], 'v1')

    expect(store.get()).toEqual({ taskId: 'a', position: 0.4, reads: [0.4, 0.12, 1] })
  })

  it('keeps the replaced reads when the same headings are measured again', () => {
    const store = createReadingProgressStore()
    store.reset('a')
    store.measure('a', measurement({ position: 0.4, chapters: [{ index: 0, read: 0.2 }] }), 'v1')
    store.replace('a', [0.2, 0.8, 0], 'v1')

    store.measure('a', measurement({ position: 0.5, chapters: [{ index: 0, read: 0.1 }] }), 'v1')

    expect(store.get().reads).toEqual([0.2, 0.8, 0])
  })

  it('ignores a replacement for another note', () => {
    const store = createReadingProgressStore()
    store.reset('a')
    store.measure('a', measurement({ chapters: [{ index: 0, read: 0.9 }] }), 'v1')
    const listener = vi.fn()
    store.subscribe(listener)

    store.replace('b', [0.1], 'v1')

    expect(store.get().reads).toEqual([0.9, 0, 0])
    expect(listener).not.toHaveBeenCalled()
  })

  it('drops everything when another note opens', () => {
    const store = createReadingProgressStore()
    store.reset('a')
    store.measure('a', measurement({ position: 0.7, chapters: [{ index: 0, read: 1 }] }))

    store.reset('b')

    expect(store.get()).toEqual({ taskId: 'b', position: 0, reads: [] })
  })

  it('follows a note whose chapter count changes', () => {
    const store = createReadingProgressStore()
    store.reset('a')
    store.measure('a', measurement({ titles: titles(3), chapters: [{ index: 2, read: 1 }] }))

    store.measure('a', measurement({ titles: titles(2) }))

    expect(store.get().reads).toEqual([0, 0])
  })

  it('clears old indices when the heading text changes and keeps only this measurement', () => {
    const store = createReadingProgressStore()
    store.reset('a')
    store.measure('a', measurement({ titles: ['A', 'B'], chapters: [{ index: 0, read: 0.95 }, { index: 1, read: 0.4 }] }))

    store.measure('a', measurement({ titles: ['X', 'A', 'B'], chapters: [{ index: 1, read: 0.1 }] }))

    expect(store.get().reads).toEqual([0, 0.1, 0])
  })

  it('tracks a save even when the visible reads stay the same and ignores a late answer', () => {
    const store = createReadingProgressStore()
    const titles = ['Review', 'Review']
    const first = measurement({ titles, chapters: [{ index: 0, read: 0.4 }] })
    store.reset('a')
    store.measure('a', first, 'v1')
    store.measure('a', first, 'v2')
    store.replace('a', [1, 1], 'v1')
    store.measure('a', measurement({ titles, chapters: [{ index: 1, read: 0.2 }] }), 'v2')

    expect(store.get().reads).toEqual([0.4, 0.2])
  })

  it('drops reads from unsaved edits when saving chapters with repeated headings', () => {
    const store = createReadingProgressStore()
    const titles = ['Review', 'Review']
    store.reset('a')
    store.measure('a', measurement({ titles, chapters: [{ index: 0, read: 0.9 }] }), null)
    store.measure('a', measurement({ titles, chapters: [{ index: 1, read: 0.2 }] }), 'v2')

    expect(store.get().reads).toEqual([0, 0.2])
  })

  it('clears reads across a save without an editor document', () => {
    const store = createReadingProgressStore()
    store.reset('a')
    store.measure('a', measurement({ titles: ['A', 'B', 'C'], chapters: [{ index: 0, read: 0.6 }] }), 'v1')

    store.measure('a', measurement({ titles: ['A', 'B', 'C'], chapters: [{ index: 1, read: 0.2 }] }), 'v2')

    expect(store.get().reads).toEqual([0, 0.2, 0])
  })
})

describe('chapters in the last confirmed document', () => {
  const schema = getSchema([StarterKit])
  const view = (bodies: string[], headings = ['A', 'B', 'C'].slice(0, bodies.length)) => measurement({
    titles: headings,
    doc: schema.node('doc', null, bodies.flatMap((body, index) => [
      schema.node('heading', { level: 2 }, schema.text(headings[index])),
      schema.node('paragraph', null, schema.text(body)),
    ])),
  })
  const original = view(['Alpha', 'Beta'])
  const middle = view(['Beta', 'Beta'])
  const swapped = view(['Beta', 'Alpha'])

  function open(first = original, reads = [0.95, 0.3]) {
    const store = createReadingProgressStore()
    store.reset('a')
    store.measure('a', first, 'v1')
    store.replace('a', reads, 'v1')
    const listener = vi.fn()
    store.subscribeChapters('a', listener)
    return { store, listener }
  }

  it('clears both chapters after a swap in two edits, even with a viewport reading', () => {
    const { store, listener } = open()
    store.measure('a', middle)
    expect(store.get().reads).toEqual([0.95, 0.3])
    store.measure('a', { ...swapped, chapters: [{ index: 1, read: 0.1 }] })
    expect(store.get().reads).toEqual([0, 0])
    expect(listener).toHaveBeenLastCalledWith({ digest: 'v1', count: 2, indices: [undefined, undefined] }, undefined)
  })

  it('retains only chapters still matched to the original during a three-step rotation', () => {
    const { store } = open(view(['Alpha', 'Beta', 'Gamma']), [0.95, 0.3, 0.6])
    store.measure('a', view(['Beta', 'Beta', 'Gamma']))
    store.measure('a', view(['Beta', 'Gamma', 'Gamma']))
    expect(store.get().reads).toEqual([0, 0, 0.6])
    store.measure('a', view(['Beta', 'Gamma', 'Alpha']))
    expect(store.get().reads).toEqual([0, 0, 0])
  })

  it('restores confirmed reads including later scrolling when undoing edits', () => {
    const { store, listener } = open()
    store.measure('a', { ...original, chapters: [{ index: 1, read: 0.4 }] }, 'v1')
    store.measure('a', swapped)
    store.measure('a', original)
    expect(store.get().reads).toEqual([0.95, 0.4])
    expect(listener).toHaveBeenLastCalledWith({ digest: 'v1', count: 2, indices: [0, 1] }, undefined)
    store.measure('a', original, 'v1')
    expect(store.get().reads).toEqual([0.95, 0.4])
  })

  it('keeps both chapters while typing in the first heading and body', () => {
    const { store, listener } = open()
    for (const text of ['A', 'Al', 'Alt']) {
      store.measure('a', view([text, 'Beta'], [text, 'B']))
      expect(store.get().reads).toEqual([0.95, 0.3])
      expect(listener).toHaveBeenLastCalledWith({ digest: 'v1', count: 2, indices: [0, 1] }, undefined)
    }
  })

  it('leaves an inserted chapter empty and uses only the current viewport for draft growth', () => {
    const { store, listener } = open()
    const inserted = view(['Intro', 'Alpha', 'Beta'], ['X', 'A', 'B'])
    store.measure('a', { ...inserted, chapters: [{ index: 0, read: 1 }, { index: 2, read: 0.7 }] })
    expect(store.get().reads).toEqual([0, 0.95, 0.7])
    expect(listener).toHaveBeenLastCalledWith({ digest: 'v1', count: 2, indices: [undefined, 0, 1] }, undefined)
    store.measure('a', inserted)
    expect(store.get().reads).toEqual([0, 0.95, 0.3])
  })

  it('changes the baseline only on confirmation, even across multiple saves', () => {
    const { store, listener } = open()
    store.measure('a', middle, 'v2')
    store.measure('a', swapped, 'v3')
    store.replace('a', [1, 1], 'v2')
    expect(store.get().reads).toEqual([0, 0])
    expect(listener).toHaveBeenLastCalledWith({ digest: 'v3', count: 2, indices: [0, 1] }, undefined)
    store.replace('a', [0.3, 0.95], 'v3')
    expect(store.get().reads).toEqual([0.3, 0.95])
    store.measure('a', middle)
    expect(store.get().reads).toEqual([0.3, 0.95])
    expect(listener).toHaveBeenLastCalledWith({ digest: 'v3', count: 2, indices: [0, 1] }, undefined)
  })
})

describe('matchChapters', () => {
  it('pairs repeated content in order only while counts match', () => {
    expect(matchChapters(['A', 'B', 'A'], ['A', 'A', 'B'])).toEqual(new Map([[0, 0], [1, 2], [2, 1]]))
    expect(matchChapters(['A', 'B', 'A'], ['A', 'B'])).toEqual(new Map([[1, 1]]))
  })

  it('leaves a single unmatched chapter unassigned if its index changed', () => {
    expect(matchChapters(['A', 'B'], ['B', 'C'])).toEqual(new Map([[0, 1]]))
  })
})
