const PREFIX = 'skiplec.paper.pending:'
const memory = new Set<string>()

function store(key: string) {
  try {
    localStorage.setItem(key, '1')
    memory.delete(key)
  } catch {
    memory.add(key)
  }
}

function remove(key: string) {
  memory.delete(key)
  try {
    localStorage.removeItem(key)
  } catch {
    // The next server confirmation can clear a key once storage is accessible.
  }
}

function keys() {
  try {
    return [...memory, ...Object.keys(localStorage)]
  } catch {
    // A restricted browser keeps readings for the lifetime of this page.
    return [...memory]
  }
}

export function pendingPaperReading(account: string, paperId: string, createdAt: string) {
  // Uploading the same file after a purge can reuse the paper ID.
  const prefix = PREFIX + [account, paperId, createdAt].map(encodeURIComponent).join(':') + ':'
  // Distinct percentages let a late acknowledgement in another tab remove only the values it covers.
  const keyFor = (value: number) => prefix + Math.round(value * 100)

  function visit(action: (key: string, value: number) => void) {
    for (const key of keys()) {
      if (!key.startsWith(prefix)) continue
      const percent = Number(key.slice(prefix.length))
      if (Number.isInteger(percent) && percent >= 0 && percent <= 100) action(key, percent / 100)
    }
  }

  return {
    read(): number | null {
      let furthest: number | null = null
      visit((_, value) => {
        furthest = Math.max(furthest ?? 0, value)
      })
      return furthest
    },
    record(value: number, previous: number | null) {
      store(keyFor(value))
      if (previous !== null && previous < value) remove(keyFor(previous))
    },
    confirm(saved: number) {
      visit((key, value) => {
        if (value <= saved) remove(key)
      })
    },
  }
}
