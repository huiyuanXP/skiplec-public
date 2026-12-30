import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import {
  ChildRegistry,
  isPidAlive,
  readChildRegistry,
  readProcessIdentity,
  reapRecordedChildren,
  snapshotProcessTree,
  terminateProcessTree,
} from '../src/process-tree.js'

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

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(30)
  }
  throw new Error('condition was not met in time')
}

function writeChildTreeScript(dir: string, ignoreTerm: boolean): { script: string; pidFile: string } {
  const script = path.join(dir, 'tree.mjs')
  const pidFile = path.join(dir, 'pids.json')
  fs.writeFileSync(
    script,
    `
import { spawn } from 'node:child_process'
import fs from 'node:fs'
if (${ignoreTerm}) process.on('SIGTERM', () => {})
const inner = ${ignoreTerm} ? "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)" : 'setInterval(() => {}, 1000)'
const child = spawn(process.execPath, ['-e', inner], { stdio: 'ignore' })
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ root: process.pid, child: child.pid }))
setInterval(() => {}, 1000)
`,
  )
  return { script, pidFile }
}

test('terminateProcessTree kills a detached process group and its child', async () => {
  const dir = tempDir('tree')
  const { script, pidFile } = writeChildTreeScript(dir, false)
  const root = spawn(process.execPath, [script], { detached: true, stdio: 'ignore' })
  try {
    await waitFor(() => fs.existsSync(pidFile))
    const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as { root: number; child: number }
    assert.equal(pids.root, root.pid)
    assert.equal(isPidAlive(pids.root), true)
    assert.equal(isPidAlive(pids.child), true)
    const snapshot = snapshotProcessTree(pids.root)
    assert.equal(snapshot.includes(pids.root), true)
    assert.equal(snapshot.includes(pids.child), true)

    await terminateProcessTree(pids.root, 500)
    await waitFor(() => !isPidAlive(pids.root) && !isPidAlive(pids.child))
    assert.deepEqual(snapshotProcessTree(pids.root), [])
  } finally {
    try {
      process.kill(-(root.pid as number), 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
})

test('terminateProcessTree escalates to SIGKILL when processes ignore SIGTERM', async () => {
  const dir = tempDir('tree-ignore')
  const { script, pidFile } = writeChildTreeScript(dir, true)
  const root = spawn(process.execPath, [script], { detached: true, stdio: 'ignore' })
  try {
    await waitFor(() => fs.existsSync(pidFile))
    const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as { root: number; child: number }
    await terminateProcessTree(pids.root, 150)
    await waitFor(() => !isPidAlive(pids.root) && !isPidAlive(pids.child), 3000)
    assert.equal(isPidAlive(pids.root), false)
    assert.equal(isPidAlive(pids.child), false)
  } finally {
    try {
      process.kill(-(root.pid as number), 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
})

test('ChildRegistry persists pids with 0600 and reapRecordedChildren cleans them', async () => {
  const dir = tempDir('registry')
  const file = path.join(dir, 'children.json')
  const registry = new ChildRegistry(file)
  assert.deepEqual(readChildRegistry(file), [])

  const { script, pidFile } = writeChildTreeScript(dir, false)
  const child = spawn(process.execPath, [script], { detached: true, stdio: 'ignore' })
  try {
    await waitFor(() => fs.existsSync(pidFile))
    const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as { root: number; child: number }
    registry.add(pids.root)
    const added = readChildRegistry(file)
    assert.equal(added.length, 1)
    assert.equal(added[0].pid, pids.root)
    assert.match(added[0].identity ?? '', /^proc:/)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    registry.add(pids.child)
    assert.deepEqual(registry.snapshot().sort(), [pids.root, pids.child].sort())
    registry.remove(pids.child)
    assert.deepEqual(readChildRegistry(file).map((entry) => entry.pid), [pids.root])

    await reapRecordedChildren(file, 400)
    await waitFor(() => !isPidAlive(pids.root) && !isPidAlive(pids.child))
    assert.deepEqual(readChildRegistry(file), [])
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  } finally {
    try {
      process.kill(-(child.pid as number), 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
})

test('reapRecordedChildren ignores stale identities and legacy PID-only entries', async () => {
  const dir = tempDir('registry-stale')
  const file = path.join(dir, 'children.json')
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  try {
    await waitFor(() => isPidAlive(unrelated.pid as number))
    const identity = readProcessIdentity(unrelated.pid as number)
    assert.ok(identity)
    fs.writeFileSync(
      file,
      JSON.stringify([{ pid: unrelated.pid, identity: 'proc:stale:unrelated' }, unrelated.pid]),
      { mode: 0o600 },
    )
    await reapRecordedChildren(file, 200)
    await sleep(200)
    assert.equal(isPidAlive(unrelated.pid as number), true)

    fs.writeFileSync(file, JSON.stringify([{ pid: unrelated.pid, identity }]), { mode: 0o600 })
    await reapRecordedChildren(file, 400)
    await waitFor(() => !isPidAlive(unrelated.pid as number))
  } finally {
    try {
      process.kill(-(unrelated.pid as number), 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
})
