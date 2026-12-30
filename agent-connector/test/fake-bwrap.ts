import fs from 'node:fs'
import path from 'node:path'

export function fakeBwrapScript(logFile: string): string {
  return `#!${process.execPath}
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const logFile = ${JSON.stringify(logFile)}
const argv = process.argv.slice(2)
fs.appendFileSync(
  logFile,
  JSON.stringify({
    argv,
    cwd: process.cwd(),
    env: {
      HOME: process.env.HOME ?? null,
      TMPDIR: process.env.TMPDIR ?? null,
      PATH: process.env.PATH ?? null,
      LANG: process.env.LANG ?? null,
      CODEX_HOME: process.env.CODEX_HOME ?? null,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null,
      HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
      CLAUDECODE: process.env.CLAUDECODE ?? null,
      CLAUDE_CODE_ENTRYPOINT: process.env.CLAUDE_CODE_ENTRYPOINT ?? null,
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null,
      KEEP_ME: process.env.KEEP_ME ?? null,
    },
  }) + '\\n',
)
if (argv[argv.length - 1] === '/usr/bin/true' && argv.includes('--ro-bind') && argv.includes('/')) {
  process.exit(0)
}
const separator = argv.indexOf('--')
if (separator < 0) process.exit(0)
const mounts = []
for (let i = 0; i < separator; i += 1) {
  if ((argv[i] === '--bind' || argv[i] === '--ro-bind') && i + 2 <= separator) {
    const source = argv[i + 1]
    const target = argv[i + 2]
    if (source && target && target !== '/') mounts.push({ source, target })
  }
}
mounts.sort((a, b) => b.target.length - a.target.length)
const mapPath = (value) => {
  for (const mount of mounts) {
    if (value === mount.target) return mount.source
    if (value.startsWith(mount.target + '/')) return path.join(mount.source, value.slice(mount.target.length + 1))
  }
  return value
}
let cwd = process.cwd()
for (const mount of mounts) {
  if (mount.target === '/workspace') cwd = mount.source
}
const command = mapPath(argv[separator + 1])
const args = argv.slice(separator + 2).map(mapPath)
const childEnv = { ...process.env }
for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
  const value = childEnv[key]
  if (!value) continue
  childEnv[key.startsWith('CODEX') ? 'FAKE_SANDBOX_CODEX_HOME' : 'FAKE_SANDBOX_CONFIG_DIR'] = value
  childEnv[key] = mapPath(value)
}
const child = spawn(command, args, {
  cwd,
  env: childEnv,
  stdio: 'inherit',
})
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 1)
})
child.on('error', () => process.exit(1))
`
}

export function writeFakeBwrap(dir: string, logFile = path.join(dir, 'bwrap.jsonl')): { bwrapBin: string; logFile: string } {
  const bwrapBin = path.join(dir, 'fake-bwrap.mjs')
  fs.writeFileSync(bwrapBin, fakeBwrapScript(logFile), { mode: 0o755 })
  return { bwrapBin, logFile }
}

export function readBwrapEvents(logFile: string): Array<Record<string, any>> {
  if (!fs.existsSync(logFile)) return []
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

export function assertSandboxArgs(argv: string[]): void {
  for (const expected of ['--unshare-all', '--unshare-net', '--die-with-parent', '--new-session', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--chdir', '/workspace']) {
    if (!argv.includes(expected)) throw new Error(`missing bwrap option ${expected}: ${argv.join(' ')}`)
  }
  if (argv.includes('--share-net')) throw new Error(`sandbox must not share the host network namespace: ${argv.join(' ')}`)
}
