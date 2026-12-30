import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export interface ProcessEntry {
  pid: number
  ppid: number
  pgid: number
  state: string
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function readProcessTable(): ProcessEntry[] {
  try {
    const output = execFileSync('ps', ['-eo', 'pid=,ppid=,pgid=,stat='], {
      encoding: 'utf8',
      timeout: 2000,
    })
    const entries: ProcessEntry[] = []
    for (const line of output.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)/.exec(line)
      if (!match) continue
      entries.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), state: match[4] })
    }
    return entries
  } catch {
    return []
  }
}

/**
 * A stable fingerprint for a live process: its kernel start time plus command line.
 * Used before signaling PIDs recorded in files so a restarted daemon never targets a
 * recycled PID that belongs to an unrelated process.
 */
export function readProcessIdentity(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const close = stat.lastIndexOf(')')
    if (close > 0) {
      const fields = stat.slice(close + 2).trim().split(/\s+/)
      const startTicks = fields[19]
      if (startTicks) {
        let command = ''
        try {
          command = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ')
        } catch {
          command = ''
        }
        return `proc:${startTicks}:${command}`
      }
    }
  } catch {
    // Fall through to ps for non-Linux hosts or a process that just exited.
  }
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,command='], {
      encoding: 'utf8',
      timeout: 2000,
    })
      .trim()
      .replace(/\s+/g, ' ')
    if (output) return `ps:${output}`
  } catch {
    // The process is gone.
  }
  return undefined
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3)
    return state !== 'Z'
  } catch {
    return true
  }
}

/** PIDs belonging to the process group led by `rootPid`, plus any descendants of those members. */
export function snapshotProcessTree(rootPid: number): number[] {
  const table = readProcessTable()
  if (!table.length) {
    return isPidAlive(rootPid) ? [rootPid] : []
  }
  const alive = new Map<number, ProcessEntry>()
  for (const entry of table) {
    if (!entry.state.startsWith('Z')) alive.set(entry.pid, entry)
  }
  const found = new Set<number>()
  for (const entry of alive.values()) {
    if (entry.pid === rootPid || entry.pgid === rootPid) found.add(entry.pid)
  }
  let grew = true
  while (grew) {
    grew = false
    for (const entry of alive.values()) {
      if (!found.has(entry.pid) && found.has(entry.ppid)) {
        found.add(entry.pid)
        grew = true
      }
    }
  }
  return [...found]
}

function signalTree(rootPid: number, pids: number[], signal: NodeJS.Signals): void {
  try {
    process.kill(-rootPid, signal)
  } catch {
    // The group may already be gone or rootPid may not lead a group.
  }
  for (const pid of pids) {
    try {
      process.kill(pid, signal)
    } catch {
      // Already exited.
    }
  }
}

/**
 * Terminate a child and all of its descendants. Provider children are spawned detached, so each
 * leads its own process group; a process-group signal plus a descendant sweep catches both shell
 * children and processes that moved groups.
 */
export async function terminateProcessTree(rootPid: number, graceMs = 1000): Promise<void> {
  let pids = snapshotProcessTree(rootPid)
  if (!pids.length) return
  signalTree(rootPid, pids, 'SIGTERM')
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    await sleep(80)
    pids = snapshotProcessTree(rootPid)
    if (!pids.length) return
  }
  signalTree(rootPid, pids, 'SIGKILL')
  const killDeadline = Date.now() + 500
  while (Date.now() < killDeadline) {
    await sleep(50)
    if (!snapshotProcessTree(rootPid).length) return
  }
}

/** Tracks active provider process groups on disk so the supervisor can reap them after a worker crash. */
export class ChildRegistry {
  private readonly entries = new Map<number, string | undefined>()

  constructor(private readonly file: string) {}

  add(pid: number): void {
    this.entries.set(pid, readProcessIdentity(pid))
    this.persist()
  }

  remove(pid: number): void {
    if (this.entries.delete(pid)) this.persist()
  }

  clear(): void {
    if (!this.entries.size) return
    this.entries.clear()
    this.persist()
  }

  snapshot(): number[] {
    return [...this.entries.keys()]
  }

  matchesRecordedIdentity(pid: number): boolean {
    const recorded = this.entries.get(pid)
    if (!recorded) return false
    return readProcessIdentity(pid) === recorded
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.tmp`
      const records = [...this.entries].map(([pid, identity]) => ({ pid, ...(identity ? { identity } : {}) }))
      fs.writeFileSync(tmp, JSON.stringify(records), { mode: 0o600 })
      fs.renameSync(tmp, this.file)
    } catch {
      // The registry is best-effort cleanup metadata.
    }
  }
}

export interface ChildRegistryEntry {
  pid: number
  identity?: string
}

export function readChildRegistry(file: string): ChildRegistryEntry[] {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const entries: ChildRegistryEntry[] = []
    for (const value of parsed) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
      const record = value as Record<string, unknown>
      if (!Number.isInteger(record.pid) || (record.pid as number) <= 0) continue
      entries.push({
        pid: record.pid as number,
        ...(typeof record.identity === 'string' && record.identity ? { identity: record.identity } : {}),
      })
    }
    return entries
  } catch {
    return []
  }
}

export async function reapRecordedChildren(file: string, graceMs = 1000): Promise<void> {
  const entries = readChildRegistry(file)
  await Promise.all(
    entries.map((entry) => {
      if (!entry.identity || readProcessIdentity(entry.pid) !== entry.identity) return Promise.resolve()
      return terminateProcessTree(entry.pid, graceMs)
    }),
  )
  try {
    fs.writeFileSync(file, '[]', { mode: 0o600 })
  } catch {
    // Nothing to clear.
  }
}
