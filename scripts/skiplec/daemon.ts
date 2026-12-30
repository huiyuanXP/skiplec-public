import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn, type SpawnOptions as NodeSpawnOptions } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { DaemonAction, DaemonOptions } from './args.ts'

/** Repository root: scripts/skiplec/daemon.ts is two levels below it. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const CONNECTOR_DIR = 'agent-connector'
const CONNECTOR_CLI = path.join(CONNECTOR_DIR, 'dist', 'cli.js')
const INSTALL_ARGS = ['--prefix', CONNECTOR_DIR, 'install', '--no-audit', '--no-fund']
const BUILD_ARGS = ['--prefix', CONNECTOR_DIR, 'run', 'build']
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM'] as const

export type DaemonStdio = 'inherit' | readonly ['ignore', number, number]

export interface SpawnOptions {
  stdio: DaemonStdio
  env: NodeJS.ProcessEnv
  cwd?: string
}

export interface DaemonChild {
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  once(event: 'error', listener: (error: Error) => void): unknown
  kill(signal?: NodeJS.Signals | number): boolean
}

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => DaemonChild

export interface SignalHandlers {
  on(signal: NodeJS.Signals, listener: () => void): void
  off(signal: NodeJS.Signals, listener: () => void): void
}

export interface DaemonDeps {
  spawn: SpawnFn
  exists: (target: string) => Promise<boolean>
  modifiedAt: (target: string) => Promise<number | undefined>
  signals: SignalHandlers
  env: NodeJS.ProcessEnv
  nodePath: string
  rootDir: string
}

const defaultSignals: SignalHandlers = {
  on: (signal, listener) => {
    process.on(signal, listener)
  },
  off: (signal, listener) => {
    process.off(signal, listener)
  },
}

const defaultSpawn: SpawnFn = (command, args, options) =>
  spawn(command, args, options as unknown as NodeSpawnOptions) as unknown as DaemonChild

function defaultDeps(): DaemonDeps {
  return {
    spawn: defaultSpawn,
    exists: async (target) => {
      try {
        await fs.access(target)
        return true
      } catch {
        return false
      }
    },
    modifiedAt: async (target) => {
      try {
        return (await fs.stat(target)).mtimeMs
      } catch {
        return undefined
      }
    },
    signals: defaultSignals,
    env: process.env,
    nodePath: process.execPath,
    rootDir: REPO_ROOT,
  }
}

interface ChildExit {
  code: number | null
  signal: NodeJS.Signals | null
}

function waitForChild(child: DaemonChild): Promise<ChildExit> {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
}

function exitCodeFrom({ code, signal }: ChildExit): number {
  if (code !== null) return code
  const signals = os.constants.signals as Record<string, number>
  const number = signal ? signals[signal] : undefined
  return typeof number === 'number' ? 128 + number : 1
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function runCommand(deps: DaemonDeps, label: 'install' | 'build', args: string[]): Promise<void> {
  // stdout and stderr of npm both go to the parent's stderr so build output stays visible.
  const child = deps.spawn('npm', args, { stdio: ['ignore', 2, 2], env: deps.env, cwd: deps.rootDir })
  let result: ChildExit
  try {
    result = await waitForChild(child)
  } catch (error) {
    throw new Error(`Failed to run agent-connector ${label} (npm ${args.join(' ')}): ${errorMessage(error)}`)
  }
  if (result.code !== 0) {
    const detail = result.code !== null ? `exit code ${result.code}` : `signal ${result.signal ?? 'unknown'}`
    throw new Error(`agent-connector ${label} failed (npm ${args.join(' ')}: ${detail})`)
  }
}

async function runDaemonChild(child: DaemonChild, signals: SignalHandlers): Promise<number> {
  const unsubscribers = FORWARDED_SIGNALS.map((signal) => {
    const forward = () => {
      child.kill(signal)
    }
    signals.on(signal, forward)
    return () => signals.off(signal, forward)
  })
  try {
    return exitCodeFrom(await waitForChild(child))
  } finally {
    for (const unsubscribe of unsubscribers) unsubscribe()
  }
}

async function needsInstall(deps: DaemonDeps, connectorDir: string): Promise<boolean> {
  if (!(await deps.exists(path.join(connectorDir, 'node_modules')))) return true
  const lockTime = await deps.modifiedAt(path.join(connectorDir, 'package-lock.json'))
  if (lockTime === undefined) return false
  const installedTime = await deps.modifiedAt(path.join(connectorDir, 'node_modules', '.package-lock.json'))
  return installedTime === undefined || lockTime > installedTime
}

async function ensureBuilt(deps: DaemonDeps, cliPath: string, alwaysBuild: boolean): Promise<void> {
  if (!alwaysBuild && (await deps.exists(cliPath))) return
  const connectorDir = path.join(deps.rootDir, CONNECTOR_DIR)
  if (await needsInstall(deps, connectorDir)) {
    await runCommand(deps, 'install', INSTALL_ARGS)
  }
  await runCommand(deps, 'build', BUILD_ARGS)
  if (!(await deps.exists(cliPath))) {
    throw new Error(`agent-connector build finished but ${cliPath} is missing`)
  }
}

/** Runs the agent-connector daemon command for this host and returns its exit code. */
export async function runDaemon(options: DaemonOptions, overrides: Partial<DaemonDeps> = {}): Promise<number> {
  const deps: DaemonDeps = { ...defaultDeps(), ...overrides }
  const cliPath = path.join(deps.rootDir, CONNECTOR_CLI)
  await ensureBuilt(deps, cliPath, options.action === 'start')
  const action: DaemonAction = options.action
  const args = [cliPath, action, ...(options.port !== undefined ? ['--port', String(options.port)] : [])]
  let child: DaemonChild
  try {
    child = deps.spawn(deps.nodePath, args, { stdio: 'inherit', env: deps.env })
  } catch (error) {
    throw new Error(`Failed to start the Skiplec daemon: ${errorMessage(error)}`)
  }
  try {
    return await runDaemonChild(child, deps.signals)
  } catch (error) {
    throw new Error(`Failed to run the Skiplec daemon: ${errorMessage(error)}`)
  }
}
