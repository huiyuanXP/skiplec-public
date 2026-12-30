import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { resolveConfig, type DaemonConfig } from './config.js'
import { describeError, handshake, providerStatusLines, type ControlResult } from './control-client.js'
import { ensureCredential, readCredential } from './credentials.js'
import { redactText } from './log.js'
import { migrateLegacyDaemonLayout, migrateLegacyHarnessHomes } from './migration.js'
import { isPidAlive, readProcessIdentity, reapRecordedChildren, terminateProcessTree } from './process-tree.js'
import { PROTOCOL_VERSION, type HandshakeResponse } from './protocol.js'
import { readPidFile, readStateFile, removeFileIfExists } from './state.js'

const ACTIONS = ['start', 'stop', 'status'] as const
type Action = (typeof ACTIONS)[number]

const HELP = `Usage: npm run -s skiplec -- daemon <start|stop|status> [--port <n>]

Starts, stops and inspects the local Skiplec daemon on this machine. The daemon
drives host Agent CLI providers (claude, codex) for the Dockerized Skiplec backend.

Commands:
  start    Start the supervisor and daemon in the background (idempotent)
  stop     Stop the supervisor, daemon and any provider processes
  status   Show whether the daemon is running and reachable

Options:
  --port <n>   Daemon port (default 17890 or SKIPLEC_DAEMON_PORT)
  --help       Show this help`

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface CliArgs {
  action?: Action
  port?: number
  help: boolean
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--help' || token === '-h') {
      args.help = true
      continue
    }
    if (token === '--port' || token.startsWith('--port=')) {
      const value = token === '--port' ? argv[++index] : token.slice('--port='.length)
      if (value === undefined || !/^\d+$/.test(value)) throw new Error('--port must be an integer between 1 and 65535')
      const port = Number(value)
      if (port < 1 || port > 65535) throw new Error('--port must be an integer between 1 and 65535')
      args.port = port
      continue
    }
    if (token.startsWith('-')) throw new Error(`Unknown option ${token}`)
    if (args.action) throw new Error(`Unexpected argument after ${args.action}`)
    if (!(ACTIONS as readonly string[]).includes(token)) {
      throw new Error(`Unknown daemon action; use ${ACTIONS.join(', ')}`)
    }
    args.action = token as Action
  }
  return args
}

export function discoverDockerGateway(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.SKIPLEC_DAEMON_DOCKER_GATEWAY?.trim()
  if (explicit) return explicit
  try {
    const output = execFileSync(
      'docker',
      ['network', 'inspect', 'bridge', '--format', '{{range .IPAM.Config}}{{.Gateway}} {{end}}'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], env },
    ).trim()
    for (const token of output.split(/\s+/)) {
      if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(token)) return token
    }
  } catch {
    // Docker may be unavailable; loopback remains enough for host-side clients.
  }
  return undefined
}

export interface StartupListenPlan {
  hosts: string[]
  warning?: string
}

export function startupListenPlan(
  env: NodeJS.ProcessEnv = process.env,
  discover: (env: NodeJS.ProcessEnv) => string | undefined = discoverDockerGateway,
): StartupListenPlan {
  const explicit = env.SKIPLEC_DAEMON_LISTEN?.trim()
  if (explicit) {
    const hosts = explicit.split(',').map((entry) => entry.trim()).filter(Boolean)
    return { hosts: hosts.length ? [...new Set(hosts)] : ['127.0.0.1'] }
  }
  const hosts = ['127.0.0.1']
  if (env.SKIPLEC_DAEMON_NO_DOCKER === '1') return { hosts }
  const gateway = discover(env)
  if (gateway && gateway !== '127.0.0.1' && gateway !== '0.0.0.0' && !hosts.includes(gateway)) hosts.push(gateway)
  if (hosts.length === 1) {
    return {
      hosts,
      warning:
        'Docker bridge gateway was not found (is Docker running?). The daemon listens on 127.0.0.1 only, ' +
        'so containers cannot reach it; start Docker or set SKIPLEC_DAEMON_DOCKER_GATEWAY, then run ' +
        '`npm run -s skiplec -- daemon stop && npm run -s skiplec -- daemon start`.',
    }
  }
  return { hosts }
}

function supervisorScriptPath(): string {
  return fileURLToPath(new URL('./supervisor.js', import.meta.url))
}

function daemonScriptPath(): string {
  return fileURLToPath(new URL('./daemon.js', import.meta.url))
}

function recordedSupervisorIdentity(pid: number, state: ReturnType<typeof readStateFile>): string | undefined {
  return state?.supervisor_pid === pid ? state.supervisor_identity : undefined
}

function recordedWorkerIdentity(pid: number, state: ReturnType<typeof readStateFile>): string | undefined {
  return state?.worker_pid === pid ? state.worker_identity : undefined
}

function matchesDaemonProcess(pid: number, recordedIdentity: string | undefined, scriptPath: string): boolean {
  if (!isPidAlive(pid)) return false
  const current = readProcessIdentity(pid)
  if (!current) return false
  return recordedIdentity ? current === recordedIdentity : current.includes(scriptPath)
}

interface WorkerRef {
  pid: number
  identity?: string
}

type PortProbe =
  | { occupant: 'none' }
  | { occupant: 'other' }
  | { occupant: 'unreadable' }
  | { occupant: 'daemon'; workerPid?: number }

function handshakeWorkerPid(result: ControlResult & { handshake?: HandshakeResponse }): number | undefined {
  if (result.status !== 200 || !result.handshake) return undefined
  const daemon = result.handshake.daemon as { pid?: unknown } | undefined
  const pid = daemon?.pid
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : undefined
}

function isDaemonHandshake(result: ControlResult & { handshake?: HandshakeResponse }): boolean {
  if (result.status !== 200 || !result.handshake) return false
  const response = result.handshake as { protocol_version?: unknown; daemon?: unknown }
  return typeof response.protocol_version === 'number' && typeof response.daemon === 'object' && response.daemon !== null
}

/**
 * Classifies what answers on the daemon port. A verified worker PID comes from the
 * handshake body and must still be a daemon worker script in the process table.
 */
async function probePort(port: number, credentialFile: string): Promise<PortProbe> {
  let credential: string
  try {
    credential = readCredential(credentialFile)
  } catch {
    return { occupant: 'unreadable' }
  }
  const result = await handshake(port, credential, 1500)
  if (!result.reachable) return { occupant: 'none' }
  if (!isDaemonHandshake(result)) return protocolMismatch(result) ? { occupant: 'daemon' } : { occupant: 'other' }
  const pid = handshakeWorkerPid(result)
  if (pid !== undefined && matchesDaemonProcess(pid, undefined, daemonScriptPath())) {
    return { occupant: 'daemon', workerPid: pid }
  }
  return { occupant: 'daemon' }
}

function verifiedWorker(pid: number, recordedIdentity: string | undefined): WorkerRef | undefined {
  if (!matchesDaemonProcess(pid, recordedIdentity, daemonScriptPath())) return undefined
  return { pid, ...(recordedIdentity ? { identity: recordedIdentity } : {}) }
}

function addWorker(workers: WorkerRef[], worker: WorkerRef | undefined): void {
  if (worker && !workers.some((entry) => entry.pid === worker.pid)) workers.push(worker)
}

async function stopWorkerProcess(worker: WorkerRef): Promise<void> {
  if (!matchesDaemonProcess(worker.pid, worker.identity, daemonScriptPath())) return
  try {
    process.kill(worker.pid, 'SIGTERM')
  } catch {
    // Already gone.
  }
  const deadline = Date.now() + 3000
  while (matchesDaemonProcess(worker.pid, worker.identity, daemonScriptPath()) && Date.now() < deadline) {
    await sleep(100)
  }
  if (matchesDaemonProcess(worker.pid, worker.identity, daemonScriptPath())) {
    await terminateProcessTree(worker.pid, 500)
  }
}

async function confirmPortReleased(port: number, config: DaemonConfig): Promise<{ ok: boolean; reason?: string }> {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const probe = await probePort(port, config.credentialFile)
    if (probe.occupant !== 'daemon') return { ok: true }
    await sleep(100)
  }
  return { ok: false, reason: `the daemon still answers on 127.0.0.1:${port}` }
}

function tailLog(file: string, lines = 20): string[] {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    return raw
      .split('\n')
      .filter(Boolean)
      .slice(-lines)
      .map((line) => redactText(line, 500))
  } catch {
    return []
  }
}

function printSummary(
  response: HandshakeResponse,
  config: DaemonConfig,
  port: number,
  state?: ReturnType<typeof readStateFile>,
): void {
  const containerReachable = state?.listen_hosts?.some((host) => host !== '127.0.0.1' && host !== 'localhost')
  const lines = [
    'Skiplec daemon is running',
    `  daemon: ${response.daemon.name} ${response.daemon.version} (pid ${response.daemon.pid}, protocol v${response.protocol_version})`,
    `  url: http://127.0.0.1:${port}`,
    ...(state?.listen_addresses?.length ? [`  listening: ${state.listen_addresses.join(', ')}`] : []),
    ...(containerReachable ? [`  container url: http://host.docker.internal:${port}`] : []),
    '  providers:',
    ...providerStatusLines(response).map((line) => `    ${line}`),
    `  concurrency: ${response.limits.max_concurrent_runs} max, default timeout ${response.limits.default_timeout_sec}s`,
    `  credential file: ${config.credentialFile} (mode 0600)`,
    `  log: ${config.logFile}`,
  ]
  console.log(lines.join('\n'))
}

async function waitForReady(
  port: number,
  credential: string,
  childExited: () => boolean,
  timeoutMs = 15000,
): Promise<{ response?: HandshakeResponse; error?: string }> {
  const deadline = Date.now() + timeoutMs
  let lastError = 'no response yet'
  while (Date.now() < deadline) {
    if (childExited()) return { error: `supervisor exited before the daemon became ready (${lastError})` }
    let result: ControlResult & { handshake?: HandshakeResponse }
    try {
      result = await handshake(port, credential, 1500)
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      await sleep(100)
      continue
    }
    if (result.status === 200 && result.handshake) return { response: result.handshake }
    if (result.reachable && result.status !== 503 && result.status !== 502) {
      return { error: describeError(result) }
    }
    lastError = describeError(result)
    await sleep(100)
  }
  return { error: `timed out waiting for the daemon on 127.0.0.1:${port} (${lastError})` }
}

interface ProtocolMismatch {
  daemonVersion?: number
}

/** Reads the running daemon's protocol version from a handshake version-mismatch failure. */
function protocolMismatch(result: ControlResult): ProtocolMismatch | undefined {
  if (result.status !== 400 || result.error?.code !== 'protocol_version_mismatch') return undefined
  const errorRecord = result.body.error
  const details =
    typeof errorRecord === 'object' && errorRecord !== null
      ? (errorRecord as Record<string, unknown>).details
      : undefined
  const version =
    typeof details === 'object' && details !== null
      ? (details as Record<string, unknown>).daemon_protocol_version
      : undefined
  return typeof version === 'number' && Number.isFinite(version) ? { daemonVersion: version } : {}
}

function protocolMismatchSummary(mismatch: ProtocolMismatch): string {
  return mismatch.daemonVersion !== undefined
    ? `an older daemon version (protocol v${mismatch.daemonVersion}; this CLI uses protocol v${PROTOCOL_VERSION})`
    : `an older daemon version (this CLI uses protocol v${PROTOCOL_VERSION})`
}

const RESTART_AFTER_UPGRADE =
  'Restart it with "npm run -s skiplec -- daemon stop" and then "npm run -s skiplec -- daemon start".'

async function startDaemon(config: DaemonConfig, port: number, env: NodeJS.ProcessEnv): Promise<number> {
  fs.mkdirSync(config.stateDir, { recursive: true, mode: 0o700 })
  const existingPid = readPidFile(config.pidFile)
  const existingState = readStateFile(config.stateFile)
  if (
    existingPid &&
    matchesDaemonProcess(existingPid, recordedSupervisorIdentity(existingPid, existingState), supervisorScriptPath())
  ) {
    try {
      const existingCredential = readCredential(config.credentialFile)
      const result = await handshake(port, existingCredential, 2000)
      if (result.status === 200 && result.handshake) {
        console.log('Skiplec daemon is already running')
        printSummary(result.handshake, config, port, existingState)
        return 0
      }
      const mismatch = protocolMismatch(result)
      if (mismatch) {
        console.error(
          `Skiplec supervisor is running (pid ${existingPid}) with ${protocolMismatchSummary(mismatch)}: ${describeError(result)}`,
        )
        console.error(RESTART_AFTER_UPGRADE)
        return 1
      }
      console.error(`Skiplec supervisor is running (pid ${existingPid}) but the daemon is not reachable: ${describeError(result)}`)
      console.error(`Run "npm run -s skiplec -- daemon stop" first.`)
      return 1
    } catch (error) {
      console.error(`Skiplec supervisor is running (pid ${existingPid}) but the credential file is unreadable: ${error instanceof Error ? error.message : String(error)}`)
      console.error(`Run "npm run -s skiplec -- daemon stop" first.`)
      return 1
    }
  }
  const portProbe = await probePort(port, config.credentialFile)
  if (portProbe.occupant === 'other') {
    console.error(`Skiplec daemon cannot start: port ${port} is in use by another program`)
    return 1
  }
  const orphanWorkers: WorkerRef[] = []
  if (existingState) {
    addWorker(
      orphanWorkers,
      verifiedWorker(existingState.worker_pid, recordedWorkerIdentity(existingState.worker_pid, existingState)),
    )
  }
  if (portProbe.occupant === 'daemon' && portProbe.workerPid !== undefined) {
    addWorker(orphanWorkers, { pid: portProbe.workerPid, identity: readProcessIdentity(portProbe.workerPid) })
  }
  if (portProbe.occupant === 'daemon' && orphanWorkers.length === 0) {
    console.error(`Skiplec daemon cannot start: port ${port} is used by a Skiplec daemon whose worker could not be verified`)
    return 1
  }
  for (const worker of orphanWorkers) await stopWorkerProcess(worker)
  if (orphanWorkers.length) {
    await reapRecordedChildren(config.childrenFile, 500)
    const alive = orphanWorkers.filter((worker) =>
      matchesDaemonProcess(worker.pid, worker.identity, daemonScriptPath()),
    )
    if (alive.length) {
      console.error(
        `Skiplec daemon cannot start: orphaned worker ${alive.map((worker) => worker.pid).join(', ')} could not be stopped`,
      )
      return 1
    }
    const released = await confirmPortReleased(port, config)
    if (!released.ok) {
      console.error(
        `Skiplec daemon cannot start: orphaned worker was stopped but ${released.reason ?? 'the port is still busy'}`,
      )
      return 1
    }
    console.log(`Stopped an orphaned Skiplec daemon worker (pid ${orphanWorkers.map((worker) => worker.pid).join(', ')})`)
  }
  removeFileIfExists(config.pidFile)
  removeFileIfExists(config.stateFile)
  const migration = migrateLegacyDaemonLayout({
    stateDir: config.stateDir,
    credentialFile: config.credentialFile,
  })
  const homeMigration = migrateLegacyHarnessHomes(config.stateDir)
  if (migration.migrated) {
    console.log('Migrated the legacy daemon layout to the credential directory')
  }
  if (homeMigration.migrated) {
    console.log('Removed legacy daemon-managed harness home directories')
  }
  const credential = ensureCredential(config.credentialFile)

  const plan = startupListenPlan(env)
  if (plan.warning) console.error(`warning: ${plan.warning}`)
  const hosts = plan.hosts
  const logFd = fs.openSync(config.logFile, 'a', 0o600)
  let exited = false
  let childPid: number | undefined
  try {
    const child = spawn(process.execPath, [supervisorScriptPath()], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...env,
        SKIPLEC_DAEMON_PORT: String(port),
        SKIPLEC_DAEMON_LISTEN: hosts.join(','),
      },
    })
    childPid = child.pid
    child.once('exit', () => {
      exited = true
    })
    child.once('error', () => {
      exited = true
    })
    child.unref()
  } finally {
    fs.closeSync(logFd)
  }

  const ready = await waitForReady(port, credential, () => exited, 15000)
  if (!ready.response) {
    console.error(`Skiplec daemon failed to start: ${ready.error}`)
    const tail = tailLog(config.logFile)
    if (tail.length) console.error(`Recent daemon log (${config.logFile}):\n${tail.join('\n')}`)
    if (exited && childPid && isPidAlive(childPid)) {
      await terminateProcessTree(childPid, 500)
    }
    return 1
  }
  const state = readStateFile(config.stateFile)
  printSummary(ready.response, config, port, state)
  return 0
}

async function statusDaemon(config: DaemonConfig, portOverride?: number): Promise<number> {
  const supervisorPid = readPidFile(config.pidFile)
  const state = readStateFile(config.stateFile)
  const port = portOverride ?? state?.port ?? config.port
  if (
    !supervisorPid ||
    !matchesDaemonProcess(supervisorPid, recordedSupervisorIdentity(supervisorPid, state), supervisorScriptPath())
  ) {
    const stateWorker = state
      ? verifiedWorker(state.worker_pid, recordedWorkerIdentity(state.worker_pid, state))
      : undefined
    const portProbe = stateWorker ? undefined : await probePort(port, config.credentialFile)
    const orphanPid = stateWorker?.pid ?? (portProbe?.occupant === 'daemon' ? portProbe.workerPid : undefined)
    if (orphanPid !== undefined) {
      console.log(`Skiplec daemon worker is running (pid ${orphanPid}) without its supervisor`)
      console.log(`Run "npm run -s skiplec -- daemon stop" to stop it, then "npm run -s skiplec -- daemon start".`)
      return 1
    }
    console.log('Skiplec daemon is not running')
    return 1
  }
  let credential: string
  try {
    credential = readCredential(config.credentialFile)
  } catch (error) {
    console.error(`Skiplec daemon is not answering: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  const result = await handshake(port, credential, 3000)
  if (result.status === 200 && result.handshake) {
    printSummary(result.handshake, config, port, state)
    return 0
  }
  const mismatch = protocolMismatch(result)
  if (mismatch) {
    console.error(
      `Skiplec supervisor is running (pid ${supervisorPid}) with ${protocolMismatchSummary(mismatch)} on port ${port}: ${describeError(result)}`,
    )
    console.error(RESTART_AFTER_UPGRADE)
    return 1
  }
  console.error(`Skiplec supervisor is running (pid ${supervisorPid}) but the daemon is not reachable on port ${port}: ${describeError(result)}`)
  return 1
}

async function stopDaemon(config: DaemonConfig, portOverride?: number): Promise<number> {
  const state = readStateFile(config.stateFile)
  const supervisorPid = readPidFile(config.pidFile)
  const supervisorMatches = Boolean(
    supervisorPid &&
      matchesDaemonProcess(supervisorPid, recordedSupervisorIdentity(supervisorPid, state), supervisorScriptPath()),
  )
  const port = portOverride ?? state?.port ?? config.port
  const workers: WorkerRef[] = []
  if (state) {
    addWorker(workers, verifiedWorker(state.worker_pid, recordedWorkerIdentity(state.worker_pid, state)))
  }
  const portProbe = await probePort(port, config.credentialFile)
  if (portProbe.occupant === 'daemon' && portProbe.workerPid !== undefined) {
    addWorker(workers, { pid: portProbe.workerPid, identity: readProcessIdentity(portProbe.workerPid) })
  }

  if (!supervisorMatches && workers.length === 0) {
    if (portProbe.occupant === 'daemon') {
      console.error(
        `Skiplec daemon is answering on 127.0.0.1:${port} but its worker process could not be verified; refusing to signal it`,
      )
      return 1
    }
    removeFileIfExists(config.pidFile)
    removeFileIfExists(config.stateFile)
    await reapRecordedChildren(config.childrenFile, 500)
    console.log(
      portProbe.occupant === 'other'
        ? `Skiplec daemon is not running; port ${port} is in use by another program`
        : 'Skiplec daemon is not running',
    )
    return 0
  }

  if (supervisorMatches && supervisorPid) {
    try {
      process.kill(supervisorPid, 'SIGTERM')
    } catch {
      // Already gone.
    }
    const deadline = Date.now() + 12000
    while (isPidAlive(supervisorPid) && Date.now() < deadline) await sleep(100)
    if (matchesDaemonProcess(supervisorPid, recordedSupervisorIdentity(supervisorPid, state), supervisorScriptPath())) {
      try {
        process.kill(-supervisorPid, 'SIGKILL')
      } catch {
        // It does not lead a group or already exited.
      }
      try {
        process.kill(supervisorPid, 'SIGKILL')
      } catch {
        // Already gone.
      }
      await sleep(200)
    }
  }
  for (const worker of workers) await stopWorkerProcess(worker)
  await reapRecordedChildren(config.childrenFile, 500)
  const alive = workers.filter((worker) => matchesDaemonProcess(worker.pid, worker.identity, daemonScriptPath()))
  if (alive.length) {
    console.error(
      `Skiplec daemon did not stop: worker process ${alive.map((worker) => worker.pid).join(', ')} is still running`,
    )
    return 1
  }
  const released = await confirmPortReleased(port, config)
  if (!released.ok) {
    console.error(`Skiplec daemon did not stop: ${released.reason ?? 'the port is still busy'}`)
    return 1
  }
  removeFileIfExists(config.pidFile)
  removeFileIfExists(config.stateFile)
  console.log('Skiplec daemon stopped')
  return 0
}

export async function main(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let args: CliArgs
  try {
    args = parseArgs(argv)
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
    console.error('Run "npm run -s skiplec -- daemon --help" for usage.')
    return 2
  }
  if (args.help || !args.action) {
    console.log(HELP)
    return args.help ? 0 : 2
  }
  const config = resolveConfig(env)
  if (args.port !== undefined) config.port = args.port

  try {
    if (args.action === 'start') return await startDaemon(config, config.port, env)
    if (args.action === 'stop') return await stopDaemon(config, args.port)
    return await statusDaemon(config, args.port)
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : ''
if (import.meta.url === invokedPath) {
  main().then((code) => {
    process.exitCode = code
  })
}
