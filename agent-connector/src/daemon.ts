import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

import { resolveConfig, type DaemonConfig } from './config.js'
import { ensureCredential } from './credentials.js'
import { stderrLogger } from './log.js'
import { migrateLegacyDaemonLayout, migrateLegacyHarnessHomes } from './migration.js'
import { DAEMON_VERSION, PROTOCOL_VERSION } from './protocol.js'
import { ChildRegistry, readProcessIdentity } from './process-tree.js'
import {
  createAntigravityProvider,
  createCustomAcpProvider,
  AcpProvider,
} from './providers/acp.js'
import { resolveProvidersFile } from './providers/catalog.js'
import { ClaudeProvider } from './providers/claude.js'
import { CodexProvider } from './providers/codex.js'
import type { AgentProvider } from './providers/types.js'
import { RunManager } from './run-manager.js'
import { DaemonServer } from './server.js'
import { readStateFile, removeFileIfExists, writeStateFile } from './state.js'

/** Build the Provider map in catalog order: claude, codex, antigravity, then custom ACP providers by id. */
export function createProviders(config: DaemonConfig): Map<string, AgentProvider> {
  const providers = new Map<string, AgentProvider>()
  providers.set('claude', new ClaudeProvider(config))
  providers.set('codex', new CodexProvider(config))
  providers.set('antigravity', createAntigravityProvider(config))
  const custom = resolveProvidersFile(config.providersFile)
  custom.sort((left, right) => {
    const a = left.descriptor.id
    const b = right.descriptor.id
    return a < b ? -1 : a > b ? 1 : 0
  })
  for (const entry of custom) providers.set(entry.descriptor.id, createCustomAcpProvider(entry, config))
  return providers
}

async function shutdownProviders(providers: Map<string, AgentProvider>): Promise<void> {
  for (const provider of providers.values()) {
    if (provider instanceof AcpProvider) await provider.shutdown()
  }
}

export async function runDaemonWorker(): Promise<void> {
  const config = resolveConfig()
  fs.mkdirSync(config.stateDir, { recursive: true, mode: 0o700 })
  const migration = migrateLegacyDaemonLayout({
    stateDir: config.stateDir,
    credentialFile: config.credentialFile,
  })
  const homeMigration = migrateLegacyHarnessHomes(config.stateDir)
  const credential = ensureCredential(config.credentialFile)
  const log = stderrLogger
  if (migration.migrated) {
    log('layout_migrated', {
      credential_moved: migration.credentialMoved,
      removed_empty_cwd: migration.removedEmptyCwd,
    })
  }
  if (homeMigration.migrated) {
    log('harness_home_layout_migrated', {
      removed_claude_home: homeMigration.removedClaudeHome,
      removed_codex_home: homeMigration.removedCodexHome,
    })
  }
  const startedAt = new Date().toISOString()

  const registry = new ChildRegistry(config.childrenFile)
  const providers = createProviders(config)
  const runManager = new RunManager({ config, providers, registry, log })
  const server = new DaemonServer({
    config,
    credential,
    runManager,
    log,
    startedAt,
    workerPid: process.pid,
    providers,
  })

  let stopping = false
  const shutdown = async (reason: string): Promise<void> => {
    if (stopping) return
    stopping = true
    log('daemon_stopping', { reason, pid: process.pid })
    try {
      await server.stop(() => runManager.shutdown())
    } catch (error) {
      log('daemon_shutdown_error', { message: error instanceof Error ? error.message : String(error) })
    }
    try {
      await shutdownProviders(providers)
    } catch (error) {
      log('daemon_shutdown_error', { message: error instanceof Error ? error.message : String(error) })
    }
    const state = readStateFile(config.stateFile)
    if (state?.worker_pid === process.pid) removeFileIfExists(config.stateFile)
    log('daemon_stopped', { pid: process.pid })
    process.exit(0)
  }

  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('uncaughtException', (error) => {
    log('daemon_uncaught_exception', { message: error.message })
    process.exit(1)
  })
  process.on('unhandledRejection', (reason) => {
    log('daemon_unhandled_rejection', { message: reason instanceof Error ? reason.message : String(reason) })
  })

  let started: { port: number; addresses: string[] }
  try {
    started = await server.start()
  } catch (error) {
    log('daemon_start_failed', { message: error instanceof Error ? error.message : String(error) })
    process.exit(1)
  }

  const supervisorIdentity = readProcessIdentity(process.ppid)
  const workerIdentity = readProcessIdentity(process.pid)
  writeStateFile(config.stateFile, {
    supervisor_pid: process.ppid,
    worker_pid: process.pid,
    ...(supervisorIdentity ? { supervisor_identity: supervisorIdentity } : {}),
    ...(workerIdentity ? { worker_identity: workerIdentity } : {}),
    port: started.port,
    listen_hosts: config.listenHosts,
    listen_addresses: started.addresses,
    started_at: startedAt,
    protocol_version: PROTOCOL_VERSION,
    version: DAEMON_VERSION,
  })
  log('daemon_started', {
    pid: process.pid,
    port: started.port,
    addresses: started.addresses,
    protocol_version: PROTOCOL_VERSION,
    version: DAEMON_VERSION,
  })
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : ''
if (import.meta.url === invokedPath) {
  runDaemonWorker().catch((error) => {
    stderrLogger('daemon_fatal', { message: error instanceof Error ? error.message : String(error) })
    process.exit(1)
  })
}
