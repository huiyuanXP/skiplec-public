/**
 * Import first in a browser smoke: on a Linux machine with Docker it reruns the script inside a container that has only
 * a loopback interface, then exits with its status.
 *
 * Chromium aborts requests in flight with net::ERR_NETWORK_CHANGED whenever a network interface of its host gains or
 * loses an address, and every Docker network or container started on the machine does that. In its own network namespace
 * the browser sees no interface change. The container sees the home, temporary and checkout directories at their usual
 * paths, so node_modules, the Playwright browsers and output files are the ones on this machine; so are the fonts, which
 * decide text sizes.
 *
 * SMOKE_BROWSER=webkit runs in Playwright's own image. The WebKit that Playwright downloads on Ubuntu is tied to that
 * release's system libraries, which the Chromium image does not carry; Playwright's image holds both.
 *
 * SMOKE_NETWORK names another Docker network mode, such as `container:<name>` for a page served by a container, or
 * `host` to run directly, for example with a visible browser. The PDF smoke pointed at an existing service by
 * PDF_SMOKE_BASE_URL runs directly, unless SMOKE_NETWORK says otherwise. GitHub runners change no networks during a
 * smoke.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
// Only the PDF smoke reads PDF_SMOKE_BASE_URL; the others serve their own pages and stay isolated while it is set.
const usesExistingService =
  path.basename(process.argv[1] ?? '') === 'pdf-viewer-smoke.mjs' && Boolean(process.env.PDF_SMOKE_BASE_URL)
const network = process.env.SMOKE_NETWORK ?? (usesExistingService ? 'host' : 'none')

function needsIsolation() {
  if (process.env.SMOKE_ISOLATED || network === 'host') return false
  if (process.platform !== 'linux' || process.env.GITHUB_ACTIONS === 'true') return false
  return spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
}

/** Playwright's image matches the installed package version; `docker run` pulls it when missing. */
function webkitImage() {
  const { version } = JSON.parse(readFileSync(path.join(root, 'node_modules/playwright/package.json'), 'utf8'))
  return `mcr.microsoft.com/playwright:v${version}-noble`
}

/** The image holds Node and Chromium's system libraries; its tag follows the Dockerfile. */
function chromiumImage() {
  const dockerfile = readFileSync(new URL('./Dockerfile.browser', import.meta.url))
  const tag = 'skiplec-ci:browser-' + createHash('sha256').update(dockerfile).digest('hex').slice(0, 12)
  if (spawnSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }).status !== 0) {
    console.log('[smoke] building ' + tag)
    const build = spawnSync('docker', ['build', '-t', tag, '-'], {
      input: dockerfile,
      stdio: ['pipe', 'inherit', 'inherit'],
    })
    if (build.status !== 0) throw new Error('Could not build the browser image ' + tag)
  }
  return tag
}

async function runIsolated() {
  const directories = [...new Set([os.homedir(), os.tmpdir(), '/tmp', root])].filter(existsSync)
  const image = process.env.SMOKE_BROWSER === 'webkit' ? webkitImage() : chromiumImage()
  // WebKit occasionally crashes while its process exits and writes multi-GB core files into the checkout directory.
  const args = ['run', '--rm', '--init', '--ulimit', 'core=0', '--network', network, '--ipc', 'host']
  args.push('--user', `${process.getuid()}:${process.getgid()}`, '--workdir', process.cwd())
  for (const directory of directories) args.push('--volume', `${directory}:${directory}`)
  for (const directory of ['/etc/fonts', '/usr/share/fontconfig', '/usr/share/fonts'].filter(existsSync))
    args.push('--volume', `${directory}:${directory}:ro`)
  for (const name of Object.keys(process.env)) if (name !== 'PATH') args.push('--env', name)
  args.push('--env', 'SMOKE_ISOLATED=1', image, 'node', ...process.argv.slice(1))
  const child = spawn('docker', args, { stdio: 'inherit' })
  // Docker forwards the signal to the container and exits with it.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal))
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('exit', (code) => resolve(code ?? 1))
  })
}

if (needsIsolation()) process.exit(await runIsolated())
