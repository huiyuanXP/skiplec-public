import type diffSequence from 'diff-sequences'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { diffNoteText, diffNoteTextDetailed, diffWords } from './textDiff'

// Cost is asserted as Myers work done, which stays the same on a loaded machine.
const myers = vi.hoisted(() => ({ calls: 0, comparisons: 0 }))
vi.mock('diff-sequences', async (importOriginal) => {
  const actual = await importOriginal<{ default: typeof diffSequence | { default: typeof diffSequence } }>()
  const run = typeof actual.default === 'function' ? actual.default : actual.default.default
  const counted: typeof diffSequence = (aLength, bLength, isCommon, foundSubsequence) => {
    myers.calls++
    run(aLength, bLength, (a, b) => (myers.comparisons++, isCommon(a, b)), foundSubsequence)
  }
  return { default: counted }
})

describe('diffWords', () => {
  it('marks only the changed words and keeps shared words as equal runs', () => {
    expect(diffWords('The cat sat down', 'The dog sat down')).toEqual([
      { kind: 'equal', text: 'The ' },
      { kind: 'remove', text: 'cat' },
      { kind: 'add', text: 'dog' },
      { kind: 'equal', text: ' sat down' },
    ])
  })

  it('returns a single equal run for identical text', () => {
    expect(diffWords('same words', 'same words')).toEqual([{ kind: 'equal', text: 'same words' }])
  })

  it('treats empty sides as pure additions or removals', () => {
    expect(diffWords('', 'new text')).toEqual([{ kind: 'add', text: 'new text' }])
    expect(diffWords('old text', '')).toEqual([{ kind: 'remove', text: 'old text' }])
  })

  it('splits CJK text per character so a one-character edit stays local', () => {
    const runs = diffWords('学习笔记很有用', '学习笔记非常有用')
    const joined = (kind: string) =>
      runs
        .filter((run) => run.kind === kind)
        .map((run) => run.text)
        .join('')
    expect(joined('remove')).toBe('很')
    expect(joined('add')).toBe('非常')
  })

  it('reconstructs both sides from the runs', () => {
    const before = 'Entropy measures disorder in a system.'
    const after = 'Entropy quantifies the disorder of a closed system.'
    const runs = diffWords(before, after)
    const side = (skip: string) =>
      runs
        .filter((run) => run.kind !== skip)
        .map((run) => run.text)
        .join('')
    expect(side('add')).toBe(before)
    expect(side('remove')).toBe(after)
  })
})


describe('diffNoteText', () => {
  beforeEach(() => {
    myers.calls = 0
    myers.comparisons = 0
  })

  function reconstruct(runs: ReturnType<typeof diffNoteText>, skip: 'add' | 'remove'): string {
    return runs
      .filter((run) => run.kind !== skip)
      .map((run) => run.text)
      .join('')
  }

  it('diffs changed line blocks by word and keeps shared lines whole', () => {
    const before = '# Title\n\nParagraph one.\n\nThe cat sat down.\n\nEnd.\n'
    const after = '# Title\n\nParagraph one.\n\nThe dog sat down.\n\nEnd.\n'
    const runs = diffNoteText(before, after)
    expect(runs.filter((run) => run.kind === 'remove').map((run) => run.text).join('')).toBe('cat')
    expect(runs.filter((run) => run.kind === 'add').map((run) => run.text).join('')).toBe('dog')
    expect(runs.some((run) => run.kind === 'equal' && run.text.includes('Paragraph one.'))).toBe(true)
    expect(reconstruct(runs, 'add')).toBe(before)
    expect(reconstruct(runs, 'remove')).toBe(after)
  })

  it('returns one equal run for identical notes and handles empty sides', () => {
    expect(diffNoteText('same\nnote', 'same\nnote')).toEqual([{ kind: 'equal', text: 'same\nnote' }])
    expect(diffNoteText('', 'new\n')).toEqual([{ kind: 'add', text: 'new\n' }])
    expect(diffNoteText('old\n', '')).toEqual([{ kind: 'remove', text: 'old\n' }])
  })

  it('shows changed line blocks over the word token cap as whole lines', () => {
    const before = `${'word '.repeat(1200)}old`
    const after = `${'word '.repeat(1200)}new`
    const runs = diffNoteText(before, after)
    expect(runs).toEqual([
      { kind: 'remove', text: before },
      { kind: 'add', text: after },
    ])
  })

  it('falls back to the whole note over the line limit without running the line diff', () => {
    const lines = Array.from({ length: 10_001 }, (_, index) => `Line ${index} of the note.\n`)
    const before = lines.join('')
    const after = lines.map((line, index) => (index === 0 ? 'Changed first line.\n' : line)).join('')

    const diff = diffNoteTextDetailed(before, after)

    expect(myers.calls).toBe(0)
    expect(diff.wholeNote).toBe(true)
    expect(diff.runs).toEqual([
      { kind: 'remove', text: before },
      { kind: 'add', text: after },
    ])
  })

  it('falls back to the whole note over the edit-distance limit without a full diff', () => {
    const before = Array.from({ length: 2501 }, (_, index) => `old line ${index}\n`).join('')
    const after = Array.from({ length: 2500 }, (_, index) => `new line ${index}\n`).join('')

    const diff = diffNoteTextDetailed(before, after)

    expect(myers.calls).toBe(0)
    expect(diff.wholeNote).toBe(true)
    expect(diff.runs).toEqual([
      { kind: 'remove', text: before },
      { kind: 'add', text: after },
    ])
  })

  it('diffs two notes over 200 KB near their edits only and reconstructs both sides', () => {
    const lines = Array.from(
      { length: 2800 },
      (_, index) => `Section ${index}: entropy measures disorder in a closed system ${'lorem ipsum '.repeat(4)}\n`,
    )
    const before = lines.join('')
    const changed = [...lines]
    changed[12] = changed[12].replace('entropy measures disorder', 'entropy quantifies disorder')
    changed[1400] = `${changed[1400]}An added paragraph about energy.\n`
    changed.splice(2790, 1)
    const after = changed.join('')
    expect(before.length).toBeGreaterThan(200_000)
    expect(after.length).toBeGreaterThan(200_000)

    const runs = diffNoteText(before, after)

    // A full line matrix is about 7.8 million comparisons.
    expect(myers.calls).toBeGreaterThan(0)
    expect(myers.comparisons).toBeLessThan(20_000)
    expect(reconstruct(runs, 'add')).toBe(before)
    expect(reconstruct(runs, 'remove')).toBe(after)
    expect(runs.filter((run) => run.kind === 'remove').map((run) => run.text).join('')).toContain('measures')
    expect(runs.filter((run) => run.kind === 'add').map((run) => run.text).join('')).toContain('quantifies')
    expect(runs.filter((run) => run.kind === 'add').map((run) => run.text).join('')).toContain('An added paragraph')
  })
})
