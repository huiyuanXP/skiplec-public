import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DEFAULT_RUN_PROVIDER_WRITE_LIMIT_BYTES, DEFAULT_RUN_WRITE_LIMIT_BYTES } from './policy.js'

export const DEFAULT_PORT = 17890
export const DEFAULT_MAX_CONCURRENCY = 2
export const DEFAULT_TIMEOUT_SEC = 600
export const MAX_BODY_BYTES = 16 * 1024 * 1024

export interface DaemonConfig {
  stateDir: string
  credentialFile: string
  pidFile: string
  stateFile: string
  childrenFile: string
  logFile: string
  providersFile: string
  port: number
  listenHosts: string[]
  maxConcurrency: number
  defaultTimeoutSec: number
  claudeBin: string
  codexBin: string
  agyBin: string
  sandboxBin?: string
  maxBodyBytes: number
  runWriteLimitBytes: number
  runProviderWriteLimitBytes: number
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback
  const value = Number(raw.trim())
  if (!Number.isInteger(value) || value < 1 || value > 65535) return fallback
  return value
}

function parsePositiveInt(raw: string | undefined, fallback: number, min = 1): number {
  if (!raw || !raw.trim()) return fallback
  const value = Number(raw.trim())
  if (!Number.isFinite(value) || value < min) return fallback
  return Math.floor(value)
}

function isExecutableFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

function findOnPath(name: string, rawPath: string | undefined): string | undefined {
  for (const dir of (rawPath ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name)
    if (isExecutableFile(candidate)) return path.resolve(candidate)
  }
  return undefined
}

function resolveAgyBin(env: NodeJS.ProcessEnv, home: string): string {
  const explicit = env.SKIPLEC_AGY_BIN?.trim()
  if (explicit) return path.resolve(explicit)
  return findOnPath('agy', env.PATH) ?? path.join(home, '.local', 'bin', 'agy')
}

function parseListenHosts(raw: string | undefined): string[] {
  const hosts = (raw || '127.0.0.1')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  return hosts.length ? [...new Set(hosts)] : ['127.0.0.1']
}

export function resolveConfig(env: NodeJS.ProcessEnv = process.env): DaemonConfig {
  const home = os.homedir()
  const stateDir = path.resolve(env.SKIPLEC_DAEMON_STATE_DIR?.trim() || path.join(home, '.skiplec'))
  const credentialFile = path.resolve(
    env.SKIPLEC_DAEMON_CREDENTIAL_FILE?.trim() || path.join(stateDir, 'credential', 'daemon-credential'),
  )
  const sandboxBin = env.SKIPLEC_SANDBOX_BIN?.trim()
  return {
    stateDir,
    credentialFile,
    pidFile: path.join(stateDir, 'daemon.pid'),
    stateFile: path.join(stateDir, 'daemon.state.json'),
    childrenFile: path.join(stateDir, 'daemon.children.json'),
    logFile: path.join(stateDir, 'daemon.log'),
    providersFile: path.resolve(env.SKIPLEC_DAEMON_PROVIDERS_FILE?.trim() || path.join(stateDir, 'providers.json')),
    port: parsePort(env.SKIPLEC_DAEMON_PORT, DEFAULT_PORT),
    listenHosts: parseListenHosts(env.SKIPLEC_DAEMON_LISTEN),
    maxConcurrency: parsePositiveInt(env.SKIPLEC_DAEMON_MAX_CONCURRENCY, DEFAULT_MAX_CONCURRENCY, 1),
    defaultTimeoutSec: parsePositiveInt(env.SKIPLEC_DAEMON_TIMEOUT_SEC, DEFAULT_TIMEOUT_SEC, 1),
    claudeBin: path.resolve(env.SKIPLEC_CLAUDE_BIN?.trim() || path.join(home, '.local', 'bin', 'claude')),
    codexBin: path.resolve(env.SKIPLEC_CODEX_BIN?.trim() || path.join(home, '.local', 'bin', 'codex')),
    agyBin: resolveAgyBin(env, home),
    ...(sandboxBin ? { sandboxBin: path.resolve(sandboxBin) } : {}),
    maxBodyBytes: parsePositiveInt(env.SKIPLEC_DAEMON_MAX_BODY_BYTES, MAX_BODY_BYTES, 1024),
    runWriteLimitBytes: parsePositiveInt(
      env.SKIPLEC_DAEMON_RUN_WRITE_LIMIT_BYTES,
      DEFAULT_RUN_WRITE_LIMIT_BYTES,
      1,
    ),
    runProviderWriteLimitBytes: parsePositiveInt(
      env.SKIPLEC_DAEMON_RUN_PROVIDER_WRITE_LIMIT_BYTES,
      DEFAULT_RUN_PROVIDER_WRITE_LIMIT_BYTES,
      1,
    ),
  }
}
