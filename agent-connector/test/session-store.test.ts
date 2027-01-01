import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { DaemonError } from '../src/protocol.js'
import { SessionStore, type SessionDirs } from '../src/session-store.js'

const tempDirs: string[] = []

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `skiplec-ac-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function makeDirs(root: string, name: string): SessionDirs {
  const base = path.join(root, name)
  const home = path.join(base, 'home')
  const provider = path.join(base, 'provider')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(provider, { recursive: true })
  return { home, provider }
}

function emptyDirs(root: string, name: string): SessionDirs {
  const base = path.join(root, name)
  return { home: path.join(base, 'home'), provider: path.join(base, 'provider') }
}

function prepareEmpty(dirs: SessionDirs): void {
  fs.mkdirSync(dirs.home, { recursive: true })
  fs.mkdirSync(dirs.provider, { recursive: true })
}

function writeFile(root: string, relative: string, content: string): void {
  const full = path.join(root, relative)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
}

function listTree(root: string): Record<string, string> {
  const result: Record<string, string> = {}
  if (!fs.existsSync(root)) return result
  const walk = (dir: string, prefix: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      const stat = fs.lstatSync(full)
      if (stat.isDirectory()) {
        result[`${rel}/`] = ''
        walk(full, rel)
      } else if (stat.isFile()) {
        result[rel] = fs.readFileSync(full, 'utf8')
      } else {
        result[rel] = `<${stat.mode}>`
      }
    }
  }
  walk(root, '')
  return result
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof DaemonError)
    assert.equal(error.code, code)
    return true
  })
}

test('save and restore round-trips nested files and excludes login files', async () => {
  const root = tempDir('store')
  const work = tempDir('work')
  const store = new SessionStore({ root })
  const dirs = makeDirs(work, 'source')
  writeFile(dirs.home, 'notes/deep/file.txt', 'hello nested')
  writeFile(dirs.home, '.claude/.credentials.json', '{"token":"secret"}')
  writeFile(dirs.home, '.claude/projects/session.jsonl', 'transcript')
  writeFile(dirs.provider, 'codex/session.json', '{"id":"abc"}')
  writeFile(dirs.provider, 'auth.json', 'secret-provider-login')

  await store.save('s1', 'codex', 'harness-42', dirs, {
    home: ['.claude/.credentials.json'],
    provider: ['auth.json'],
  })

  const snapshot = path.join(root, 's1')
  assert.equal(fs.statSync(snapshot).mode & 0o777, 0o700)
  assert.equal(fs.statSync(path.join(snapshot, 'home')).mode & 0o777, 0o700)
  assert.equal(fs.statSync(path.join(snapshot, 'provider')).mode & 0o777, 0o700)
  assert.equal(fs.statSync(path.join(snapshot, 'session.json')).mode & 0o777, 0o600)
  const manifest = JSON.parse(fs.readFileSync(path.join(snapshot, 'session.json'), 'utf8'))
  assert.equal(manifest.provider, 'codex')
  assert.equal(manifest.harness_session_id, 'harness-42')
  assert.equal(typeof manifest.saved_at, 'number')

  const restored = emptyDirs(work, 'restored')
  prepareEmpty(restored)
  const harnessSessionId = await store.restore('s1', 'codex', restored)
  assert.equal(harnessSessionId, 'harness-42')

  assert.deepEqual(listTree(restored.home), {
    '.claude/': '',
    '.claude/projects/': '',
    '.claude/projects/session.jsonl': 'transcript',
    'notes/': '',
    'notes/deep/': '',
    'notes/deep/file.txt': 'hello nested',
  })
  assert.deepEqual(listTree(restored.provider), {
    'codex/': '',
    'codex/session.json': '{"id":"abc"}',
  })
  assert.equal(fs.statSync(path.join(restored.home, 'notes/deep/file.txt')).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.join(restored.provider, 'codex')).mode & 0o777, 0o700)
})

test('symlinks and hardlinks in home are skipped in snapshot and restore', async () => {
  const root = tempDir('store')
  const work = tempDir('work')
  const store = new SessionStore({ root })
  const dirs = makeDirs(work, 'source')
  const outside = path.join(work, 'outside.txt')
  fs.writeFileSync(outside, 'external secret')
  writeFile(dirs.home, 'normal.txt', 'normal')
  fs.symlinkSync(outside, path.join(dirs.home, 'link-to-outside'))
  fs.linkSync(outside, path.join(dirs.home, 'hard-to-outside'))

  await store.save('s1', 'claude', 'hs', dirs, { home: [], provider: [] })

  const snapshotHome = path.join(root, 's1/home')
  assert.deepEqual(fs.readdirSync(snapshotHome).sort(), ['normal.txt'])

  const restored = emptyDirs(work, 'restored')
  prepareEmpty(restored)
  await store.restore('s1', 'claude', restored)
  assert.deepEqual(fs.readdirSync(restored.home).sort(), ['normal.txt'])
  assert.equal(fs.readFileSync(path.join(restored.home, 'normal.txt'), 'utf8'), 'normal')
  assert.equal(fs.lstatSync(path.join(restored.home, 'normal.txt')).nlink, 1)
})

test('two snapshots stay independent when restoring one, changing it and saving another', async () => {
  const root = tempDir('store')
  const work = tempDir('work')
  const store = new SessionStore({ root })
  const dirs = makeDirs(work, 'source')
  writeFile(dirs.home, 'chat/log.jsonl', 'turn 1')
  writeFile(dirs.home, 'keep.txt', 'keep')

  await store.save('a', 'claude', 'hs-a', dirs, { home: [], provider: [] })

  const branch = emptyDirs(work, 'branch')
  prepareEmpty(branch)
  assert.equal(await store.restore('a', 'claude', branch), 'hs-a')

  writeFile(branch.home, 'chat/log.jsonl', 'turn 1\nturn 2')
  writeFile(branch.home, 'new.txt', 'new file')
  fs.rmSync(path.join(branch.home, 'keep.txt'))
  await store.save('b', 'claude', 'hs-b', branch, { home: [], provider: [] })

  const restoredA = emptyDirs(work, 'restored-a')
  prepareEmpty(restoredA)
  await store.restore('a', 'claude', restoredA)
  assert.deepEqual(listTree(restoredA.home), {
    'chat/': '',
    'chat/log.jsonl': 'turn 1',
    'keep.txt': 'keep',
  })

  const restoredB = emptyDirs(work, 'restored-b')
  prepareEmpty(restoredB)
  await store.restore('b', 'claude', restoredB)
  assert.deepEqual(listTree(restoredB.home), {
    'chat/': '',
    'chat/log.jsonl': 'turn 1\nturn 2',
    'new.txt': 'new file',
  })
})

test('missing, provider-mismatched, expired and corrupt snapshots are session_not_found', async () => {
  const root = tempDir('store')
  const work = tempDir('work')
  let current = 1_000_000
  const ttlMs = 10_000
  const store = new SessionStore({ root, ttlMs, now: () => current })
  const dirs = makeDirs(work, 'source')
  writeFile(dirs.home, 'f.txt', 'data')

  await store.save('s1', 'claude', 'hs', dirs, { home: [], provider: [] })

  const missing = emptyDirs(work, 'missing')
  prepareEmpty(missing)
  await expectCode(store.restore('unknown', 'claude', missing), 'session_not_found')

  const mismatch = emptyDirs(work, 'mismatch')
  prepareEmpty(mismatch)
  await expectCode(store.restore('s1', 'codex', mismatch), 'session_not_found')

  current += ttlMs + 1
  const expired = emptyDirs(work, 'expired')
  prepareEmpty(expired)
  await expectCode(store.restore('s1', 'claude', expired), 'session_not_found')

  current = 1_000_000
  writeFile(dirs.home, 'f.txt', 'data2')
  await store.save('s2', 'claude', 'hs2', dirs, { home: [], provider: [] })
  fs.writeFileSync(path.join(root, 's2/session.json'), '{not json')
  const corrupt = emptyDirs(work, 'corrupt')
  prepareEmpty(corrupt)
  await expectCode(store.restore('s2', 'claude', corrupt), 'session_not_found')
})

test('save cleanup removes only the oldest snapshots beyond maxSessions', async () => {
  const root = tempDir('store')
  const work = tempDir('work')
  let current = 1_000_000
  const store = new SessionStore({ root, maxSessions: 2, now: () => current })
  const dirs = makeDirs(work, 'source')

  for (const id of ['s1', 's2', 's3']) {
    current += 1000
    writeFile(dirs.home, 'f.txt', id)
    await store.save(id, 'claude', `hs-${id}`, dirs, { home: [], provider: [] })
  }

  assert.deepEqual(fs.readdirSync(root).sort(), ['s2', 's3'])
  const restored = emptyDirs(work, 'restored')
  prepareEmpty(restored)
  await expectCode(store.restore('s1', 'claude', restored), 'session_not_found')
  assert.equal(await store.restore('s2', 'claude', restored), 'hs-s2')
})

test('failed save leaves no partial snapshot and keeps the previous snapshot', async () => {
  const root = tempDir('store')
  const work = tempDir('work')
  const store = new SessionStore({ root })
  const dirs = makeDirs(work, 'source')
  writeFile(dirs.home, 'f.txt', 'original')
  await store.save('s1', 'claude', 'hs-old', dirs, { home: [], provider: [] })

  const missingHome = path.join(work, 'missing-home')
  await assert.rejects(
    store.save('s1', 'claude', 'hs-new', { home: missingHome, provider: dirs.provider }, {
      home: [],
      provider: [],
    }),
  )

  assert.deepEqual(fs.readdirSync(root).sort(), ['s1'])
  const restored = emptyDirs(work, 'restored')
  prepareEmpty(restored)
  assert.equal(await store.restore('s1', 'claude', restored), 'hs-old')
  assert.deepEqual(listTree(restored.home), { 'f.txt': 'original' })
})

test('invalid session id is rejected as invalid_request', async () => {
  const root = tempDir('store')
  const work = tempDir('work')
  const store = new SessionStore({ root })
  const dirs = makeDirs(work, 'source')
  await expectCode(
    store.save('../escape', 'claude', 'hs', dirs, { home: [], provider: [] }),
    'invalid_request',
  )
  const restored = emptyDirs(work, 'restored')
  prepareEmpty(restored)
  await expectCode(store.restore('bad/id', 'claude', restored), 'invalid_request')
})
