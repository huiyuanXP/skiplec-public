import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

// The transform rewrites import.meta.url, so the path comes from the working directory.
const moduleUrl = 'file://' + path.resolve('e2e/isolated-network.mjs')
const smokes = readdirSync('e2e').filter(
  (name) => name.endsWith('.mjs') && /^import '\.\/isolated-network\.mjs'$/m.test(readFileSync(`e2e/${name}`, 'utf8')),
)
const otherSmokes = smokes.filter((name) => name !== 'pdf-viewer-smoke.mjs')

describe.skipIf(process.platform !== 'linux')('isolated-network', () => {
  let directory

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'isolated-network-'))
    const docker = path.join(directory, 'docker')
    writeFileSync(
      docker,
      '#!/bin/sh\ncase "$1" in info) exit "${DOCKER_INFO_STATUS:-0}" ;; run) echo "$*" >"$DOCKER_RUN"; exit 7 ;; esac\n',
    )
    chmodSync(docker, 0o755)
  })

  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  /** Stands in for the smoke of that name: imports the module first, then reports that its own body ran. */
  function runSmoke(name, settings = {}) {
    const env = { ...process.env }
    for (const name of ['SMOKE_BROWSER', 'SMOKE_NETWORK', 'SMOKE_ISOLATED', 'PDF_SMOKE_BASE_URL', 'GITHUB_ACTIONS'])
      delete env[name]
    const log = path.join(directory, 'run')
    rmSync(log, { force: true })
    const script = path.join(directory, name)
    writeFileSync(script, `await import(${JSON.stringify(moduleUrl)}); process.stdout.write('direct')`)
    const { status, stdout } = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: { ...env, ...settings, PATH: `${directory}:${env.PATH}`, DOCKER_RUN: log },
    })
    return { status, stdout, container: existsSync(log) ? readFileSync(log, 'utf8') : null }
  }

  it('reruns a smoke without a network and returns its exit code', () => {
    const { status, stdout, container } = runSmoke('workbench-smoke.mjs')
    expect(status).toBe(7)
    expect(stdout).toBe('')
    expect(container).toContain('--network none ')
    expect(container).toContain('--ulimit core=0 ')
  })

  it('runs the PDF smoke directly when pointed at an existing service', () => {
    expect(runSmoke('pdf-viewer-smoke.mjs', { PDF_SMOKE_BASE_URL: 'http://127.0.0.1:5173' })).toEqual({
      status: 0,
      stdout: 'direct',
      container: null,
    })
  })

  it('keeps every other smoke isolated while a PDF service is set', () => {
    expect(smokes).toContain('pdf-viewer-smoke.mjs')
    expect(otherSmokes).toContain('workbench-smoke.mjs')
    for (const name of otherSmokes) {
      const { container } = runSmoke(name, { PDF_SMOKE_BASE_URL: 'http://127.0.0.1:5173' })
      expect(container, name).toContain('--network none ')
    }
  })

  it.each(['pdf-viewer-smoke.mjs', 'workbench-smoke.mjs'])('keeps an explicit network for %s', (name) => {
    const settings = { PDF_SMOKE_BASE_URL: 'http://127.0.0.1:8080', SMOKE_NETWORK: 'container:web' }
    expect(runSmoke(name, settings).container).toContain('--network container:web ')
    expect(runSmoke(name, { SMOKE_NETWORK: 'host' }).stdout).toBe('direct')
  })

  it('runs WebKit in the Playwright image of the installed version, and Chromium in the built one', () => {
    const { version } = JSON.parse(readFileSync('node_modules/playwright/package.json', 'utf8'))
    const image = `mcr.microsoft.com/playwright:v${version}-noble node `
    expect(runSmoke('pdf-viewer-smoke.mjs', { SMOKE_BROWSER: 'webkit' }).container).toContain(` ${image}`)
    for (const settings of [{}, { SMOKE_BROWSER: 'chromium' }]) {
      expect(runSmoke('pdf-viewer-smoke.mjs', settings).container).toMatch(/ skiplec-ci:browser-[0-9a-f]{12} node /)
    }
  })

  it('runs directly where Docker is unavailable', () => {
    expect(runSmoke('workbench-smoke.mjs', { DOCKER_INFO_STATUS: '1' })).toEqual({
      status: 0,
      stdout: 'direct',
      container: null,
    })
  })
})
