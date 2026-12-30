import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { DaemonError } from './protocol.js'

/**
 * Load the daemon credential, creating a random one with mode 0600 when absent.
 * The value is returned only to the caller; it is never logged or embedded in responses.
 */
export function ensureCredential(file: string): string {
  const dir = path.dirname(file)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    fs.chmodSync(dir, 0o700)
  } catch {
    // A restricted mount may reject chmod; the owner keeps the existing permissions.
  }
  try {
    const existing = fs.readFileSync(file, 'utf8').trim()
    if (existing.length >= 16) {
      try {
        fs.chmodSync(file, 0o600)
      } catch {
        // A read-only mount cannot be chmodded; the owner keeps the existing permissions.
      }
      return existing
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const token = crypto.randomBytes(32).toString('base64url')
  try {
    fs.writeFileSync(file, `${token}\n`, { mode: 0o600, flag: 'wx' })
    return token
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const existing = fs.readFileSync(file, 'utf8').trim()
    if (existing.length < 16) throw new DaemonError('internal', 'Credential file is empty or too short')
    fs.chmodSync(file, 0o600)
    return existing
  }
}

export function readCredential(file: string): string {
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8').trim()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new DaemonError(
        'unauthorized',
        'Skiplec daemon is not configured: the credential file is missing on the client side; start the daemon with `npm run -s skiplec -- daemon start`',
      )
    }
    throw error
  }
  if (!raw) throw new DaemonError('unauthorized', 'Daemon credential file is empty')
  return raw
}
