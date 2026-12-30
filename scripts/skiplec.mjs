/* eslint-env node */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Repository root: scripts/skiplec.mjs is one level below it. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const MIN_NODE_VERSION = '22.18'

function message(error) {
  return error instanceof Error ? error.message : String(error)
}

export function satisfiesNodeVersion(version) {
  const [major = 0, minor = 0] = String(version)
    .split('.')
    .map((part) => Number.parseInt(part, 10))
  const [needMajor, needMinor] = MIN_NODE_VERSION.split('.').map(Number)
  return major > needMajor || (major === needMajor && minor >= needMinor)
}

/** npm and pnpm forward an opening `--` as an argument; commands start at the first real token. */
export function normalizeArgv(argv) {
  let index = 0
  while (argv[index] === '--') index += 1
  return argv.slice(index)
}

/** Runs `daemon <action>` with Node's built-in type stripping, so a fresh clone needs no node_modules. */
export async function runDaemonCli(argv, io = {}) {
  const stderr = io.stderr ?? ((line) => process.stderr.write(`${line}\n`))
  const stdout = io.stdout ?? ((line) => process.stdout.write(`${line}\n`))
  const nodeVersion = io.nodeVersion ?? process.versions.node
  if (!satisfiesNodeVersion(nodeVersion)) {
    stderr(`error: the daemon command requires Node.js >= ${MIN_NODE_VERSION} (running ${nodeVersion})`)
    return 1
  }
  let parseDaemon
  let UsageError
  let runDaemon
  try {
    const [argsModule, daemonModule] = await Promise.all([
      import('./skiplec/args.ts'),
      import('./skiplec/daemon.ts'),
    ])
    parseDaemon = argsModule.parseDaemon
    UsageError = argsModule.UsageError
    runDaemon = io.runDaemon ?? daemonModule.runDaemon
  } catch (error) {
    stderr(`error: ${message(error)}`)
    return 1
  }
  try {
    const parsed = parseDaemon(argv)
    if (parsed.kind === 'help') {
      stdout(parsed.text)
      return 0
    }
    return await runDaemon(parsed.options)
  } catch (error) {
    stderr(`error: ${message(error)}`)
    if (error instanceof UsageError) {
      stderr('Run "npm run -s skiplec -- daemon --help" for usage.')
      return 2
    }
    return 1
  }
}

/**
 * Runs note and paper through vite-node in this process, so one Ctrl+C reaches the CLI exactly once.
 * The CLI sets the exit code itself.
 */
export async function runViteNodeCli(argv, io = {}) {
  const stderr = io.stderr ?? ((line) => process.stderr.write(`${line}\n`))
  const rootDir = io.rootDir ?? REPO_ROOT
  const load = io.load ?? ((url) => import(url))
  const viteNodeBin = path.join(rootDir, 'node_modules', 'vite-node', 'vite-node.mjs')
  if (!(io.exists ?? existsSync)(viteNodeBin)) {
    stderr(`error: the Skiplec CLI needs the repository dependencies; run "npm ci" in ${rootDir} first`)
    return 1
  }
  process.argv = [process.argv[0], viteNodeBin, path.join(rootDir, 'scripts', 'skiplec-cli.ts'), ...argv]
  await load(pathToFileURL(viteNodeBin).href)
  return undefined
}

export async function runCli(rawArgv, io = {}) {
  const argv = normalizeArgv(rawArgv)
  if (argv[0] === 'daemon') return runDaemonCli(argv.slice(1), io)
  return runViteNodeCli(argv, io)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runCli(process.argv.slice(2))
}
