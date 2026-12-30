#!/usr/bin/env node
/**
 * Screenshots of the icon-control hints in each workspace region, in light and
 * dark themes, plus one reached by Tab. Run with
 * `pnpm run test:tooltip-smoke`; files go to `coverage/tooltip-smoke` or
 * `TOOLTIP_SCREENSHOT_DIR`.
 */
import './isolated-network.mjs'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { startViteServer } from './vite-server.mjs'
import { PAPER_TASK, paperFixture } from './workbench-paper-fixture.mjs'
import { expect } from './workbench-wait.mjs'
import { createNote, workbenchResponse } from './workbench-fixture.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const outDir = process.env.TOOLTIP_SCREENSHOT_DIR ?? path.join(root, 'coverage', 'tooltip-smoke')
const PORT = 5181

async function shot(page, name) {
  await page.waitForTimeout(120)
  await page.screenshot({ path: path.join(outDir, name + '.png') })
  console.log('screenshot: ' + name)
}

function layer(page) {
  return page.locator('[data-tooltip-layer]')
}

/** The hint's first line is the control's accessible name, character for character. */
async function assertHintName(page, label, where) {
  await expect(layer(page).locator('[data-tooltip-name]'), `hint for ${where} names its control`).toHaveText(label)
}

/** Hover a control and assert the hint names it. */
async function hoverHint(page, locator, expected, name) {
  const label = await locator.getAttribute('aria-label')
  assert.ok(label, 'control for ' + name + ' has an aria-label')
  assert.ok(label.includes(expected), `aria-label "${label}" contains "${expected}"`)
  await locator.hover()
  await layer(page).waitFor({ state: 'visible' })
  await assertHintName(page, label, name)
  await shot(page, name)
}

/** The hint's box stays completely inside the viewport, including at the top edge. */
async function assertLayerInViewport(page, where) {
  const box = await layer(page).boundingBox()
  assert.ok(box, `hint for ${where} has a box`)
  const viewport = page.viewportSize()
  assert.ok(viewport, 'page has a viewport')
  const inside =
    box.x >= 0 &&
    box.y >= 0 &&
    box.x + box.width <= viewport.width &&
    box.y + box.height <= viewport.height
  assert.ok(
    inside,
    `hint for ${where} stays inside the viewport: box=${JSON.stringify(box)} viewport=${JSON.stringify(viewport)}`,
  )
}

async function setTheme(page, theme) {
  await page.evaluate((value) => {
    window.localStorage.setItem('theme', value)
    document.documentElement.classList.toggle('dark', value === 'dark')
  }, theme)
}

async function runNotes(page, baseURL, note) {
  const open = async (panel = 'vibe') => {
    await page.goto(baseURL + '/html-notes?note=' + note.taskId + '&panel=' + panel)
    /** The first note view waits for Vite's cold dependency scan. */
    await page.locator('.tiptap').waitFor({ timeout: 30_000 })
  }

  await open()
  await hoverHint(page, page.locator('[data-panel-icon="notes"]'), 'Notes', '01-left-rail-light')
  await hoverHint(page, page.locator('[data-panel-icon="chat"]'), 'Chat', '02-right-rail-light')
  await hoverHint(
    page,
    page.getByTestId('note-title-row').getByRole('button', { name: 'More actions' }),
    'More actions',
    '03-note-toolbar-light',
  )
  await page.getByRole('region', { name: 'Notes', exact: true }).locator(`[data-row="${note.taskId}"]`).hover()
  await hoverHint(
    page,
    page.getByRole('button', { name: 'More actions for ' + note.title, exact: true }),
    'More actions',
    '04-sidebar-note-actions-light',
  )

  await open('chat')
  await hoverHint(page, page.getByRole('button', { name: 'Collapse right panel' }), 'Collapse right panel', '05-chat-header-light')

  await open()
  await page.getByRole('button', { name: 'New Note' }).click()
  await hoverHint(page, page.getByRole('button', { name: 'Close' }).first(), 'Close', '06-dialog-close-light')
  await page.getByRole('button', { name: 'Close' }).first().click()

  // Closing returns focus to New Note, and the next rail in tab order holds a single icon. Start at the left rail.
  await page.locator('[data-panel-icon="notes"]').focus()
  await page.keyboard.press('Shift+Tab')
  let onIcon = false
  for (let index = 0; index < 60 && !onIcon; index += 1) {
    await page.keyboard.press('Tab')
    onIcon = await page.evaluate(() => Boolean(document.activeElement?.closest('[data-panel-icon]')))
  }
  assert.ok(onIcon, 'Tab reaches a panel icon')
  await layer(page).waitFor({ state: 'visible' })
  // Step to the next icon so this shot shows a control no hover shot covers.
  const before = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '')
  await page.keyboard.press('ArrowDown')
  const after = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '')
  assert.ok(after && after !== before, 'ArrowDown moves keyboard focus to the next panel icon')
  await layer(page).waitFor({ state: 'visible' })
  await assertHintName(page, after, '07-keyboard-focus')
  await shot(page, '07-keyboard-focus')

  await setTheme(page, 'dark')
  await hoverHint(page, page.locator('[data-panel-icon="chat"]'), 'Chat', '08-right-rail-dark')
  await hoverHint(
    page,
    page.getByTestId('note-title-row').getByRole('button', { name: 'More actions' }),
    'More actions',
    '09-note-toolbar-dark',
  )
  await setTheme(page, 'light')
}

async function runPdf(page, baseURL) {
  await page.goto(baseURL + '/e2e/pdf-viewer-smoke.html')
  const zoom = page.getByRole('button', { name: /Zoom in/ })
  await zoom.waitFor()
  await hoverHint(page, zoom, 'Zoom in', '10-pdf-viewer-light')
}

let server
let browser
try {
  await mkdir(outDir, { recursive: true })
  const started = await startViteServer({ root, port: PORT })
  server = started.server
  const baseURL = started.baseURL
  const note = createNote('tooltip')
  try {
    browser = await chromium.launch()
  } catch {
    browser = await chromium.launch({ channel: 'chrome' })
  }
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' })
  context.setDefaultTimeout(15_000)
  const externalRequests = []
  let paperResponse
  paperFixture((handler) => { paperResponse = handler })
  await context.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== baseURL) {
      externalRequests.push(url.origin)
      return await route.abort()
    }
    if (!url.pathname.startsWith('/api/')) return await route.continue()
    const input = { path: url.pathname, method: request.method(), request }
    const response = (await paperResponse(input)) ?? workbenchResponse(note, input)
    if (!response) return await route.fulfill({ status: 404, json: {} })
    await route.fulfill(response)
  })
  const page = await context.newPage()
  await runNotes(page, baseURL, note)
  await runPdf(page, baseURL)
  await page.goto(baseURL + '/paper-reader?paper=' + PAPER_TASK)
  await page.getByTestId('paper-reader-markdown-content').waitFor()
  await hoverHint(page, page.locator('[data-panel-icon="pdf"]'), 'PDF', '13-paper-pdf')
  await page.getByRole('button', { name: 'Collapse left panel' }).click()
  const expand = page.getByRole('button', { name: 'Expand left panel' })
  await hoverHint(page, expand, 'Expand left panel', '14-paper-expand')
  await assertLayerInViewport(page, 'paper left rail')
  assert.deepEqual(externalRequests, [], 'Unexpected external requests')
  await context.close()
  console.log('Tooltip screenshots written to ' + path.relative(root, outDir))
} finally {
  await browser?.close()
  await server?.close()
}
