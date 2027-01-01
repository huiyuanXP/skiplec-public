// Seconds per scenario measured in 2026-12 with three parallel groups on an otherwise idle Mac.
// To refresh, run the CI workbench groups and subtract consecutive "Workbench smoke passed"
// timestamps within each group. Update the entry for the later scenario.
// New scenarios use the table average until measured.
export const scenarioSeconds = {
  knowledge: 11,
  'knowledge-occurrences': 15,
  chat: 12,
  'chat-scope': 3,
  'chat-document': 5,
  'chat-resume': 12,
  'chat-default-model': 4,
  outline: 7,
  'database-resume': 23,
  passage: 2,
  split: 3,
  video: 8,
  history: 4,
  toolbar: 1,
  'toolbar-settings': 8,
  'settings-collapse': 3,
  highlight: 19,
  paper: 30,
  'paper-layout': 24,
  'paper-unsaved': 21,
  'paper-folders': 12,
  plugins: 4,
  quiz: 8,
  layout: 30,
  relations: 21,
  'vibe-run': 2,
  'vibe-pending': 8,
  'vibe-return': 16,
  'course-notes': 9,
  'image-preview': 8,
  'note-download': 14,
  'note-tools': 26,
  'note-tool-edges-edit': 15,
  'note-tool-edges-read': 17,
  'note-tables-edit': 8,
  'note-tables-read': 26,
  'note-overlay-scrollbars': 13,
  'long-note': 5,
  'literal-dollar': 16,
  'click-typing': 18,
  'editor-selection': 9,
  'selection-input': 4,
  'mermaid-editing': 11,
  'copy-images': 15,
  fonts: 13, // Includes the quick switcher and quoting a Japanese passage into Chat.
  library: 7,
  panels: 6,
  'reading-status': 3,
}

export function workbenchGroup(names, group, seconds = scenarioSeconds) {
  if (typeof group !== 'string' || !/^[1-9]\d*\/[1-9]\d*$/.test(group)) {
    throw new Error(`Invalid --group "${group}": expected i/n with positive integers, e.g. 2/3`)
  }
  const [part, count] = group.split('/').map(Number)
  if (!Number.isSafeInteger(count) || part > count) {
    throw new Error(`Invalid --group "${group}": expected 1 <= i <= n <= ${Number.MAX_SAFE_INTEGER}`)
  }

  const size = Math.min(count, names.length)
  if (part > size) return []

  const times = Object.values(seconds)
  const average = times.reduce((sum, time) => sum + time, 0) / times.length
  const jobs = names.map((name, index) => ({
    index,
    time: Object.hasOwn(seconds, name) ? seconds[name] : average,
  }))
  jobs.sort((a, b) => b.time - a.time)

  const totals = Array(size).fill(0)
  const assignments = []
  for (const { index, time } of jobs) {
    const lightest = totals.indexOf(Math.min(...totals))
    totals[lightest] += time
    assignments[index] = lightest
  }
  return names.filter((_, index) => assignments[index] === part - 1)
}
