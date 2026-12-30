import fs from 'node:fs'
import path from 'node:path'

export interface DaemonStateFile {
  supervisor_pid: number
  worker_pid: number
  supervisor_identity?: string
  worker_identity?: string
  port: number
  listen_hosts: string[]
  listen_addresses: string[]
  started_at: string
  protocol_version: number
  version: string
}

function ensureDir(file: string): void {
  const dir = path.dirname(file)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
}

export function writeSecretFile(file: string, content: string): void {
  ensureDir(file)
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, content, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

export function readPidFile(file: string): number | undefined {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim()
    const pid = Number(raw)
    return Number.isInteger(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

export function writePidFile(file: string, pid: number): void {
  writeSecretFile(file, `${pid}\n`)
}

export function readStateFile(file: string): DaemonStateFile | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const record = parsed as Record<string, unknown>
    if (!Number.isInteger(record.worker_pid) || !Number.isInteger(record.supervisor_pid) || !Number.isInteger(record.port)) {
      return undefined
    }
    return parsed as DaemonStateFile
  } catch {
    return undefined
  }
}

export function writeStateFile(file: string, state: DaemonStateFile): void {
  writeSecretFile(file, `${JSON.stringify(state, null, 2)}\n`)
}

export function removeFileIfExists(file: string): void {
  try {
    fs.unlinkSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}
