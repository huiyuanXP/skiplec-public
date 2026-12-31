#!/usr/bin/env node

import assert from 'node:assert/strict'
import process from 'node:process'
import { chromium } from 'playwright'

// The run writes folders and reading progress, so the caller names an isolated stack.
const BASE_URL = (process.env.FOLDER_REORDER_BASE_URL ?? process.env.BASE_URL ?? '').replace(/\/$/, '')
if (!BASE_URL) throw new Error('Set FOLDER_REORDER_BASE_URL to an isolated stack, such as the accept.sh one')
const SCREENSHOT_PATH = process.env.FOLDER_REORDER_SCREENSHOT_PATH
const RUN_ID = Date.now().toString(36)
const FOLDER_A = `drag-alpha-${RUN_ID}`
const FOLDER_B = `drag-beta-${RUN_ID}`

async function launchBrowser() {
  // The browser package-lock.json pins comes first: a machine's own Chrome can be any version.
  const attempts = [{ headless: true }, { channel: 'chrome', headless: true }]
  const failures = []

  for (const options of attempts) {
    try {
      return await chromium.launch(options)
    } catch (error) {
      failures.push(error)
    }
  }

  const details = failures.map((error) => (error instanceof Error ? error.message : String(error))).join('\n')
  throw new Error(`No compatible Chromium browser is installed\n${details}`)
}

const folderHeads = (page) => page.locator('aside[data-onboarding="sidebar"] [data-folder-head]')

async function readFolderOrder(page) {
  return folderHeads(page).evaluateAll((nodes) =>
    nodes.map((node) => node.querySelector('[data-folder-open] > span')?.textContent?.trim() ?? ''),
  )
}

async function waitForFolderCount(page, expected) {
  await page.waitForFunction(
    ({ count }) => document.querySelectorAll('aside[data-onboarding="sidebar"] [data-folder-head]').length === count,
    { count: expected },
  )
}

const folderRow = (page, name) =>
  folderHeads(page).filter({ has: page.locator('[data-folder-open] > span', { hasText: name }) })

async function createFolder(page, name, expectedCount) {
  await page.getByLabel('New Folder', { exact: true }).click()
  const input = page.getByPlaceholder('Folder name')
  await input.fill(name)
  await input.press('Enter')
  await waitForFolderCount(page, expectedCount)
}

async function dragFolderAbove(page, draggedName, targetName) {
  const from = await folderRow(page, draggedName).locator('[data-folder-open]').boundingBox()
  const to = await folderRow(page, targetName).locator('[data-folder-open]').boundingBox()
  assert(from && to, 'folder rows are not visible')

  const x = from.x + Math.min(from.width / 2, 120)
  const startY = from.y + from.height / 2
  const endY = to.y + to.height * 0.25

  await page.mouse.move(x, startY)
  await page.mouse.down()
  await page.mouse.move(x + 8, startY + 4, { steps: 3 })
  for (let step = 1; step <= 12; step += 1) {
    await page.mouse.move(x, startY + ((endY - startY) * step) / 12, { steps: 2 })
  }
  await page.waitForTimeout(150)
  await page.mouse.up()
  await page.evaluate(() => new Promise((done) => setTimeout(done, 80)))
  await page.waitForFunction(
    ({ dragged, target }) => {
      const names = [...document.querySelectorAll('aside[data-onboarding="sidebar"] [data-folder-head]')].map(
        (node) => node.querySelector('[data-folder-open] > span')?.textContent?.trim() ?? '',
      )
      const from = names.indexOf(dragged)
      return from >= 0 && names[from + 1] === target
    },
    { dragged: draggedName, target: targetName },
  )
}

async function deleteFolder(page, name, expectedCount) {
  const row = folderRow(page, name)
  await row.hover()
  await row.getByRole('button', { name: `More actions for ${name}`, exact: true }).click()
  await page.getByRole('menu', { name: 'More actions' }).getByRole('menuitem', { name: 'Delete Folder', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Delete Folder' })
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
  await waitForFolderCount(page, expectedCount)
}

let browser

try {
  browser = await launchBrowser()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const runtimeErrors = []
  page.on('pageerror', (error) => runtimeErrors.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    if (
      message.text().includes('status of 404') &&
      /\/api\/vibe-study\/notes\/[^/]+\/explanation$/.test(message.location().url)
    ) {
      return
    }
    runtimeErrors.push(`console: ${message.text()}`)
  })

  await page.goto(`${BASE_URL}/html-notes`, { waitUntil: 'networkidle' })
  const baseline = await readFolderOrder(page)

  await createFolder(page, FOLDER_A, baseline.length + 1)
  await createFolder(page, FOLDER_B, baseline.length + 2)
  const created = await readFolderOrder(page)
  assert.deepEqual(created.slice(-2), [FOLDER_A, FOLDER_B], `new folders appended in creation order: ${created}`)

  await dragFolderAbove(page, FOLDER_B, FOLDER_A)
  const dragged = await readFolderOrder(page)
  assert.deepEqual(dragged.slice(-2), [FOLDER_B, FOLDER_A], `drag reordered the folders: ${dragged}`)
  if (SCREENSHOT_PATH) await page.screenshot({ path: SCREENSHOT_PATH })

  await page.reload({ waitUntil: 'networkidle' })
  await waitForFolderCount(page, baseline.length + 2)
  const reloaded = await readFolderOrder(page)
  assert.deepEqual(reloaded.slice(-2), [FOLDER_B, FOLDER_A], `folder order persisted after reload: ${reloaded}`)

  await deleteFolder(page, FOLDER_A, baseline.length + 1)
  await deleteFolder(page, FOLDER_B, baseline.length)
  const cleaned = await readFolderOrder(page)
  assert.deepEqual(cleaned, baseline, `cleanup restored the original folders: ${cleaned}`)

  assert.deepEqual(runtimeErrors, [], `browser errors: ${runtimeErrors.join(' | ')}`)
  console.log(
    'Folder reorder smoke passed: created folders, drag reorder persisted after reload, cleanup restored the sidebar',
  )
} finally {
  if (browser) await browser.close()
}
