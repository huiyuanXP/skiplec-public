import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'

import { DaemonError } from './protocol.js'

export const SESSION_TTL_MS = 7 * 24 * 60 * 60_000
export const MAX_SESSIONS = 100

export interface SessionDirs {
  home: string
  provider: string
}

export interface SessionStoreOptions {
  root: string
  maxSessions?: number
  ttlMs?: number
  now?: () => number
}

interface SessionManifest {
  provider: string
  harness_session_id: string
  saved_at: number
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const TMP_MAX_AGE_MS = 60 * 60_000
const DIR_MODE = 0o700
const FILE_MODE = 0o600

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function normalizeExclude(entries: string[]): Set<string> {
  return new Set(entries.map((entry) => path.normalize(entry).replace(/^\.([/\\])/, '')))
}

function isExcluded(relative: string, excluded: Set<string>): boolean {
  if (excluded.size === 0) return false
  let current = path.normalize(relative)
  while (!excluded.has(current)) {
    const parent = path.dirname(current)
    if (parent === current || parent === '.') return false
    current = parent
  }
  return true
}

async function copyRegularFile(srcPath: string, destPath: string): Promise<void> {
  let handle: fsp.FileHandle | undefined
  try {
    handle = await fsp.open(srcPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1) return
    await pipeline(
      handle.createReadStream({ autoClose: false }),
      fs.createWriteStream(destPath, { flags: 'wx', mode: FILE_MODE }),
    )
    await fsp.chmod(destPath, FILE_MODE)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ELOOP') return
    throw error
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function copyDirContents(
  srcDir: string,
  destDir: string,
  base: string,
  excluded: Set<string>,
): Promise<void> {
  const names = await fsp.readdir(srcDir)
  for (const name of names) {
    const srcPath = path.join(srcDir, name)
    const relative = path.relative(base, srcPath)
    if (isExcluded(relative, excluded)) continue
    const stat = await fsp.lstat(srcPath)
    if (stat.isSymbolicLink()) continue
    const destPath = path.join(destDir, name)
    if (stat.isDirectory()) {
      await fsp.mkdir(destPath, { mode: DIR_MODE })
      await fsp.chmod(destPath, DIR_MODE)
      await copyDirContents(srcPath, destPath, base, excluded)
    } else if (stat.isFile()) {
      if (stat.nlink !== 1) continue
      await copyRegularFile(srcPath, destPath)
    }
  }
}

function parseManifest(raw: string): SessionManifest | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null) return null
    const record = value as Record<string, unknown>
    if (typeof record.provider !== 'string') return null
    if (typeof record.harness_session_id !== 'string') return null
    if (typeof record.saved_at !== 'number' || !Number.isFinite(record.saved_at)) return null
    return {
      provider: record.provider,
      harness_session_id: record.harness_session_id,
      saved_at: record.saved_at,
    }
  } catch {
    return null
  }
}

export class SessionStore {
  private readonly root: string
  private readonly maxSessions: number
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options: SessionStoreOptions) {
    this.root = options.root
    this.maxSessions = options.maxSessions ?? MAX_SESSIONS
    this.ttlMs = options.ttlMs ?? SESSION_TTL_MS
    this.now = options.now ?? Date.now
  }

  async restore(id: string, provider: string, dirs: SessionDirs): Promise<string> {
    this.validateId(id)
    const snapshotDir = path.join(this.root, id)
    const manifestPath = path.join(snapshotDir, 'session.json')
    const notFound = () =>
      new DaemonError('session_not_found', `The saved session ${id} is no longer available`)

    let raw: string
    try {
      raw = await fsp.readFile(manifestPath, 'utf8')
    } catch (error) {
      if (isNotFound(error)) throw notFound()
      throw error
    }
    const manifest = parseManifest(raw)
    if (!manifest) throw notFound()
    if (manifest.provider !== provider) throw notFound()
    if (this.now() - manifest.saved_at > this.ttlMs) throw notFound()

    for (const [name, dest] of [
      ['home', dirs.home],
      ['provider', dirs.provider],
    ] as const) {
      const src = path.join(snapshotDir, name)
      try {
        const stat = await fsp.lstat(src)
        if (!stat.isDirectory()) continue
      } catch (error) {
        if (isNotFound(error)) continue
        throw error
      }
      await fsp.mkdir(dest, { recursive: true, mode: DIR_MODE })
      await copyDirContents(src, dest, src, new Set())
    }
    return manifest.harness_session_id
  }

  async save(
    id: string,
    provider: string,
    harnessSessionId: string,
    dirs: SessionDirs,
    exclude: { home: string[]; provider: string[] },
  ): Promise<void> {
    this.validateId(id)
    const tmpDir = path.join(this.root, `.tmp-${crypto.randomBytes(8).toString('hex')}`)
    try {
      await fsp.mkdir(this.root, { recursive: true, mode: DIR_MODE })
      const tmpHome = path.join(tmpDir, 'home')
      const tmpProvider = path.join(tmpDir, 'provider')
      await fsp.mkdir(tmpHome, { recursive: true, mode: DIR_MODE })
      await fsp.mkdir(tmpProvider, { recursive: true, mode: DIR_MODE })
      await fsp.chmod(tmpDir, DIR_MODE)
      await fsp.chmod(tmpHome, DIR_MODE)
      await fsp.chmod(tmpProvider, DIR_MODE)

      const homeStat = await fsp.lstat(dirs.home)
      if (!homeStat.isDirectory() || homeStat.isSymbolicLink()) {
        throw new Error(`Session home is not a directory: ${dirs.home}`)
      }
      const providerStat = await fsp.lstat(dirs.provider)
      if (!providerStat.isDirectory() || providerStat.isSymbolicLink()) {
        throw new Error(`Session provider directory is not a directory: ${dirs.provider}`)
      }

      await copyDirContents(
        dirs.home,
        tmpHome,
        dirs.home,
        normalizeExclude(exclude.home),
      )
      await copyDirContents(
        dirs.provider,
        tmpProvider,
        dirs.provider,
        normalizeExclude(exclude.provider),
      )

      const manifest: SessionManifest = {
        provider,
        harness_session_id: harnessSessionId,
        saved_at: this.now(),
      }
      await fsp.writeFile(
        path.join(tmpDir, 'session.json'),
        `${JSON.stringify(manifest)}\n`,
        { mode: FILE_MODE, flag: 'wx' },
      )
      await fsp.chmod(path.join(tmpDir, 'session.json'), FILE_MODE)

      const target = path.join(this.root, id)
      let backup: string | undefined
      try {
        await fsp.lstat(target)
        backup = path.join(
          this.root,
          `.tmp-replace-${crypto.randomBytes(8).toString('hex')}`,
        )
        await fsp.rename(target, backup)
      } catch (error) {
        if (!isNotFound(error)) throw error
      }
      try {
        await fsp.rename(tmpDir, target)
      } catch (error) {
        if (backup) await fsp.rename(backup, target).catch(() => undefined)
        throw error
      }
      if (backup) await fsp.rm(backup, { recursive: true, force: true }).catch(() => undefined)
    } catch (error) {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }

    await this.cleanup().catch(() => undefined)
  }

  private validateId(id: string): void {
    if (!ID_PATTERN.test(id)) {
      throw new DaemonError(
        'invalid_request',
        `Invalid session id: expected 1-64 characters of [A-Za-z0-9_-]`,
      )
    }
  }

  private async cleanup(): Promise<void> {
    const now = this.now()
    let names: string[]
    try {
      names = await fsp.readdir(this.root)
    } catch {
      return
    }

    const snapshots: { name: string; savedAt: number }[] = []
    for (const name of names) {
      const full = path.join(this.root, name)
      if (name.startsWith('.tmp-')) {
        try {
          const stat = await fsp.lstat(full)
          if (now - stat.mtimeMs > TMP_MAX_AGE_MS) {
            await fsp.rm(full, { recursive: true, force: true })
          }
        } catch {
          // Cleanup failures do not affect the saved session.
        }
        continue
      }
      try {
        const raw = await fsp.readFile(path.join(full, 'session.json'), 'utf8')
        const manifest = parseManifest(raw)
        if (manifest) {
          snapshots.push({ name, savedAt: manifest.saved_at })
        } else {
          const stat = await fsp.lstat(full)
          snapshots.push({ name, savedAt: stat.mtimeMs })
        }
      } catch {
        try {
          const stat = await fsp.lstat(full)
          snapshots.push({ name, savedAt: stat.mtimeMs })
        } catch {
          // Entry disappeared; nothing to clean.
        }
      }
    }

    for (const snapshot of snapshots) {
      if (now - snapshot.savedAt > this.ttlMs) {
        await fsp
          .rm(path.join(this.root, snapshot.name), { recursive: true, force: true })
          .catch(() => undefined)
      }
    }

    const remaining = snapshots
      .filter((snapshot) => now - snapshot.savedAt <= this.ttlMs)
      .sort((a, b) => a.savedAt - b.savedAt)
    while (remaining.length > this.maxSessions) {
      const oldest = remaining.shift()
      if (!oldest) break
      await fsp
        .rm(path.join(this.root, oldest.name), { recursive: true, force: true })
        .catch(() => undefined)
    }
  }
}
