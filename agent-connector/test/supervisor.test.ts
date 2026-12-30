import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { main, startupListenPlan } from '../src/cli.js'
import { resolveConfig } from '../src/config.js'
import { handshake } from '../src/control-client.js'
import { ensureCredential } from '../src/credentials.js'
import { HARNESS_HOME_MIGRATION_MARKER, LAYOUT_MIGRATION_MARKER } from '../src/migration.js'
import { PROTOCOL_VERSION } from '../src/protocol.js'
import { isPidAlive, readProcessIdentity } from '../src/process-tree.js'
import { readStateFile, writePidFile, writeStateFile } from '../src/state.js'

const tempDirs: string[] = []

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `skiplec-ac-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(50)
  }
  throw new Error('condition was not met in time')
}

async function canListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

async function waitForListenable(port: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await canListen(port)) return
    await sleep(100)
  }
  throw new Error(`port ${port} was not released in time`)
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

async function captureConsole<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string[]; errors: string[] }> {
  const logs: string[] = []
  const errors: string[] = []
  const originalLog = console.log
  const originalError = console.error
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '))
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '))
  try {
    return { result: await fn(), logs, errors }
  } finally {
    console.log = originalLog
    console.error = originalError
  }
}

function daemonEnv(stateDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    SKIPLEC_DAEMON_STATE_DIR: stateDir,
    SKIPLEC_DAEMON_NO_DOCKER: '1',
    SKIPLEC_CLAUDE_BIN: path.join(stateDir, 'missing-claude'),
    SKIPLEC_CODEX_BIN: path.join(stateDir, 'missing-codex'),
    SKIPLEC_AGY_BIN: path.join(stateDir, 'missing-agy'),
  }
}

test('cli: help, usage errors and stopped status', async () => {
  const stateDir = tempDir('cli-stop')
  const env = daemonEnv(stateDir)
  const help = await captureConsole(() => main(['--help'], env))
  assert.equal(help.result, 0)
  assert.match(help.logs.join('\n'), /start\|stop\|status/)

  const noAction = await captureConsole(() => main([], env))
  assert.equal(noAction.result, 2)

  const badAction = await captureConsole(() => main(['explode'], env))
  assert.equal(badAction.result, 2)
  assert.match(badAction.errors.join('\n'), /Unknown daemon action/)

  const badPort = await captureConsole(() => main(['start', '--port', '0'], env))
  assert.equal(badPort.result, 2)
  assert.match(badPort.errors.join('\n'), /--port/)

  const status = await captureConsole(() => main(['status'], env))
  assert.equal(status.result, 1)
  assert.match(status.logs.join('\n'), /not running/)
})

test('cli: startup listen plan warns when the Docker bridge gateway is unavailable', () => {
  const missing = startupListenPlan({}, () => undefined)
  assert.deepEqual(missing.hosts, ['127.0.0.1'])
  assert.match(missing.warning ?? '', /Docker bridge gateway was not found/)
  const found = startupListenPlan({}, () => '172.17.0.1')
  assert.deepEqual(found.hosts, ['127.0.0.1', '172.17.0.1'])
  assert.equal(found.warning, undefined)
  const explicit = startupListenPlan({ SKIPLEC_DAEMON_LISTEN: '127.0.0.1' }, () => undefined)
  assert.deepEqual(explicit.hosts, ['127.0.0.1'])
  assert.equal(explicit.warning, undefined)
  const noDocker = startupListenPlan({ SKIPLEC_DAEMON_NO_DOCKER: '1' }, () => undefined)
  assert.deepEqual(noDocker.hosts, ['127.0.0.1'])
  assert.equal(noDocker.warning, undefined)
})

test('cli: start prints a warning when Docker is not running', { timeout: 20000 }, async () => {
  const stateDir = tempDir('cli-no-docker')
  const emptyPath = tempDir('cli-empty-path')
  const env: NodeJS.ProcessEnv = { ...daemonEnv(stateDir), PATH: emptyPath }
  delete env.SKIPLEC_DAEMON_NO_DOCKER
  const port = await freePort()
  let supervisorPid = 0
  let workerPid = 0
  try {
    const started = await captureConsole(() => main(['start', '--port', String(port)], env))
    assert.equal(started.result, 0, started.errors.join('\n'))
    assert.match(started.errors.join('\n'), /warning: Docker bridge gateway was not found/)
    const state = readStateFile(resolveConfig(env).stateFile)
    assert.ok(state)
    supervisorPid = Number(fs.readFileSync(resolveConfig(env).pidFile, 'utf8').trim())
    workerPid = state.worker_pid
  } finally {
    const stopped = await captureConsole(() => main(['stop'], env))
    assert.equal(stopped.result, 0, stopped.errors.join('\n'))
    for (const pid of [supervisorPid, workerPid]) {
      if (pid && isPidAlive(pid)) process.kill(pid, 'SIGKILL')
    }
  }
})

test('cli: stop does not signal unrelated processes recorded under recycled PIDs', { timeout: 15000 }, async () => {
  const stateDir = tempDir('cli-recycled')
  const env = daemonEnv(stateDir)
  const config = resolveConfig(env)
  const supervisorLike = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  const workerLike = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  try {
    await waitFor(() => isPidAlive(supervisorLike.pid as number) && isPidAlive(workerLike.pid as number))
    writePidFile(config.pidFile, supervisorLike.pid as number)
    writeStateFile(config.stateFile, {
      supervisor_pid: supervisorLike.pid as number,
      worker_pid: workerLike.pid as number,
      supervisor_identity: 'proc:stale:supervisor',
      worker_identity: 'proc:stale:worker',
      port: 17890,
      listen_hosts: ['127.0.0.1'],
      listen_addresses: ['127.0.0.1:17890'],
      started_at: new Date().toISOString(),
      protocol_version: 2,
      version: '0.1.0',
    })
    const stopped = await captureConsole(() => main(['stop'], env))
    assert.equal(stopped.result, 0, stopped.errors.join('\n'))
    assert.match(stopped.logs.join('\n'), /not running/)
    assert.equal(isPidAlive(supervisorLike.pid as number), true)
    assert.equal(isPidAlive(workerLike.pid as number), true)
  } finally {
    for (const child of [supervisorLike, workerLike]) {
      try {
        process.kill(-(child.pid as number), 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }
})

test('cli: start and status report an older running daemon version with stop and start commands', async () => {
  const stateDir = tempDir('cli-old-protocol')
  const env = daemonEnv(stateDir)
  const config = resolveConfig(env)
  const port = await freePort()
  const credential = ensureCredential(config.credentialFile)
  const supervisorLike = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  const received: Array<{ protocol_version: unknown }> = []
  const oldDaemon = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      received.push(JSON.parse(body) as { protocol_version: unknown })
      const payload = JSON.stringify({
        error: {
          code: 'protocol_version_mismatch',
          message:
            'Protocol version mismatch: daemon speaks 1, client sent 2. ' +
            'Upgrade the Skiplec backend or restart the daemon so both use the same protocol version.',
          retryable: false,
          details: { daemon_protocol_version: 1, client_protocol_version: PROTOCOL_VERSION },
        },
      })
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(payload)
    })
  })
  try {
    await waitFor(() => isPidAlive(supervisorLike.pid as number))
    const supervisorPid = supervisorLike.pid as number
    writePidFile(config.pidFile, supervisorPid)
    writeStateFile(config.stateFile, {
      supervisor_pid: supervisorPid,
      worker_pid: supervisorPid,
      supervisor_identity: readProcessIdentity(supervisorPid),
      worker_identity: readProcessIdentity(supervisorPid),
      port,
      listen_hosts: ['127.0.0.1'],
      listen_addresses: [`127.0.0.1:${port}`],
      started_at: new Date().toISOString(),
      protocol_version: 1,
      version: '0.1.0',
    })
    await new Promise<void>((resolve) => oldDaemon.listen(port, '127.0.0.1', resolve))

    const started = await captureConsole(() => main(['start', '--port', String(port)], env))
    assert.equal(started.result, 1)
    const startErrors = started.errors.join('\n')
    assert.match(startErrors, /older daemon version/)
    assert.match(startErrors, /protocol v1/)
    assert.match(startErrors, new RegExp(`this CLI uses protocol v${PROTOCOL_VERSION}`))
    assert.match(startErrors, /npm run -s skiplec -- daemon stop/)
    assert.match(startErrors, /npm run -s skiplec -- daemon start/)
    assert.equal(started.logs.join('\n').includes('already running'), false)
    assert.equal(received.length, 1)
    assert.equal(received[0]?.protocol_version, PROTOCOL_VERSION)

    const status = await captureConsole(() => main(['status', '--port', String(port)], env))
    assert.equal(status.result, 1)
    assert.match(status.errors.join('\n'), /older daemon version/)
    assert.match(status.errors.join('\n'), /npm run -s skiplec -- daemon stop/)
    assert.equal(received[1]?.protocol_version, PROTOCOL_VERSION)
    assert.equal(credential.length > 0, true)
  } finally {
    oldDaemon.closeAllConnections?.()
    await new Promise<void>((resolve) => oldDaemon.close(() => resolve()))
    try {
      process.kill(-(supervisorLike.pid as number), 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
})

test('cli: stop stops a daemon recorded by the previous version', { timeout: 15000 }, async () => {
  const stateDir = tempDir('cli-stop-old')
  const env = daemonEnv(stateDir)
  const config = resolveConfig(env)
  const supervisorLike = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  const workerLike = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  try {
    await waitFor(() => isPidAlive(supervisorLike.pid as number) && isPidAlive(workerLike.pid as number))
    const supervisorPid = supervisorLike.pid as number
    const workerPid = workerLike.pid as number
    writePidFile(config.pidFile, supervisorPid)
    writeStateFile(config.stateFile, {
      supervisor_pid: supervisorPid,
      worker_pid: workerPid,
      supervisor_identity: readProcessIdentity(supervisorPid),
      worker_identity: readProcessIdentity(workerPid),
      port: 17890,
      listen_hosts: ['127.0.0.1'],
      listen_addresses: ['127.0.0.1:17890'],
      started_at: new Date().toISOString(),
      protocol_version: 1,
      version: '0.1.0',
    })
    const stopped = await captureConsole(() => main(['stop'], env))
    assert.equal(stopped.result, 0, stopped.errors.join('\n'))
    assert.match(stopped.logs.join('\n'), /Skiplec daemon stopped/)
    await waitFor(() => !isPidAlive(supervisorPid) && !isPidAlive(workerPid))
    assert.equal(fs.existsSync(config.pidFile), false)
    assert.equal(fs.existsSync(config.stateFile), false)
  } finally {
    for (const child of [supervisorLike, workerLike]) {
      try {
        process.kill(-(child.pid as number), 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }
})

test('cli: start migrates the legacy credential layout once', { timeout: 30000 }, async () => {
  const stateDir = tempDir('cli-migrate')
  const env = daemonEnv(stateDir)
  const config = resolveConfig(env)
  const legacyCredential = path.join(stateDir, 'daemon-credential')
  fs.writeFileSync(legacyCredential, 'legacy-cli-credential-123456\n', { mode: 0o600 })
  const legacyEmptyCwd = path.join(stateDir, 'empty-cwd')
  fs.mkdirSync(legacyEmptyCwd, { recursive: true })
  const legacyClaudeHome = path.join(stateDir, 'claude-home')
  const legacyCodexHome = path.join(stateDir, 'codex-home')
  fs.mkdirSync(legacyClaudeHome, { recursive: true })
  fs.mkdirSync(legacyCodexHome, { recursive: true })
  const port = await freePort()
  let supervisorPid = 0
  let workerPid = 0
  try {
    const started = await captureConsole(() => main(['start', '--port', String(port)], env))
    assert.equal(started.result, 0, started.errors.join('\n'))
    assert.match(started.logs.join('\n'), /Migrated the legacy daemon layout/)
    assert.equal(fs.readFileSync(config.credentialFile, 'utf8').trim(), 'legacy-cli-credential-123456')
    assert.equal(fs.existsSync(legacyCredential), false)
    assert.equal(fs.existsSync(legacyEmptyCwd), false)
    assert.equal(fs.existsSync(path.join(stateDir, LAYOUT_MIGRATION_MARKER)), true)
    assert.equal(fs.existsSync(legacyClaudeHome), false)
    assert.equal(fs.existsSync(legacyCodexHome), false)
    assert.equal(fs.existsSync(path.join(stateDir, HARNESS_HOME_MIGRATION_MARKER)), true)
    const state = readStateFile(config.stateFile)
    assert.ok(state)
    supervisorPid = Number(fs.readFileSync(config.pidFile, 'utf8').trim())
    workerPid = state.worker_pid
  } finally {
    await captureConsole(() => main(['stop'], env))
    for (const pid of [supervisorPid, workerPid]) {
      if (pid && isPidAlive(pid)) process.kill(pid, 'SIGKILL')
    }
  }
})

test('cli: start is idempotent, worker crashes restart, status works and stop cleans up', { timeout: 45000 }, async () => {
  const stateDir = tempDir('cli-run')
  const env = daemonEnv(stateDir)
  const port = await freePort()
  const config = resolveConfig(env)
  config.port = port
  let supervisorPid = 0
  let workerPid = 0
  try {
    const started = await captureConsole(() => main(['start', '--port', String(port)], env))
    assert.equal(started.result, 0, started.errors.join('\n'))
    const startedText = started.logs.join('\n')
    assert.match(startedText, /Skiplec daemon is running/)
    assert.match(startedText, /providers:\n\s+claude \(Claude Code\): unavailable \(not_installed\): .*SKIPLEC_CLAUDE_BIN/)
    assert.match(startedText, /codex \(Codex\): unavailable \(not_installed\): .*SKIPLEC_CODEX_BIN/)
    assert.match(startedText, /antigravity \(Antigravity\): unavailable \(not_installed\): .*SKIPLEC_AGY_BIN/)
    assert.equal(fs.statSync(config.credentialFile).mode & 0o777, 0o600)
    const state = readStateFile(config.stateFile)
    assert.ok(state)
    assert.equal(state.port, port)
    assert.deepEqual(state.listen_addresses, [`127.0.0.1:${port}`])
    supervisorPid = Number(fs.readFileSync(config.pidFile, 'utf8').trim())
    workerPid = state.worker_pid
    assert.equal(state.supervisor_pid, supervisorPid)
    assert.equal(isPidAlive(supervisorPid), true)
    assert.equal(isPidAlive(workerPid), true)

    const credential = ensureCredential(config.credentialFile)
    const health = await handshake(port, credential, 2000)
    assert.equal(health.status, 200)

    const again = await captureConsole(() => main(['start', '--port', String(port)], env))
    assert.equal(again.result, 0)
    assert.match(again.logs.join('\n'), /already running/)
    assert.equal(Number(fs.readFileSync(config.pidFile, 'utf8').trim()), supervisorPid)

    process.kill(workerPid, 'SIGKILL')
    await waitFor(() => {
      const current = readStateFile(config.stateFile)
      return Boolean(current && current.worker_pid !== workerPid && isPidAlive(current.worker_pid))
    })
    const afterCrash = readStateFile(config.stateFile)
    assert.ok(afterCrash)
    assert.notEqual(afterCrash.worker_pid, workerPid)
    assert.equal(afterCrash.supervisor_pid, supervisorPid)
    workerPid = afterCrash.worker_pid
    let ready = false
    for (let attempt = 0; attempt < 40 && !ready; attempt += 1) {
      const result = await handshake(port, credential, 1000)
      ready = result.status === 200
      if (!ready) await sleep(100)
    }
    assert.equal(ready, true, 'restarted worker should answer handshake')

    const status = await captureConsole(() => main(['status', '--port', String(port)], env))
    assert.equal(status.result, 0)
    const statusText = status.logs.join('\n')
    assert.match(statusText, /Skiplec daemon is running/)
    assert.match(statusText, /providers:\n\s+claude \(Claude Code\): unavailable \(not_installed\): .*SKIPLEC_CLAUDE_BIN/)
    assert.match(statusText, /codex \(Codex\): unavailable \(not_installed\): .*SKIPLEC_CODEX_BIN/)

    const stopped = await captureConsole(() => main(['stop'], env))
    assert.equal(stopped.result, 0)
    assert.match(stopped.logs.join('\n'), /Skiplec daemon stopped/)
    await waitFor(() => !isPidAlive(supervisorPid) && !isPidAlive(workerPid))
    assert.equal(fs.existsSync(config.pidFile), false)
    assert.equal(fs.existsSync(config.stateFile), false)

    const afterStop = await captureConsole(() => main(['status'], env))
    assert.equal(afterStop.result, 1)
  } finally {
    try {
      if (supervisorPid && isPidAlive(supervisorPid)) process.kill(supervisorPid, 'SIGKILL')
    } catch {
      // Already gone.
    }
    try {
      if (workerPid && isPidAlive(workerPid)) process.kill(workerPid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
})

test('cli: stop ends a worker orphaned by a killed supervisor, frees the port and status points to stop', { timeout: 45000 }, async () => {
  const stateDir = tempDir('cli-orphan-stop')
  const env = daemonEnv(stateDir)
  const port = await freePort()
  const config = resolveConfig(env)
  let supervisorPid = 0
  let workerPid = 0
  try {
    const started = await captureConsole(() => main(['start', '--port', String(port)], env))
    assert.equal(started.result, 0, started.errors.join('\n'))
    const state = readStateFile(config.stateFile)
    assert.ok(state)
    supervisorPid = Number(fs.readFileSync(config.pidFile, 'utf8').trim())
    workerPid = state.worker_pid

    process.kill(supervisorPid, 'SIGKILL')
    await waitFor(() => !isPidAlive(supervisorPid))
    assert.equal(isPidAlive(workerPid), true)

    const status = await captureConsole(() => main(['status', '--port', String(port)], env))
    assert.equal(status.result, 1)
    assert.match(status.logs.join('\n'), new RegExp(`worker.*${workerPid}`))
    assert.match(status.logs.join('\n'), /daemon stop/)

    const stopped = await captureConsole(() => main(['stop'], env))
    assert.equal(stopped.result, 0, stopped.errors.join('\n'))
    assert.match(stopped.logs.join('\n'), /Skiplec daemon stopped/)
    await waitFor(() => !isPidAlive(workerPid))
    await waitForListenable(port)
  } finally {
    for (const pid of [supervisorPid, workerPid]) {
      try {
        if (pid && isPidAlive(pid)) process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }
})

test('cli: start replaces a worker orphaned by a killed supervisor', { timeout: 45000 }, async () => {
  const stateDir = tempDir('cli-orphan-start')
  const env = daemonEnv(stateDir)
  const port = await freePort()
  const config = resolveConfig(env)
  let supervisorPid = 0
  let workerPid = 0
  let nextWorkerPid = 0
  try {
    const started = await captureConsole(() => main(['start', '--port', String(port)], env))
    assert.equal(started.result, 0, started.errors.join('\n'))
    const state = readStateFile(config.stateFile)
    assert.ok(state)
    supervisorPid = Number(fs.readFileSync(config.pidFile, 'utf8').trim())
    workerPid = state.worker_pid

    process.kill(supervisorPid, 'SIGKILL')
    await waitFor(() => !isPidAlive(supervisorPid))
    assert.equal(isPidAlive(workerPid), true)

    const restarted = await captureConsole(() => main(['start', '--port', String(port)], env))
    assert.equal(restarted.result, 0, restarted.errors.join('\n'))
    await waitFor(() => !isPidAlive(workerPid))
    const nextState = readStateFile(config.stateFile)
    assert.ok(nextState)
    nextWorkerPid = nextState.worker_pid
    supervisorPid = Number(fs.readFileSync(config.pidFile, 'utf8').trim())
    assert.notEqual(nextWorkerPid, workerPid)
    assert.equal(isPidAlive(nextWorkerPid), true)
    const credential = ensureCredential(config.credentialFile)
    const result = await handshake(port, credential, 2000)
    assert.equal(result.status, 200)
    assert.equal(result.handshake?.daemon.pid, nextWorkerPid)
  } finally {
    await captureConsole(() => main(['stop'], env))
    for (const pid of [supervisorPid, workerPid, nextWorkerPid]) {
      try {
        if (pid && isPidAlive(pid)) process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }
})

test('cli: stop finds an orphan worker by handshake when the state file is missing', { timeout: 45000 }, async () => {
  const stateDir = tempDir('cli-orphan-nostate')
  const env = daemonEnv(stateDir)
  const port = await freePort()
  const config = resolveConfig(env)
  let supervisorPid = 0
  let workerPid = 0
  try {
    const started = await captureConsole(() => main(['start', '--port', String(port)], env))
    assert.equal(started.result, 0, started.errors.join('\n'))
    const state = readStateFile(config.stateFile)
    assert.ok(state)
    supervisorPid = Number(fs.readFileSync(config.pidFile, 'utf8').trim())
    workerPid = state.worker_pid

    process.kill(supervisorPid, 'SIGKILL')
    await waitFor(() => !isPidAlive(supervisorPid))
    fs.unlinkSync(config.stateFile)

    const stopped = await captureConsole(() => main(['stop', '--port', String(port)], env))
    assert.equal(stopped.result, 0, stopped.errors.join('\n'))
    assert.match(stopped.logs.join('\n'), /Skiplec daemon stopped/)
    await waitFor(() => !isPidAlive(workerPid))
    await waitForListenable(port)
  } finally {
    for (const pid of [supervisorPid, workerPid]) {
      try {
        if (pid && isPidAlive(pid)) process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }
})

test('cli: stop and start leave an unrelated HTTP server on the port alone', { timeout: 30000 }, async () => {
  const stateDir = tempDir('cli-port-occupied')
  const env = daemonEnv(stateDir)
  const config = resolveConfig(env)
  ensureCredential(config.credentialFile)
  const port = await freePort()
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('another service')
  })
  try {
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))

    const stopped = await captureConsole(() => main(['stop', '--port', String(port)], env))
    assert.equal(stopped.result, 0, stopped.errors.join('\n'))
    assert.match(stopped.logs.join('\n'), new RegExp(`port ${port}.*another program`))

    const started = await captureConsole(() => main(['start', '--port', String(port)], env))
    assert.equal(started.result, 1)
    assert.match(started.errors.join('\n'), new RegExp(`port ${port}.*another program`))
    assert.equal(fs.existsSync(config.pidFile), false)
    assert.equal(fs.existsSync(config.stateFile), false)

    const answered = await fetch(`http://127.0.0.1:${port}/`)
    assert.equal(answered.status, 200)
    assert.equal(await answered.text(), 'another service')
    assert.equal(server.listening, true)
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
