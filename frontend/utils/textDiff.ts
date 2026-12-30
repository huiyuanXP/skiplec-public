import diffSequence from 'diff-sequences'

export type DiffKind = 'equal' | 'add' | 'remove'

export interface DiffRun {
  kind: DiffKind
  text: string
}

// A word, one CJK character, a whitespace run, or one punctuation mark.
const TOKEN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}_]+|\s+|[^\s\p{L}\p{N}_]/gu

// A changed line block below this token count gets word-level detail; larger blocks are shown as lines.
const WORD_DIFF_TOKEN_LIMIT = 2000
// Very large notes or edits are shown as the whole note removed and added instead of running Myers.
export const MAX_NOTE_DIFF_LINES = 20_000
export const MAX_NOTE_DIFF_EDITS = 5_000

export interface NoteTextDiff {
  runs: DiffRun[]
  wholeNote: boolean
}

function tokenize(text: string): string[] {
  return text.match(TOKEN) ?? []
}

function tokenizeUpTo(text: string, limit: number): string[] | null {
  const tokens: string[] = []
  for (const match of text.matchAll(TOKEN)) {
    if (tokens.length >= limit) return null
    tokens.push(match[0])
  }
  return tokens
}

function pushRun(runs: DiffRun[], kind: DiffKind, text: string): void {
  if (!text) return
  const last = runs[runs.length - 1]
  if (last?.kind === kind) last.text += text
  else runs.push({ kind, text })
}

function tokenRuns(a: string[], b: string[]): DiffRun[] {
  const runs: DiffRun[] = []
  let aPos = 0
  let bPos = 0
  const append = (kind: DiffKind, tokens: string[], from: number, to: number) => {
    if (to > from) pushRun(runs, kind, tokens.slice(from, to).join(''))
  }
  diffSequence(
    a.length,
    b.length,
    (i, j) => a[i] === b[j],
    (common, aCommon, bCommon) => {
      append('remove', a, aPos, aCommon)
      append('add', b, bPos, bCommon)
      append('equal', a, aCommon, aCommon + common)
      aPos = aCommon + common
      bPos = bCommon + common
    },
  )
  append('remove', a, aPos, a.length)
  append('add', b, bPos, b.length)
  return runs
}

/** Word-level diff of two texts: longest-common-subsequence over tokens, merged into runs. */
export function diffWords(before: string, after: string): DiffRun[] {
  const a = tokenize(before)
  const b = tokenize(after)
  // lcs[i][j] is the common-subsequence length of a[i..] and b[j..].
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }

  const removed: DiffRun[] = []
  const added: DiffRun[] = []
  const runs: DiffRun[] = []
  // Pending removals and additions flush as "remove then add" before the next shared token.
  const flush = () => {
    for (const run of removed) pushRun(runs, run.kind, run.text)
    for (const run of added) pushRun(runs, run.kind, run.text)
    removed.length = 0
    added.length = 0
  }
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      flush()
      pushRun(runs, 'equal', a[i])
      i++
      j++
    } else if (j < b.length && (i === a.length || lcs[i][j + 1] >= lcs[i + 1][j])) {
      pushRun(added, 'add', b[j++])
    } else {
      pushRun(removed, 'remove', a[i++])
    }
  }
  flush()
  return runs
}

function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function appendChangedBlock(runs: DiffRun[], removedLines: string[], addedLines: string[]): void {
  const before = removedLines.join('')
  const after = addedLines.join('')
  const beforeTokens = tokenizeUpTo(before, WORD_DIFF_TOKEN_LIMIT)
  const afterTokens = beforeTokens
    ? tokenizeUpTo(after, WORD_DIFF_TOKEN_LIMIT - beforeTokens.length)
    : null
  if (beforeTokens && afterTokens) {
    for (const run of tokenRuns(beforeTokens, afterTokens)) pushRun(runs, run.kind, run.text)
    return
  }
  pushRun(runs, 'remove', before)
  pushRun(runs, 'add', after)
}

function withinEditLimit(a: string[], b: string[], max: number): boolean {
  const n = a.length
  const m = b.length
  if (Math.abs(n - m) > max) return false
  const offset = max + 1
  const furthest = new Int32Array(2 * max + 3)
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && furthest[offset + k - 1] < furthest[offset + k + 1])) {
        x = furthest[offset + k + 1]
      } else {
        x = furthest[offset + k - 1] + 1
      }
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      furthest[offset + k] = x
      if (x >= n && y >= m) return true
    }
  }
  return false
}

function wholeNoteRuns(before: string, after: string): DiffRun[] {
  const runs: DiffRun[] = []
  pushRun(runs, 'remove', before)
  pushRun(runs, 'add', after)
  return runs
}

/**
 * Diff of two whole notes with the fallback flag: line-level Myers first, then word-level detail
 * only inside changed line blocks small enough for the word token budget. Notes over the line
 * or edit-distance limits skip Myers and render the whole note as removed and added.
 */
export function diffNoteTextDetailed(before: string, after: string): NoteTextDiff {
  if (before === after) {
    return { runs: before ? [{ kind: 'equal', text: before }] : [], wholeNote: false }
  }
  const a = splitLines(before)
  const b = splitLines(after)
  if (a.length + b.length > MAX_NOTE_DIFF_LINES || !withinEditLimit(a, b, MAX_NOTE_DIFF_EDITS)) {
    return { runs: wholeNoteRuns(before, after), wholeNote: true }
  }
  const runs: DiffRun[] = []
  let aPos = 0
  let bPos = 0
  const flushGap = (aEnd: number, bEnd: number) => {
    const removed = a.slice(aPos, aEnd)
    const added = b.slice(bPos, bEnd)
    if (removed.length === 0 && added.length === 0) return
    if (removed.length === 0) {
      pushRun(runs, 'add', added.join(''))
      return
    }
    if (added.length === 0) {
      pushRun(runs, 'remove', removed.join(''))
      return
    }
    appendChangedBlock(runs, removed, added)
  }
  diffSequence(
    a.length,
    b.length,
    (i, j) => a[i] === b[j],
    (common, aCommon, bCommon) => {
      flushGap(aCommon, bCommon)
      if (common > 0) pushRun(runs, 'equal', a.slice(aCommon, aCommon + common).join(''))
      aPos = aCommon + common
      bPos = bCommon + common
    },
  )
  flushGap(a.length, b.length)
  return { runs, wholeNote: false }
}

/** Diff of two whole notes, returning only its runs. */
export function diffNoteText(before: string, after: string): DiffRun[] {
  return diffNoteTextDetailed(before, after).runs
}
