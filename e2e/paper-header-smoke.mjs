#!/usr/bin/env node
import './isolated-network.mjs'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { startViteServer } from './vite-server.mjs'
import { buildPaperMarkdown } from './workbench-paper-fixture.mjs'
import { expect, stableBox } from './workbench-wait.mjs'
import { createNote, workbenchResponse } from './workbench-fixture.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const outDir = process.env.TOOLBAR_EVIDENCE_DIR ?? (await mkdtemp(path.join(os.tmpdir(), 'skiplec-toolbar-')))
const port = Number(process.env.TOOLBAR_EVIDENCE_VITE_PORT ?? 0)
const log = []
const note = createNote('header')

const paperTaskId = 'paper-header-smoke'
const paperFileName = 'paper.md'
const paperTitle = 'Header width paper'
const paperBlocks = [
  { id: 'p1-b1', pageIndex: 0, type: 'text', bbox: [0, 0, 100, 20], text: 'Attention maps queries, keys and values.', isTranslatableText: true },
  { id: 'p1-b2', pageIndex: 0, type: 'text', bbox: [0, 20, 100, 40], text: 'Scaled dot-product attention uses softmax.', isTranslatableText: true },
]
const paperMarkdown = buildPaperMarkdown(paperTitle, paperBlocks)
const defaultTop = [
  'select',
  'translate-selection',
  'highlight',
  'annotate',
  'save-knowledge',
  'ask-vibe',
  'add-to-chat',
  'full-text-translation',
]
const defaultFloating = ['highlight', 'ask-vibe', 'add-to-chat', 'save-knowledge', 'translate-selection', 'annotate', 'format', 'copy']
const emptyWorkspace = { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } }

function json(body, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) }
}

async function fulfill(route, response) {
  if (!response) return route.fulfill({ status: 404, json: {} })
  if (response.json !== undefined) {
    return route.fulfill({ status: response.status ?? 200, headers: response.headers, json: response.json })
  }
  const headers = { ...(response.contentType ? { 'content-type': response.contentType } : {}), ...response.headers }
  return route.fulfill({ status: response.status ?? 200, headers, body: response.body ?? '' })
}

function paperResponse({ path: pathname, method }) {
  if (pathname === '/api/paper_reader/list' && method === 'GET') {
    return json([{ task_id: paperTaskId, file_name: paperFileName, display_name: paperTitle, note_type: 'markdown', size: paperMarkdown.length, mtime: 1735689600, created_at: '', folder_id: null, course_id: null }])
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/markdown/${paperFileName}` && method === 'GET') {
    return { status: 200, contentType: 'text/markdown; charset=utf-8', body: paperMarkdown }
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/pdf-manifest` && method === 'GET') return json({})
  if (pathname === `/api/paper_reader/task/${paperTaskId}/mineru-layout` && method === 'GET') {
    return json({ pages: [{ pageIndex: 0, width: 100, height: 100, blocks: paperBlocks }], source_file: null })
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/translations` && method === 'GET') {
    return json({ task_id: paperTaskId, file_name: paperFileName, target_language: 'zh-CN', translations: { 'p1-b1': '注意力映射查询、键和值。' } })
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/lens-workspace` && method === 'GET') {
    return json({ task_id: paperTaskId, version: 0, workspace: emptyWorkspace, paper_created_at: '' })
  }
  if (pathname === `/api/progress/papers/${paperTaskId}` && method === 'GET') {
    return json({ paper_id: paperTaskId, read_fraction: 0, opened: false })
  }
  if (pathname === `/api/progress/papers/${paperTaskId}/reading` && method === 'PUT') {
    return json({ paper_id: paperTaskId, read_fraction: 0, opened: true })
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/lens-workspace` && method === 'PUT') {
    return json({ task_id: paperTaskId, version: 1, workspace: emptyWorkspace, paper_created_at: '' })
  }
  if (pathname === '/api/paper_reader/settings/translation-options' && method === 'GET') {
    return json({ translate_tables: false, translate_mineru_non_translatable_text: true, table_skip_word_threshold: 3, force_translate_table_header_edges: true })
  }
  if (pathname === '/api/paper_reader/lens-annotations' && method === 'GET') return json({ papers: [] })
  return null
}

function noteResponse(note, { path: pathname, method }) {
  const base = `/api/html_notes/task/${note.taskId}/highlights`
  if (pathname === base && method === 'GET') return json({ highlights: [] })
  return null
}

async function makeContext(browser, baseURL, { width, hiddenFullText = false }) {
  const touch = width < 1024
  const context = await browser.newContext({
    baseURL,
    viewport: { width, height: 900 },
    locale: 'en-US',
    serviceWorkers: 'block',
    hasTouch: touch,
    isMobile: touch,
  })
  context.setDefaultTimeout(20_000)
  await context.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    try {
      assert.equal(url.origin, baseURL, 'Unexpected external request to ' + url.origin)
      if (!url.pathname.startsWith('/api/')) return await route.continue()
      const input = { path: url.pathname, method: request.method(), request, url }
      if (input.path === '/api/settings/suggested-prompts') {
        if (input.method === 'GET') return await fulfill(route, json({ preferences: null }))
        return await fulfill(route, json({ preferences: request.postDataJSON() }))
      }
      if (input.path === '/api/settings/toolbar-preferences') {
        const preferences = {
          version: 1,
          top: defaultTop,
          floating: defaultFloating,
          hidden: hiddenFullText ? ['full-text-translation'] : [],
        }
        return await fulfill(route, input.method === 'GET' ? json({ preferences }) : json({ preferences: request.postDataJSON() }))
      }
      const response = paperResponse(input) ?? noteResponse(note, input) ?? workbenchResponse(note, input)
      assert(response, 'Unexpected API call: ' + input.method + ' ' + input.path)
      await fulfill(route, response)
    } catch (error) {
      await route.abort().catch(console.error)
      throw error
    }
  })
  return context
}

async function openPaper(page) {
  await page.goto('/paper-reader?paper=' + paperTaskId)
  await page.getByTestId('paper-reader-markdown-statusbar').waitFor()
  await page.getByTestId('paper-toolbar-actions').waitFor()
  const content = page.getByTestId('paper-reader-markdown-content')
  await content.locator('.markdown-renderer').waitFor()
  await expect(content.getByRole('heading', { name: 'Header width paper' })).toHaveCount(1)
  await expect(content.getByText('Paper', { exact: true })).toHaveCount(0)
  // The partial translation changes the header's menu, so layout is measured after it arrives.
  await page.locator('.immersive-translate-target-inner').first().waitFor({ state: 'attached' })
  await stableBox(page.getByTestId('paper-reader-markdown-statusbar'))
}

async function headerMetrics(page) {
  return page.evaluate(() => {
    const status = document.querySelector('[data-testid="paper-reader-markdown-statusbar"]')
    const actions = document.querySelector('[data-testid="paper-toolbar-actions"]')
    if (!status || !actions) return null
    const rect = (element) => {
      const box = element.getBoundingClientRect()
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height }
    }
    const visibleButtons = (root) =>
      Array.from(root.querySelectorAll('button'))
        .filter((button) => getComputedStyle(button).visibility !== 'hidden' && button.getClientRects().length > 0)
        .map((button) => {
          const box = button.getBoundingClientRect()
          return {
            name: button.getAttribute('aria-label') || button.textContent?.trim() || '',
            left: box.left,
            right: box.right,
            top: box.top,
            bottom: box.bottom,
            width: box.width,
            height: box.height,
            scrollWidth: button.scrollWidth,
            clientWidth: button.clientWidth,
          }
        })
    const toolbar = status.querySelector('[role="toolbar"]')
    return {
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      status: { ...rect(status), scrollWidth: status.scrollWidth, clientWidth: status.clientWidth },
      toolbar: toolbar ? rect(toolbar) : null,
      actions: { ...rect(actions), scrollWidth: actions.scrollWidth, clientWidth: actions.clientWidth },
      main: rect(document.querySelector('main.paper-reader-markdown')),
      buttons: visibleButtons(status),
    }
  })
}

function assertNoOverlap(buttons, label) {
  for (let i = 0; i < buttons.length; i++) {
    for (let j = i + 1; j < buttons.length; j++) {
      const a = buttons[i]
      const b = buttons[j]
      const overlap = a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5
      assert(!overlap, `${label}: buttons overlap ${a.name} and ${b.name}`)
    }
  }
}

async function assertHeaderLayout(page, width, label) {
  const metrics = await headerMetrics(page)
  assert(metrics, `${label}: status bar present`)
  assert.equal(metrics.viewport, width, `${label}: viewport width`)
  assert(metrics.status.left >= -0.5 && metrics.status.right <= width + 0.5, `${label}: status bar inside viewport`)
  assert(Math.abs(metrics.status.height - 44) <= 1, `${label}: one 44px row, got ${metrics.status.height}`)
  assert(metrics.status.scrollWidth <= metrics.status.clientWidth + 1, `${label}: status row does not overflow`)
  assert(metrics.actions.right <= metrics.status.right + 0.5, `${label}: actions stay inside status bar`)
  assert(metrics.actions.scrollWidth <= metrics.actions.clientWidth + 1, `${label}: actions do not overflow`)
  assert(metrics.documentScrollWidth <= width, `${label}: page has no horizontal scroll`)
  if (metrics.toolbar) {
    assert(metrics.toolbar.left >= metrics.status.left - 0.5 && metrics.toolbar.right <= metrics.actions.left + 1, `${label}: toolbar stays left of actions`)
  }
  for (const button of metrics.buttons) {
    assert(button.left >= metrics.status.left - 0.5 && button.right <= metrics.status.right + 0.5, `${label}: button inside row ${button.name} ${JSON.stringify(button)}`)
    assert(button.scrollWidth <= button.clientWidth + 1, `${label}: button text not clipped ${button.name}`)
    if (width === 390) {
      assert(button.width >= 39.5 && button.height >= 39.5, `${label}: touch target >= 40px ${button.name} ${button.width}x${button.height}`)
    }
  }
  assertNoOverlap(metrics.buttons, label)
  return metrics
}

async function openTranslationMenu(page) {
  await page.getByRole('button', { name: 'Translation menu' }).click()
  const menu = page.getByRole('menu', { name: 'Translation menu' })
  await menu.waitFor()
  return menu
}

let server
let browser
try {
  await mkdir(outDir, { recursive: true })
  const started = await startViteServer({ root, port })
  server = started.server
  const baseURL = started.baseURL
  try {
    browser = await chromium.launch()
  } catch {
    browser = await chromium.launch({ channel: 'chrome' })
  }
  for (const width of [1440, 1280, 1024, 390]) {
    const context = await makeContext(browser, baseURL, { width })
    const page = await context.newPage()
    await openPaper(page)
    const metrics = await assertHeaderLayout(page, width, `paper ${width}`)
    const names = metrics.buttons.map((button) => button.name)
    for (const name of ['Translate', 'Translation menu', 'Search', 'More actions']) {
      assert(names.includes(name), `paper ${width} shows ${name}: ${names.join(', ')}`)
    }
    if (width === 390) {
      assert(!names.includes('Font size') && !names.includes('Download paper'), 'paper 390 folds font size and download into More actions')
      await page.getByRole('button', { name: 'More actions' }).click()
      const more = page.getByRole('menu', { name: 'Paper Reader' })
      await more.waitFor()
      for (const name of ['Download paper', 'Increase font size', 'Paper information']) {
        await more.getByRole('menuitem', { name }).waitFor()
      }
      const moreBox = await more.boundingBox()
      assert(moreBox && moreBox.x >= 0 && moreBox.x + moreBox.width <= width, 'paper 390 More actions stays in viewport')
      await page.keyboard.press('Escape')
    } else {
      assert(names.includes('Font size') && names.includes('Download paper'), `paper ${width} keeps direct font size and download`)
    }
    const menu = await openTranslationMenu(page)
    await menu.getByRole('menuitemcheckbox', { name: 'Translate on click' }).waitFor()
    for (const name of ['Continue translation', 'Hide translation', 'Translation settings…', 'Delete translation']) {
      await menu.getByRole('menuitem', { name }).waitFor()
    }
    const modelItem = menu.getByRole('menuitem', { name: 'Translation model' })
    await modelItem.focus()
    await page.keyboard.press('ArrowRight')
    const submenu = page.getByRole('menu', { name: 'Translation model' })
    await submenu.waitFor()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    log.push(`paper ${width}: buttons=${names.join(' | ')} main=${Math.round(metrics.main.width)}px`)
    await page.screenshot({ path: path.join(outDir, `paper-header-${width}.png`), fullPage: true })
    await context.close()
  }

  // 560px content width keeps the whole header in one row without overlap.
  {
    const context = await makeContext(browser, baseURL, { width: 1440 })
    const page = await context.newPage()
    await openPaper(page)
    const initial = await headerMetrics(page)
    const target = initial.viewport + (560 - initial.main.width)
    await page.setViewportSize({ width: Math.round(target), height: 900 })
    await page.waitForTimeout(250)
    await stableBox(page.getByTestId('paper-reader-markdown-statusbar'))
    const metrics = await headerMetrics(page)
    assert(Math.abs(metrics.main.width - 560) <= 12, `560px content width, got ${metrics.main.width}`)
    await assertHeaderLayout(page, Math.round(target), 'paper 560 content')
    await page.screenshot({ path: path.join(outDir, 'paper-header-560.png'), fullPage: true })
    log.push(`paper content ${Math.round(metrics.main.width)}px: one row, no overlap`)
    await context.close()
  }

  // Hidden full-text preference removes the command from the translation menu, not the visibility switch.
  for (const width of [1440, 390]) {
    const context = await makeContext(browser, baseURL, { width, hiddenFullText: true })
    const page = await context.newPage()
    await openPaper(page)
    const menu = await openTranslationMenu(page)
    assert.equal(await menu.getByRole('menuitem', { name: 'Continue translation' }).count(), 0, `paper hidden ${width}: no continue command`)
    assert.equal(await menu.getByRole('menuitem', { name: 'Full-text translation' }).count(), 0, `paper hidden ${width}: no full-text command`)
    await menu.getByRole('menuitem', { name: 'Hide translation' }).waitFor()
    await page.keyboard.press('Escape')
    log.push(`paper hidden ${width}: no full-text command, visibility switch present`)
    await context.close()
  }

  // Notes page at 1024: the note title row and #207 sidebar/chat/vibe headers coexist without clipping.
  const notesContext = await makeContext(browser, baseURL, { width: 1024 })
  const notesPage = await notesContext.newPage()
  await notesPage.addInitScript(() => {
    localStorage.setItem(
      'skiplec.workbench.layout',
      JSON.stringify({
        version: 1,
        slots: {
          left: { panels: ['notes', 'pdf', 'video'], view: { kind: 'one', panel: 'notes' }, collapsed: false, size: 220 },
          right: {
            panels: ['vibe', 'chat'],
            view: { kind: 'split', panels: ['vibe', 'chat'], ratio: 0.5 },
            collapsed: false,
            size: 250,
          },
          top: { panels: ['map'], view: { kind: 'none' }, collapsed: true, size: null },
        },
      }),
    )
  })
  await notesPage.goto('/html-notes?note=' + note.taskId)
  await notesPage.locator('.tiptap').waitFor()
  await notesPage.getByRole('toolbar', { name: 'Note tools' }).waitFor()
  await notesPage.locator('[data-testid="sidebar-header"]').waitFor()
  await notesPage.locator('[data-chat-header]').waitFor()
  await notesPage.locator('[data-testid="vibe-study-header"]').waitFor()
  const headers = await notesPage.evaluate(() => {
    const list = Array.from(document.querySelectorAll('[data-testid="sidebar-header"], [data-chat-header], [data-testid="vibe-study-header"]'))
    return list.map((el) => {
      const box = el.getBoundingClientRect()
      return {
        id: el.hasAttribute('data-chat-header') ? 'chat-header' : el.getAttribute('data-testid') || 'header',
        left: box.left,
        right: box.right,
        top: box.top,
        bottom: box.bottom,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }
    })
  })
  assert.deepEqual(new Set(headers.map((header) => header.id)), new Set(['sidebar-header', 'chat-header', 'vibe-study-header']), `notes 1024: all three headers present ${JSON.stringify(headers)}`)
  for (const header of headers) {
    assert(header.left >= -0.5 && header.right <= 1025, `notes 1024: header inside viewport ${JSON.stringify(header)}`)
    assert(header.scrollWidth <= header.clientWidth + 1, `notes 1024: header not clipped ${JSON.stringify(header)}`)
  }
  const noteMetrics = await notesPage.evaluate(() => {
    const header = document.querySelector('[data-panel-header]')
    const row = document.querySelector('[data-testid="note-toolbar-row"]')
    if (!header || !row) return null
    const bounds = (element) => {
      const box = element.getBoundingClientRect()
      return { left: box.left, right: box.right, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth }
    }
    const buttons = Array.from(header.querySelectorAll('button'))
      .filter((button) => getComputedStyle(button).visibility !== 'hidden' && button.getClientRects().length > 0)
      .map((button) => {
        const box = button.getBoundingClientRect()
        return { name: button.getAttribute('aria-label') || button.textContent?.trim() || '', left: box.left, right: box.right, scrollWidth: button.scrollWidth, clientWidth: button.clientWidth }
      })
    return { viewport: window.innerWidth, header: bounds(header), row: bounds(row), buttons }
  })
  assert(noteMetrics, 'notes 1024: note header present')
  assert(noteMetrics.header.left >= 0 && noteMetrics.header.right <= 1024.5, `notes 1024: note header inside viewport ${JSON.stringify(noteMetrics)}`)
  assert(noteMetrics.header.scrollWidth <= noteMetrics.header.clientWidth + 1, `notes 1024: note header not clipped ${JSON.stringify(noteMetrics)}`)
  assert(noteMetrics.row.right <= noteMetrics.header.right + 0.5 && noteMetrics.row.left >= noteMetrics.header.left - 0.5, `notes 1024: note toolbar row inside header ${JSON.stringify(noteMetrics)}`)
  assert(noteMetrics.row.scrollWidth <= noteMetrics.row.clientWidth + 1, `notes 1024: note toolbar row not clipped ${JSON.stringify(noteMetrics)}`)
  for (const button of noteMetrics.buttons) {
    assert(button.left >= noteMetrics.header.left - 0.5 && button.right <= noteMetrics.header.right + 0.5, `notes 1024: note header button inside header ${JSON.stringify(button)}`)
    assert(button.scrollWidth <= button.clientWidth + 1, `notes 1024: note header button text not clipped ${JSON.stringify(button)}`)
  }
  log.push(`notes 1024 headers: ${JSON.stringify(headers.map((h) => ({ id: h.id, left: h.left, right: h.right, scrollWidth: h.scrollWidth, clientWidth: h.clientWidth })))}`)
  log.push(`notes 1024 title row: ${JSON.stringify(noteMetrics)}`)
  await notesPage.screenshot({ path: path.join(outDir, 'note-header-1024.png'), fullPage: true })
  await notesContext.close()

  const output = log.join('\n') + '\n'
  await writeFile(path.join(outDir, 'paper-header-smoke.log'), output)
  console.log(output.trim() + '\nevidence: ' + outDir)
} catch (error) {
  await writeFile(path.join(outDir, 'paper-header-smoke.log'), log.join('\n') + '\n' + String(error?.stack ?? error) + '\n')
  throw error
} finally {
  await browser?.close()
  await server?.close()
}
