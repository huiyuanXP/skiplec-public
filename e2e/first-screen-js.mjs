#!/usr/bin/env node
import './isolated-network.mjs'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'

const PLACEHOLDER_CLERK_KEY = 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k'
const FIRST_SCREEN_BUDGET_BYTES = 1.1 * 1024 * 1024
const FORBIDDEN_CHUNKS = /(MarkdownRenderer|markdownComponents|vibeComponents|mineruTextMatcher|CheatSheetDialog)/i
const args = process.argv.slice(2)
const distIndex = args.indexOf('--dist')
const providedDist = distIndex === -1 ? null : args[distIndex + 1]
if (distIndex !== -1 && !providedDist) throw new Error('Missing value after --dist')

function mimeType(file) {
  const extension = path.extname(file)
  if (extension === '.js' || extension === '.mjs') return 'text/javascript'
  if (extension === '.css') return 'text/css'
  if (extension === '.html') return 'text/html'
  if (extension === '.json') return 'application/json'
  if (extension === '.svg') return 'image/svg+xml'
  if (extension === '.png') return 'image/png'
  if (extension === '.woff2') return 'font/woff2'
  if (extension === '.woff') return 'font/woff'
  return 'application/octet-stream'
}

async function startStaticServer(root) {
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{}')
        return
      }
      let filePath = path.resolve(root, `.${decodeURIComponent(url.pathname)}`)
      if (filePath !== root && !filePath.startsWith(root + path.sep)) {
        response.writeHead(404)
        response.end('Not found')
        return
      }
      try {
        const info = await stat(filePath)
        if (info.isDirectory()) filePath = path.join(filePath, 'index.html')
      } catch {
        filePath = path.join(root, 'index.html')
      }
      const body = await readFile(filePath)
      response.writeHead(200, { 'content-type': mimeType(filePath) })
      response.end(body)
    } catch (error) {
      response.writeHead(500)
      response.end(String(error))
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Static server did not bind a port')
  return { server, baseURL: `http://127.0.0.1:${address.port}` }
}

async function measurePath(browser, baseURL, pathname) {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const loaded = new Map()
  await context.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin === baseURL) return route.continue()
    return route.fulfill({ status: 200, contentType: 'text/javascript', body: '' })
  })
  context.on('response', async (response) => {
    const request = response.request()
    if (request.resourceType() !== 'script') return
    const url = new URL(response.url())
    if (url.origin !== baseURL) return
    const body = await response.body().catch(() => Buffer.alloc(0))
    loaded.set(url.pathname, body.length)
  })
  const page = await context.newPage()
  await page.goto(`${baseURL}${pathname}`, { waitUntil: 'load', timeout: 30_000 })
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined)
  await page.waitForTimeout(300)
  await context.close()
  const files = [...loaded.entries()].sort(([a], [b]) => a.localeCompare(b))
  const totalBytes = files.reduce((sum, [, bytes]) => sum + bytes, 0)
  console.log(`${pathname}: ${files.length} files, ${(totalBytes / 1024).toFixed(1)} KiB`)
  for (const [file, bytes] of files) console.log(`  ${(bytes / 1024).toFixed(1)} KiB ${file}`)
  return { pathname, files, totalBytes }
}

let buildDir = providedDist ? path.resolve(providedDist) : null
let temporaryDir = null
let server
let browser
try {
  if (!buildDir) {
    temporaryDir = await mkdtemp(path.join(os.tmpdir(), 'skiplec-first-screen-'))
    const env = { ...process.env, VITE_CLERK_PUBLISHABLE_KEY: PLACEHOLDER_CLERK_KEY }
    delete env.VITE_AUTH_MODE
    const result = spawnSync('npm', ['run', 'build', '--', '--outDir', temporaryDir], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env,
      stdio: 'inherit',
    })
    if (result.status !== 0) throw new Error('app build failed')
    buildDir = temporaryDir
  }
  const started = await startStaticServer(buildDir)
  server = started.server
  browser = await chromium.launch()
  const results = []
  for (const pathname of ['/', '/login']) results.push(await measurePath(browser, started.baseURL, pathname))
  for (const result of results) {
    assert.ok(
      result.totalBytes <= FIRST_SCREEN_BUDGET_BYTES,
      `${result.pathname} loaded ${(result.totalBytes / 1024).toFixed(1)} KiB of JS, exceeding the ${(FIRST_SCREEN_BUDGET_BYTES / 1024).toFixed(1)} KiB first-screen budget`,
    )
    const forbidden = result.files.filter(([file]) => FORBIDDEN_CHUNKS.test(file))
    assert.equal(
      forbidden.length,
      0,
      `Forbidden chunks loaded on ${result.pathname}: ${forbidden.map(([file]) => file).join(', ')}`,
    )
  }
} finally {
  await browser?.close()
  if (server) await new Promise((resolve) => server.close(resolve))
  if (temporaryDir) await rm(temporaryDir, { recursive: true, force: true })
}
