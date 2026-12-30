import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { resolveConfig, type DaemonConfig } from './config.js'
import { createLogger, stderrLogger, type Logger } from './log.js'
import { isPidAlive, reapRecordedChildren, terminateProcessTree } from './process-tree.js'
import { removeFileIfExists, readStateFile, writePidFile } from './state.js'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function workerEntryPath(): string {
  return fileURLToPath(new URL('./daemon.js', import.meta.url))
}

export interface SupervisorOptions {
  config?: DaemonConfig
  log?: Logger
  workerScript?: string
}

export async function runSupervisor(options: SupervisorOptions = {}): Promise<void> {
  const config = options.config ?? resolveConfig()
  const log = options.log ?? stderrLogger
  const workerScript = options.workerScript ?? workerEntryPath()
  fs.mkdirSync(config.stateDir, { recursive: true, mode: 0o700 })
  writePidFile(config.pidFile, process.pid)

  let stopping = false
  let worker: ChildProcess | undefined
  let restartTimer: NodeJS.Timeout | undefined
  let crashCount = 0
  let workerStartedAt = 0

  const spawnWorker = (): void => {
    workerStartedAt = Date.now()
    const child = spawn(process.execPath, [workerScript], {
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: true,
      env: process.env,
    })
    worker = child
    log('supervisor_spawned_worker', { supervisor_pid: process.pid, worker_pid: child.pid ?? null })
    child.once('error', (error) => {
      log('supervisor_worker_error', { message: error.message })
    })
    child.once('exit', (code, signal) => {
      log('supervisor_worker_exited', {
        worker_pid: child.pid ?? null,
        code,
        signal,
        stopping,
      })
      if (stopping) return
      const ranLongEnough = Date.now() - workerStartedAt > 30_000
      crashCount = ranLongEnough ? 1 : crashCount + 1
      void (async () => {
        await reapRecordedChildren(config.childrenFile, 800)
        if (stopping) return
        const delay = Math.min(5000, 300 * 2 ** Math.max(0, crashCount - 1))
        restartTimer = setTimeout(() => {
          restartTimer = undefined
          if (!stopping) spawnWorker()
        }, delay)
      })()
    })
  }

  const stop = async (signal: string): Promise<void> => {
    if (stopping) return
    stopping = true
    if (restartTimer) clearTimeout(restartTimer)
    log('supervisor_stopping', { signal, supervisor_pid: process.pid, worker_pid: worker?.pid ?? null })
    const workerPid = worker?.pid
    if (workerPid) {
      try {
        process.kill(workerPid, 'SIGTERM')
      } catch {
        // Worker already exited.
      }
      const deadline = Date.now() + 9000
      while (isPidAlive(workerPid) && Date.now() < deadline) await sleep(100)
      if (isPidAlive(workerPid)) await terminateProcessTree(workerPid, 800)
    }
    await reapRecordedChildren(config.childrenFile, 500)
    const state = readStateFile(config.stateFile)
    if (!state || state.supervisor_pid === process.pid || !isPidAlive(state.worker_pid)) {
      removeFileIfExists(config.stateFile)
    }
    removeFileIfExists(config.pidFile)
    log('supervisor_stopped', { supervisor_pid: process.pid })
    process.exit(0)
  }

  process.on('SIGTERM', () => void stop('SIGTERM'))
  process.on('SIGINT', () => void stop('SIGINT'))
  process.on('uncaughtException', (error) => {
    log('supervisor_uncaught_exception', { message: error.message })
    process.exit(1)
  })

  spawnWorker()
  // Keep the process alive; the worker's exit handler schedules restarts or shutdown exits.
  await new Promise<void>(() => undefined)
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : ''
if (import.meta.url === invokedPath) {
  runSupervisor().catch((error) => {
    createLogger((line) => process.stderr.write(line))('supervisor_fatal', {
      message: error instanceof Error ? error.message : String(error),
    })
    process.exit(1)
  })
}
