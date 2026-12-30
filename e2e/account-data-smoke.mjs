#!/usr/bin/env node
/**
 * Browser evidence for self-service account data export and account deletion.
 * Starts Vite on port 5378, intercepts every /api request and drives the real /setting page
 * with mouse and keyboard. Screenshots go to ACCOUNT_SMOKE_SCREENSHOT_DIR or a new temporary directory.
 */
import './isolated-network.mjs'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { startViteServer } from './vite-server.mjs'
import { createNote, workbenchResponse } from './workbench-fixture.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const outDir = process.env.ACCOUNT_SMOKE_SCREENSHOT_DIR || (await mkdtemp(path.join(tmpdir(), 'account-smoke-')))
const PORT = 5378
const EMAIL = 'alice@example.com'
const note = createNote('account')
const state = {
  exportRequests: 0,
  taskPolls: 0,
  downloadLinkRequests: 0,
  downloadRequests: 0,
  deletion: { scheduled: false, requested_at: null, purge_after: null, days_left: null },
  deletionRequests: [],
  cancelRequests: 0,
}

function json(body, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) }
}

function taskStatus(status, extra = {}) {
  return {
    json: {
      task_id: 'export-task-1',
      type: 'account_export',
      status,
      progress: status === 'completed' ? 100 : 40,
      created_at: '2026-12-17T12:00:00Z',
      updated_at: '2026-12-17T12:00:01Z',
      model: '',
      original_filename: '',
      ...extra,
    },
  }
}

function accountResponse({ path: pathname, method, request, url }) {
  if (pathname === '/api/auth/me' && method === 'GET') {
    return json({
      username: 'alice',
      role: 'admin',
      email: EMAIL,
      display_name: 'Alice',
      deletion_purge_after: state.deletion.purge_after,
    })
  }
  if (pathname === '/api/paper_reader/settings/translation-options' && (method === 'GET' || method === 'PUT')) {
    return json({
      translate_tables: true,
      translate_mineru_non_translatable_text: true,
      table_skip_word_threshold: 3,
      force_translate_table_header_edges: true,
    })
  }
  if (pathname === '/api/paper_reader/settings/mineru' && method === 'GET') {
    return json({ api_token_configured: false, editable: true })
  }
  if (pathname === '/api/account/export' && method === 'POST') {
    state.exportRequests += 1
    return json(
      { task_id: 'export-task-1', status: 'processing', existing: state.exportRequests > 1 },
      202,
    )
  }
  if (pathname === '/api/file_parser/task/export-task-1' && method === 'GET') {
    state.taskPolls += 1
    if (state.taskPolls < 3) return taskStatus('processing')
    return taskStatus('completed', { result: { export_id: 'export-1' } })
  }
  if (pathname === '/api/account/exports/export-1/download-link' && method === 'POST') {
    state.downloadLinkRequests += 1
    return json({
      url: '/api/account/exports/export-1/download?token=one-time',
      expires_at: '2026-12-18T00:00:00Z',
    })
  }
  if (pathname === '/api/account/exports/export-1/download' && method === 'GET') {
    assert.equal(url.searchParams.get('token'), 'one-time')
    state.downloadRequests += 1
    return {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="account-export.zip"',
      },
      body: 'PK\u0003\u0004account-export-smoke',
    }
  }
  if (pathname === '/api/account/deletion' && method === 'GET') return json(state.deletion)
  if (pathname === '/api/account/deletion' && method === 'POST') {
    const body = request.postDataJSON()
    assert.equal(body.confirmation, EMAIL)
    state.deletionRequests.push(body)
    state.deletion = {
      scheduled: true,
      requested_at: '2026-12-17T12:00:00Z',
      purge_after: '2026-12-24T12:00:00Z',
      days_left: 7,
    }
    return json({
      scheduled: true,
      requested_at: state.deletion.requested_at,
      purge_after: state.deletion.purge_after,
    })
  }
  if (pathname === '/api/account/deletion/cancel' && method === 'POST') {
    state.cancelRequests += 1
    state.deletion = { scheduled: false, requested_at: null, purge_after: null, days_left: null }
    return json({ scheduled: false })
  }
  return null
}

async function fulfill(route, response) {
  if (response.body !== undefined && typeof response.body === 'string') {
    await route.fulfill({ status: response.status ?? 200, headers: response.headers, body: response.body })
  } else if (response.json !== undefined) {
    await route.fulfill({
      status: response.status ?? 200,
      headers: response.headers,
      contentType: 'application/json',
      body: JSON.stringify(response.json),
    })
  } else {
    await route.fulfill(response)
  }
}

async function waitUntil(predicate, label, timeout = 10_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('Timed out waiting for ' + label)
}

let browser
let server
let context
const errors = []

try {
  await mkdir(outDir, { recursive: true })
  const started = await startViteServer({ root, port: PORT })
  server = started.server
  const baseURL = started.baseURL
  try {
    browser = await chromium.launch()
  } catch {
    browser = await chromium.launch({ channel: 'chrome' })
  }
  context = await browser.newContext({
    baseURL,
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    serviceWorkers: 'block',
    acceptDownloads: true,
  })
  context.setDefaultTimeout(30_000)
  context.on('weberror', (event) => errors.push(event.error()))
  await context.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const pathname = url.pathname
    const method = request.method()
    try {
      assert.equal(url.origin, baseURL, 'Unexpected external request to ' + url.origin)
      if (!pathname.startsWith('/api/')) return await route.continue()
      const input = { path: pathname, method, request, url }
      const response = accountResponse(input) ?? workbenchResponse(note, input)
      assert(response, 'Unexpected API call: ' + method + ' ' + pathname)
      await fulfill(route, response)
    } catch (error) {
      console.error(error)
      errors.push(error)
      await route.abort().catch(console.error)
    }
  })

  const page = await context.newPage()
  const shots = []
  const shot = async (name) => {
    await page.waitForTimeout(150)
    const file = path.join(outDir, name + '.png')
    await page.screenshot({ path: file })
    shots.push(file)
    console.log('screenshot: ' + file)
  }

  await page.goto('/setting')
  await page.getByRole('link', { name: 'Account' }).click()
  await page.getByRole('button', { name: 'Start export' }).waitFor()
  await page.getByRole('button', { name: 'Delete account…' }).waitFor()
  await shot('01-account-tab')

  await page.getByRole('button', { name: 'Start export' }).click()
  await page.getByText('Preparing export...').first().waitFor()
  assert.equal(state.exportRequests, 1)
  await shot('02-export-processing')
  await page.getByRole('button', { name: 'Download', exact: true }).waitFor({ timeout: 20_000 })
  assert.ok(state.taskPolls >= 3, 'The export task must be polled until it completes')
  await shot('03-export-ready')

  const downloadPromise = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download', exact: true }).click()
  const download = await downloadPromise
  assert.equal(download.suggestedFilename(), 'account-export.zip')
  await waitUntil(() => state.downloadRequests === 1, 'export download request')
  assert.equal(state.downloadLinkRequests, 1)
  await page.getByText('Download started. The link can be used once.').waitFor()
  await shot('04-export-downloaded')

  await page.getByRole('button', { name: 'Delete account…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Delete account?' })
  await dialog.waitFor()
  const label = /Type your email address alice@example.com to confirm/
  const input = dialog.getByLabel(label)
  assert.equal(await input.evaluate((element) => element === document.activeElement), true, 'Confirmation input must have focus')
  await shot('05-delete-dialog')

  await input.pressSequentially(EMAIL.slice(0, -1))
  const confirm = dialog.getByRole('button', { name: 'Permanently delete account' })
  assert.equal(await confirm.isDisabled(), true, 'A wrong confirmation must keep deletion disabled')
  assert.equal(state.deletionRequests.length, 0)
  await shot('06-delete-dialog-mismatch')

  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  await shot('07-delete-dialog-closed')

  await page.getByRole('button', { name: 'Delete account…' }).click()
  await dialog.waitFor()
  const reopenedInput = dialog.getByLabel(label)
  await reopenedInput.click()
  await reopenedInput.press('ControlOrMeta+A')
  await reopenedInput.press('Backspace')
  await reopenedInput.pressSequentially(EMAIL)
  assert.equal(await confirm.isEnabled(), true, 'The matching confirmation must enable deletion')
  await shot('08-delete-dialog-match')
  await confirm.click()
  await waitUntil(() => state.deletionRequests.length === 1, 'account deletion request')
  const banner = page.getByRole('region', { name: 'Account deletion scheduled' })
  await banner.waitFor()
  await banner.getByRole('button', { name: 'Cancel deletion' }).waitFor()
  await shot('09a-deletion-banner')

  await page.goto('/setting')
  await page.getByRole('link', { name: 'Account' }).click()
  await banner.getByRole('button', { name: 'Cancel deletion' }).waitFor()
  await page.getByText(/Account deletion is scheduled for/).first().waitFor()
  await page.getByText(/7 days remain/).waitFor()
  await shot('09-deletion-scheduled')

  await banner.getByRole('button', { name: 'Cancel deletion' }).click()
  await banner.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: 'Delete account…' }).waitFor()
  await page.getByText('Account deletion cancelled. Your account stays active.').waitFor()
  await waitUntil(() => state.cancelRequests === 1, 'account deletion cancel request')
  await shot('10-deletion-cancelled')

  if (errors.length) throw errors[0]
  console.log('Account data smoke passed. Screenshots:')
  for (const file of shots) console.log('  ' + file)
} catch (error) {
  console.error(error)
  process.exitCode = 1
  if (context) {
    for (const [index, page] of context.pages().entries()) {
      const file = path.join(outDir, 'failure-' + index + '.png')
      await page.screenshot({ path: file, timeout: 3000 }).then(() => console.log('failure screenshot: ' + file)).catch(console.error)
    }
  }
} finally {
  await context?.close()
  await browser?.close()
  await server?.close()
}
