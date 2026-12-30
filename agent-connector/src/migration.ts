import fs from 'node:fs'
import path from 'node:path'

import { DaemonError } from './protocol.js'
import { writeSecretFile } from './state.js'

/** Marker recording the completed layout migration; its presence makes later starts skip migration. */
export const LAYOUT_MIGRATION_MARKER = 'layout-migration-v2.json'
export const LAYOUT_MIGRATION_VERSION = 2
export const HARNESS_HOME_MIGRATION_MARKER = 'layout-migration-v3.json'
export const HARNESS_HOME_MIGRATION_VERSION = 3

export interface LayoutMigrationOptions {
  stateDir: string
  credentialFile: string
}

export interface LayoutMigrationResult {
  migrated: boolean
  credentialMoved: boolean
  removedEmptyCwd: boolean
}

function pathExists(file: string): boolean {
  try {
    fs.lstatSync(file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function credentialValue(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8').trim()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function removeLegacyPath(target: string): boolean {
  if (!pathExists(target)) return false
  const stat = fs.lstatSync(target)
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    fs.rmSync(target, { recursive: true, force: true })
  } else {
    fs.unlinkSync(target)
  }
  return true
}

function moveCredential(source: string, target: string): void {
  const parent = path.dirname(target)
  const parentExisted = fs.existsSync(parent)
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
  if (!parentExisted) {
    try {
      fs.chmodSync(parent, 0o700)
    } catch {
      // A restricted mount may reject chmod; the owner keeps the existing permissions.
    }
  }
  try {
    fs.renameSync(source, target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL)
    fs.unlinkSync(source)
  }
  fs.chmodSync(target, 0o600)
}

/**
 * Move the pre-sandbox daemon layout to the current one once. The legacy credential at
 * `<stateDir>/daemon-credential` moves to `<stateDir>/credential/daemon-credential` (or the
 * configured credential path), keeping its value and permissions, and the obsolete
 * `<stateDir>/empty-cwd` directory is removed. A marker file records completion so repeated
 * starts and later files at legacy paths leave the migrated state alone.
 */
export function migrateLegacyDaemonLayout(options: LayoutMigrationOptions): LayoutMigrationResult {
  const stateDir = path.resolve(options.stateDir)
  const markerFile = path.join(stateDir, LAYOUT_MIGRATION_MARKER)
  if (pathExists(markerFile)) return { migrated: false, credentialMoved: false, removedEmptyCwd: false }

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const legacyCredential = path.join(stateDir, 'daemon-credential')
  const credentialFile = path.resolve(options.credentialFile)
  let credentialMoved = false

  if (pathExists(legacyCredential)) {
    const stat = fs.lstatSync(legacyCredential)
    if (!stat.isFile() && !stat.isSymbolicLink()) {
      throw new DaemonError('internal', `Legacy daemon credential path is not a file: ${legacyCredential}`)
    }
    if (credentialFile === legacyCredential) {
      try {
        fs.chmodSync(credentialFile, 0o600)
      } catch {
        // A restricted mount may reject chmod; the owner keeps the existing permissions.
      }
    } else {
      const legacyValue = credentialValue(legacyCredential) ?? ''
      const targetValue = credentialValue(credentialFile)
      const targetValid = targetValue !== undefined && targetValue.length >= 16
      if (legacyValue.length >= 16) {
        if (!targetValid) {
          if (pathExists(credentialFile)) removeLegacyPath(credentialFile)
          moveCredential(legacyCredential, credentialFile)
          credentialMoved = true
        } else {
          removeLegacyPath(legacyCredential)
        }
      } else if (targetValid) {
        removeLegacyPath(legacyCredential)
      } else {
        throw new DaemonError(
          'internal',
          `Legacy daemon credential is empty or too short at ${legacyCredential}; remove it before starting the daemon`,
        )
      }
    }
  }

  const removedEmptyCwd = removeLegacyPath(path.join(stateDir, 'empty-cwd'))
  writeSecretFile(
    markerFile,
    `${JSON.stringify({ version: LAYOUT_MIGRATION_VERSION, credential_layout: 'credential-directory' }, null, 2)}\n`,
  )
  return { migrated: true, credentialMoved, removedEmptyCwd }
}

export interface HarnessHomeMigrationResult {
  migrated: boolean
  removedClaudeHome: boolean
  removedCodexHome: boolean
}

/**
 * Remove the superseded daemon-managed harness home directories once. Provider credentials now live as
 * per-run writable copies inside the sandbox run directory, so `<stateDir>/claude-home` and
 * `<stateDir>/codex-home` (which only held login symlinks) are removed with a one-time marker.
 */
export function migrateLegacyHarnessHomes(stateDir: string): HarnessHomeMigrationResult {
  const resolvedStateDir = path.resolve(stateDir)
  const markerFile = path.join(resolvedStateDir, HARNESS_HOME_MIGRATION_MARKER)
  if (pathExists(markerFile)) {
    return { migrated: false, removedClaudeHome: false, removedCodexHome: false }
  }
  fs.mkdirSync(resolvedStateDir, { recursive: true, mode: 0o700 })
  const removedClaudeHome = removeLegacyPath(path.join(resolvedStateDir, 'claude-home'))
  const removedCodexHome = removeLegacyPath(path.join(resolvedStateDir, 'codex-home'))
  writeSecretFile(
    markerFile,
    `${JSON.stringify({ version: HARNESS_HOME_MIGRATION_VERSION, provider_credentials: 'per-run-copy' }, null, 2)}\n`,
  )
  return { migrated: true, removedClaudeHome, removedCodexHome }
}
