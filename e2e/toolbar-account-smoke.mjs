#!/usr/bin/env node
import './isolated-network.mjs'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import { chromium } from 'playwright'
import { startViteServer } from './vite-server.mjs'
import { createNote, workbenchResponse } from './workbench-fixture.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const outDir = process.env.TOOLBAR_EVIDENCE_DIR ?? (await mkdtemp(path.join(os.tmpdir(), 'skiplec-toolbar-')))
const port = Number(process.env.TOOLBAR_EVIDENCE_VITE_PORT ?? 0)
const clerkMock = path.resolve(root, 'e2e/toolbar-account-clerk-mock.ts')
const clerkPlugin = {
  name: 'account-smoke-clerk-mock',
  enforce: 'pre',
  resolveId(source) {
    return source === '@clerk/clerk-react' ? clerkMock : null
  },
}

const note = createNote('account')
note.content =
  '# Smoke account\n\n## Summary\n\nThe median of 1, 3, 20 is 3.\n\n![Transformer block diagram](images/diagram.svg)'
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="180" viewBox="0 0 420 180"><rect width="420" height="180" rx="16" fill="#efe3cf"/><text x="210" y="100" text-anchor="middle" font-family="sans-serif" font-size="22" fill="#3b3026">Transformer block diagram</text></svg>'
const defaultTop = ['select', 'highlight', 'save-knowledge', 'ask-vibe']
const defaultFloating = ['highlight', 'ask-vibe', 'save-knowledge']
const serverPreferences = new Map([
  ['app-token-alice', { version: 1, top: defaultTop, floating: defaultFloating, hidden: [] }],
  [
    'app-token-bob',
    {
      version: 1,
      top: ['highlight', 'select', 'save-knowledge', 'ask-vibe'],
      floating: defaultFloating,
      hidden: ['ask-vibe', 'close-image'],
    },
  ],
])
const gets = []
const puts = []
const log = []
let failNextToolbarPut = false

function json(body, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) }
}

function authResponse({ method, path: pathname, request, token }) {
  if (method === 'POST' && pathname === '/api/auth/clerk-sync') {
    const body = request.postDataJSON()
    const clerkToken = String(body?.clerk_token ?? '')
    return json({ access_token: clerkToken.replace(/^clerk-/, 'app-token-'), needs_setup: false })
  }
  if (method === 'GET' && pathname === '/api/auth/me') {
    const username = token === 'app-token-bob' ? 'bob' : 'alice'
    return json({
      username,
      role: 'user',
      email: `${username}@example.com`,
      display_name: username === 'bob' ? 'Bob' : 'Alice',
      deletion_purge_after: null,
    })
  }
  if (method === 'POST' && pathname === '/api/auth/logout') return json({ success: true })
  if (method === 'POST' && pathname === '/api/auth/warmup') return json({ status: 'ready' })
  return null
}

function preferenceResponse({ method, path: pathname, request, token }) {
  if (pathname !== '/api/settings/toolbar-preferences') return null
  if (method === 'GET') {
    gets.push(token)
    return json({ preferences: serverPreferences.get(token) ?? null })
  }
  if (method === 'PUT') {
    puts.push(token)
    if (failNextToolbarPut) {
      failNextToolbarPut = false
      return json({ detail: 'storage unavailable' }, 503)
    }
    const body = request.postDataJSON()
    serverPreferences.set(token, body)
    return json({ preferences: body })
  }
  return null
}

function readingSettingsResponse({ method, path: pathname }) {
  if (method === 'GET' && pathname === '/api/paper_reader/settings/translation-options') {
    return json({
      translate_tables: true,
      translate_mineru_non_translatable_text: true,
      table_skip_word_threshold: 3,
      force_translate_table_header_edges: true,
    })
  }
  return null
}

async function actualAppEvidence(browser, baseURL) {
  await mkdir(outDir, { recursive: true })
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    serviceWorkers: 'block',
  })
  context.setDefaultTimeout(20_000)
  const errors = []
  const installRoutes = async (target) => {
    target.on('weberror', (event) => errors.push(event.error()))
    await target.route('**/*', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const method = request.method()
      try {
        if (url.origin === 'https://www.googletagmanager.com')
          return route.fulfill({ contentType: 'text/javascript', body: '' })
        assert.equal(url.origin, baseURL, 'Unexpected external request to ' + url.origin)
        if (!url.pathname.startsWith('/api/')) return route.continue()
        const token = (request.headers().authorization ?? '').replace(/^Bearer /, '')
        const input = { path: url.pathname, method, request, url, token }
        let response = authResponse(input) ?? preferenceResponse(input) ?? readingSettingsResponse(input)
        if (
          !response &&
          method === 'GET' &&
          url.pathname === `/api/html_notes/task/${note.taskId}/file/images/diagram.svg`
        ) {
          response = { status: 200, contentType: 'image/svg+xml', body: svg }
        }
        response ??= workbenchResponse(note, input)
        assert(response, 'Unexpected API call: ' + method + ' ' + url.pathname)
        if (response.json !== undefined) {
          return route.fulfill({ status: response.status ?? 200, headers: response.headers, json: response.json })
        }
        const headers = {
          ...(response.contentType ? { 'content-type': response.contentType } : {}),
          ...response.headers,
        }
        return route.fulfill({ status: response.status ?? 200, headers, body: response.body ?? '' })
      } catch (error) {
        errors.push(error)
        return route.abort().catch(console.error)
      }
    })
    await target.addInitScript(() => {
      try {
        localStorage.setItem('app_language', 'en')
        localStorage.setItem('theme', 'light')
        localStorage.setItem('onboarding_completed', 'true')
        localStorage.setItem(
          'skiplec.workbench.layout',
          JSON.stringify({
            version: 1,
            slots: {
              left: {
                panels: ['notes', 'pdf', 'video'],
                view: { kind: 'one', panel: 'notes' },
                collapsed: false,
                size: 220,
              },
              right: { panels: ['vibe', 'chat'], view: { kind: 'one', panel: 'vibe' }, collapsed: true, size: 250 },
              top: { panels: ['map'], view: { kind: 'one', panel: 'map' }, collapsed: true, size: 240 },
            },
          }),
        )
      } catch {
        // The init script also runs on about:blank before navigation; storage starts empty there.
      }
    })
  }
  await installRoutes(context)

  const page = await context.newPage()
  const openNote = async () => {
    await page.goto('/html-notes?note=' + note.taskId)
    await page.locator('.tiptap').waitFor()
    const toolbar = page.getByRole('toolbar', { name: 'Note tools' })
    await toolbar.waitFor()
    return toolbar
  }
  const toolbarNames = async (toolbar) =>
    toolbar
      .getByRole('button')
      .evaluateAll((buttons) =>
        buttons.map((button) => button.getAttribute('aria-label') ?? button.textContent?.trim() ?? ''),
      )

  // Alice loads her real note page, saves preferences through the page API, and reloads.
  let toolbar = await openNote()
  await page.waitForFunction(() => localStorage.getItem('auth_token') === 'app-token-alice')
  assert.equal(await toolbar.getByRole('button', { name: 'Highlight', exact: true }).count(), 1)
  log.push(`alice initial: ${JSON.stringify(await toolbarNames(toolbar))}`)
  const savedAlice = await page.evaluate(
    async (prefs) => {
      const response = await fetch('/api/settings/toolbar-preferences', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${localStorage.getItem('auth_token')}`,
        },
        body: JSON.stringify(prefs),
      })
      if (!response.ok) throw new Error('Failed to save Alice toolbar preferences: ' + response.status)
      return response.json()
    },
    { version: 1, top: defaultTop, floating: defaultFloating, hidden: [] },
  )
  assert.deepEqual(savedAlice.preferences.hidden, [])
  toolbar = await openNote()
  assert.equal(await toolbar.getByRole('button', { name: 'Highlight', exact: true }).count(), 1)
  assert.equal(await toolbar.getByRole('button', { name: 'Select', exact: true }).count(), 0)
  log.push(`alice after save: ${JSON.stringify(await toolbarNames(toolbar))}`)
  assert.equal(page.url().includes('/html-notes'), true)
  await page.screenshot({ path: path.join(outDir, 'account-preferences-alice.png'), fullPage: true })

  // Alice edits from the settings section: a failed PUT keeps the UI change and Retry saves it.
  await page.goto('/setting?section=reading')
  await page.getByRole('heading', { name: 'Toolbars', exact: true }).waitFor()
  const topHighlight = page.getByRole('checkbox', { name: 'Show Highlight on the top toolbar' })
  await page.waitForFunction(() => {
    const checkbox = document.querySelector('input[aria-label="Show Highlight on the top toolbar"]')
    return checkbox instanceof HTMLInputElement && !checkbox.disabled
  })
  assert.equal(await topHighlight.isChecked(), true)
  failNextToolbarPut = true
  const putsBeforeRetry = puts.length
  await topHighlight.click()
  await page.getByRole('alert').filter({ hasText: 'Changes not saved' }).waitFor()
  assert.equal(await topHighlight.isChecked(), false)
  assert.equal(puts.length, putsBeforeRetry + 1)
  assert.equal(puts.at(-1), 'app-token-alice')
  assert.equal(serverPreferences.get('app-token-alice').top.includes('highlight'), true)
  await page.screenshot({ path: path.join(outDir, 'account-settings-save-failed.png'), fullPage: true })
  await page.getByRole('button', { name: 'Retry' }).click()
  await page.getByText('Saved', { exact: true }).waitFor()
  assert.equal(puts.length, putsBeforeRetry + 2)
  assert.equal(serverPreferences.get('app-token-alice').top.includes('highlight'), false)
  await page.screenshot({ path: path.join(outDir, 'account-settings-save-retried.png'), fullPage: true })
  log.push('alice settings: failed PUT kept Highlight off; Retry saved the top toolbar preference to the server')

  // A fresh browser session for Alice reads the same server preferences back.
  const freshContext = await browser.newContext({
    baseURL,
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    serviceWorkers: 'block',
  })
  freshContext.setDefaultTimeout(20_000)
  await installRoutes(freshContext)
  const freshPage = await freshContext.newPage()
  await freshPage.goto('/html-notes?note=' + note.taskId)
  await freshPage.locator('.tiptap').waitFor()
  await freshPage.waitForFunction(() => localStorage.getItem('auth_token') === 'app-token-alice')
  const freshToolbar = freshPage.getByRole('toolbar', { name: 'Note tools' })
  await freshToolbar.waitFor()
  assert.equal(await freshToolbar.getByRole('button', { name: 'Select', exact: true }).count(), 0)
  assert.equal(await freshToolbar.getByRole('button', { name: 'Knowledge', exact: true }).count(), 1)
  assert.equal(await freshToolbar.getByRole('button', { name: 'Highlight', exact: true }).count(), 0)
  assert.equal(await freshToolbar.getByRole('button', { name: 'Vibe Study', exact: true }).count(), 1)
  assert.equal(
    await freshPage.evaluate(() => localStorage.getItem('skiplec.toolbar.preferences:alice') !== null),
    true,
    'The fresh session caches the server preferences for Alice',
  )
  await freshPage.screenshot({ path: path.join(outDir, 'account-preferences-alice-fresh-context.png'), fullPage: true })
  await freshContext.close()
  log.push('alice fresh browser context: server preferences loaded for her account')

  await page.goto('/html-notes?note=' + note.taskId)
  await page.locator('.tiptap').waitFor()

  // The unscoped legacy cache must be deleted rather than uploaded to Bob.
  await page.evaluate(() => {
    localStorage.setItem(
      'skiplec.toolbar.preferences',
      JSON.stringify({ version: 0, top: ['highlight'], floating: ['highlight'], hidden: [] }),
    )
  })
  await page.getByRole('button', { name: /Account Alice/ }).click()
  await page.getByRole('button', { name: 'Logout', exact: true }).click()
  await page.waitForURL(/\/login/)
  log.push(`after logout: ${new URL(page.url()).pathname}`)
  await page.evaluate(() => window.__toolbarTestClerk.signIn('clerk-bob'))

  // Bob signs in and reloads the real note page; the toolbar must reflect Bob's server preferences.
  toolbar = await openNote()
  await page.waitForFunction(() => localStorage.getItem('auth_token') === 'app-token-bob')
  assert.equal(await toolbar.getByRole('button', { name: 'Highlight', exact: true }).count(), 1)
  assert.equal(await toolbar.getByRole('button', { name: 'Vibe Study', exact: true }).count(), 0)
  assert.equal(await toolbar.getByRole('button', { name: 'Select', exact: true }).count(), 0)
  assert.equal(await page.evaluate(() => localStorage.getItem('skiplec.toolbar.preferences')), null)
  assert.ok(puts.length >= 3 && puts.every((token) => token === 'app-token-alice'), 'Only Alice settings saves use PUT')
  assert.equal(puts.includes('app-token-bob'), false, 'Bob login must not upload Alice legacy cache')
  assert.ok(
    gets.includes('app-token-alice') && gets.includes('app-token-bob'),
    'both accounts load their own preferences',
  )
  log.push(`bob after login: ${JSON.stringify(await toolbarNames(toolbar))}`)
  await page.screenshot({ path: path.join(outDir, 'account-preferences-bob.png'), fullPage: true })

  // Bob hides close-image in preferences; the real lightbox still shows Close and traps focus.
  const noteImage = page.locator('.tiptap img').first()
  await noteImage.waitFor()
  await noteImage.scrollIntoViewIfNeeded()
  await page.waitForFunction(() => {
    const image = document.querySelector('.tiptap img')
    return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0
  })
  await noteImage.click()
  const preview = page.getByRole('dialog', { name: 'Image preview' })
  await preview.waitFor()
  const closeImage = preview.getByRole('button', { name: 'Close image preview' })
  assert.equal(await closeImage.count(), 1, 'Close image preview stays visible despite hidden preference')
  const firstAction = preview.locator('[data-toolbar-item]').first()
  await firstAction.waitFor()
  assert.equal(
    await firstAction.evaluate((element) => document.activeElement === element),
    true,
    'Preview opens on first toolbar action',
  )
  await page.keyboard.press('Tab')
  assert.equal(
    await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]'))),
    true,
    'Tab stays in dialog',
  )
  await page.keyboard.press('Shift+Tab')
  assert.equal(
    await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]'))),
    true,
    'Shift+Tab stays in dialog',
  )
  await closeImage.evaluate((element) => element.focus())
  await page.screenshot({ path: path.join(outDir, 'lightbox-close-fixed-focus-trap.png'), fullPage: true })
  log.push('bob lightbox: Close image preview visible despite hidden preference; Tab/Shift+Tab stay inside dialog')
  await page.keyboard.press('Escape')
  await preview.waitFor({ state: 'hidden' })
  log.push(`get tokens: ${JSON.stringify(gets)}; put tokens: ${JSON.stringify(puts)}`)
  log.push('toolbar account smoke passed on actual app: Alice saved; Bob loaded his own preferences')
  assert.deepEqual(errors, [], errors.map(String).join('\n'))
  await context.close()
}

let server
let browser
try {
  const started = await startViteServer({
    root,
    port,
    define: {
      'import.meta.env.VITE_AUTH_MODE': JSON.stringify('clerk'),
      'import.meta.env.VITE_CLERK_PUBLISHABLE_KEY': JSON.stringify('smoke-key'),
      'import.meta.env.VITE_DEVELOPER_MODE': JSON.stringify('false'),
    },
    plugins: [clerkPlugin],
  })
  server = started.server
  try {
    browser = await chromium.launch()
  } catch {
    browser = await chromium.launch({ channel: 'chrome' })
  }
  await actualAppEvidence(browser, started.baseURL)
  const output = log.join('\n') + '\n'
  await writeFile(path.join(outDir, 'account-retest.log'), output)
  console.log(output.trim() + '\nevidence: ' + outDir)
} catch (error) {
  await writeFile(path.join(outDir, 'account-retest.log'), log.join('\n') + '\n' + String(error?.stack ?? error) + '\n')
  throw error
} finally {
  await browser?.close()
  await server?.close()
}
