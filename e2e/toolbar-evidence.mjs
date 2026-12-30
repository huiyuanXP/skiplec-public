#!/usr/bin/env node
/**
 * Evidence capture for board item #199: note/paper reading toolbars in light/dark
 * at 1440 and 1024, contextual figure/table groups, the shared lightbox toolbar,
 * the floating selection bar and the overflow menu. Starts Vite on a free port
 * and intercepts every /api request; writes PNGs to a new temporary directory and prints its path.
 */
import './isolated-network.mjs'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { drag, point } from './workbench-editor-selection.mjs'
import { createHighlightApi } from './workbench-highlight.mjs'
import { startViteServer } from './vite-server.mjs'
import { createNote, workbenchResponse } from './workbench-fixture.mjs'
import { buildPaperMarkdown } from './workbench-paper-fixture.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const outDir = process.env.TOOLBAR_EVIDENCE_DIR ?? (await mkdtemp(path.join(os.tmpdir(), 'skiplec-toolbar-')))
const PORT = Number(process.env.TOOLBAR_EVIDENCE_VITE_PORT ?? 0)

const diagramSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="300" viewBox="0 0 640 300">
  <rect width="640" height="300" rx="18" fill="#f7f3ec"/>
  <rect x="22" y="22" width="596" height="256" rx="14" fill="#ffffff" stroke="#c9b89d" stroke-width="2"/>
  <rect x="60" y="110" width="132" height="80" rx="12" fill="#efe3cf" stroke="#a88a62" stroke-width="2"/>
  <text x="126" y="144" text-anchor="middle" font-family="Inter, sans-serif" font-size="16" fill="#3b3026">Inputs</text>
  <text x="126" y="166" text-anchor="middle" font-family="Inter, sans-serif" font-size="12" fill="#6f5b47">tokens</text>
  <path d="M196 150 H262" stroke="#a88a62" stroke-width="3" marker-end="url(#arrow)"/>
  <rect x="266" y="82" width="164" height="136" rx="14" fill="#e9d5b4" stroke="#8d6f48" stroke-width="2"/>
  <text x="348" y="136" text-anchor="middle" font-family="Inter, sans-serif" font-size="17" font-weight="600" fill="#3b3026">Transformer</text>
  <text x="348" y="160" text-anchor="middle" font-family="Inter, sans-serif" font-size="12" fill="#6f5b47">self-attention + feed forward</text>
  <path d="M434 150 H500" stroke="#a88a62" stroke-width="3" marker-end="url(#arrow)"/>
  <rect x="504" y="110" width="92" height="80" rx="12" fill="#efe3cf" stroke="#a88a62" stroke-width="2"/>
  <text x="550" y="144" text-anchor="middle" font-family="Inter, sans-serif" font-size="15" fill="#3b3026">Output</text>
  <text x="550" y="166" text-anchor="middle" font-family="Inter, sans-serif" font-size="12" fill="#6f5b47">probs</text>
  <defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="#a88a62"/></marker></defs>
</svg>`

const paperTaskId = 'paper-toolbar-preview'
const paperFileName = 'paper.md'
const paperTitle = 'Predicting the Next Garden Task'

const paperParagraphs = [
  'A garden log records short sequences of tasks. A day might begin with watering the seedlings, checking soil moisture and moving pots into the shade.',
  'We assign a token to each task and reserve a special token for dawn. The model sees the tasks completed so far and predicts the next entry in the log.',
  'We trained a small Transformer on simulated garden logs and measured how often its first guess matched the next task.',
  'The test set contains one hundred mornings with equal numbers of rainy and sunny days.',
]

const textBlocks = Array.from({ length: 12 }, (_, index) => ({
  id: `p1-b${index + 1}`,
  pageIndex: 0,
  type: 'text',
  bbox: [0, index * 8, 100, index * 8 + 8],
  text: paperParagraphs[index] ?? `Reserved layout block ${index + 1}.`,
  isTranslatableText: true,
}))

const figureBlock = {
  id: 'p1-fig1',
  pageIndex: 1,
  type: 'image',
  bbox: [80, 180, 560, 420],
  text: 'Figure 1: From task tokens to next-task probabilities',
  imagePath: 'images/figure.svg',
  isTranslatableText: false,
}

const tableBlock = {
  id: 'p1-table1',
  pageIndex: 2,
  type: 'table',
  bbox: [80, 180, 560, 320],
  text: 'Garden task predictions',
  html: '<table><thead><tr><th>Model</th><th>Correct guesses</th><th>Test mornings</th></tr></thead><tbody><tr><td>Transformer (one layer)</td><td>63</td><td>100</td></tr><tr><td>Transformer (two layers)</td><td>71</td><td>100</td></tr></tbody></table>',
  isTranslatableText: false,
}

const mineruPages = [
  { pageIndex: 0, width: 1000, height: 1000, blocks: textBlocks },
  { pageIndex: 1, width: 1000, height: 1000, blocks: [figureBlock] },
  { pageIndex: 2, width: 1000, height: 1000, blocks: [tableBlock] },
]
const paperMarkdown = buildPaperMarkdown(paperTitle, [...textBlocks, figureBlock, tableBlock])

const paperTranslations = Object.fromEntries(
  [8, 9, 10, 11, 12].map((number) => [`p1-b${number}`, `预留译文 ${number}`]),
)

const note = createNote('panel-preview')
note.title = 'Smoke note'
note.fileName = 'Smoke note.md'
note.content = [
  '# Panel toolbar preview',
  '',
  '## Reading notes',
  '',
  'The median of 1, 3, 20 is 3. Highlight the sentence you want to revisit later.',
  '',
  'A second paragraph gives the note body enough height to read the surrounding reading surface.',
  '',
  '![Transformer block diagram](images/diagram.svg)',
].join('\n')

const highlights = createHighlightApi(note)

function json(body, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) }
}

function svgResponse() {
  return { status: 200, contentType: 'image/svg+xml', body: diagramSvg }
}

function noteResponse(input) {
  if (input.path === `/api/html_notes/task/${note.taskId}/file/images/diagram.svg` && input.method === 'GET') return svgResponse()
  return highlights.handle(input)
}

function paperResponse({ path: pathname, method }) {
  if (pathname === '/api/paper_reader/list' && method === 'GET') {
    return json([
      {
        task_id: paperTaskId,
        file_name: paperFileName,
        display_name: paperTitle,
        note_type: 'markdown',
        size: paperMarkdown.length,
        mtime: 1735689600,
        created_at: '',
        folder_id: null,
        course_id: null,
      },
    ])
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/markdown/${paperFileName}` && method === 'GET') {
    return { status: 200, contentType: 'text/markdown; charset=utf-8', body: paperMarkdown }
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/file/images/figure.svg` && method === 'GET') return svgResponse()
  if (pathname === `/api/paper_reader/task/${paperTaskId}/pdf-manifest` && method === 'GET') return json({})
  if (pathname === `/api/paper_reader/task/${paperTaskId}/mineru-layout` && method === 'GET') {
    return json({ pages: mineruPages, source_file: null })
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/lens-workspace` && method === 'GET') {
    return json({
      task_id: paperTaskId,
      version: 0,
      workspace: { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } },
      paper_created_at: '',
    })
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/lens-workspace` && method === 'PUT') {
    return json({
      task_id: paperTaskId,
      version: 1,
      workspace: { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } },
      paper_created_at: '',
    })
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/translations` && method === 'GET') {
    return json({
      task_id: paperTaskId,
      file_name: paperFileName,
      target_language: 'zh-CN',
      translations: paperTranslations,
    })
  }
  if (pathname === '/api/paper_reader/settings/translation-options') {
    return json({
      translate_tables: false,
      translate_mineru_non_translatable_text: true,
      table_skip_word_threshold: 3,
      force_translate_table_header_edges: true,
    })
  }
  if (pathname === '/api/paper_reader/lens-annotations' && method === 'GET') return json({ papers: [] })
  return null
}

async function fulfill(route, response) {
  if (!response) return route.fulfill({ status: 404, json: {} })
  if (response.json !== undefined) {
    return route.fulfill({ status: response.status ?? 200, headers: response.headers, json: response.json })
  }
  const headers = { ...(response.contentType ? { 'content-type': response.contentType } : {}), ...response.headers }
  return route.fulfill({ status: response.status ?? 200, headers, body: response.body ?? '' })
}

async function buildContext(browser, baseURL) {
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    serviceWorkers: 'block',
  })
  context.setDefaultTimeout(20_000)
  const errors = []
  context.on('weberror', (event) => errors.push(event.error()))
  await context.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    try {
      assert.equal(url.origin, baseURL, 'Unexpected external request to ' + url.origin)
      if (!url.pathname.startsWith('/api/')) return await route.continue()
      const input = { path: url.pathname, method: request.method(), request, url }
      const response = paperResponse(input) ?? noteResponse(input) ?? workbenchResponse(note, input)
      assert(response, 'Unexpected API call: ' + request.method() + ' ' + url.pathname)
      await fulfill(route, response)
    } catch (error) {
      errors.push(error)
      await route.abort().catch(console.error)
    }
  })
  return { context, errors }
}

async function waitForTheme(page, theme) {
  await page.waitForFunction((dark) => document.documentElement.classList.contains('dark') === dark, theme === 'dark')
  await page.waitForTimeout(300)
}

async function installNoteStorage(page, theme) {
  await page.addInitScript((value) => {
    if (!location.protocol.startsWith('http')) return
    localStorage.setItem('app_language', 'en')
    localStorage.setItem('theme', value)
    localStorage.setItem(
      'skiplec.workbench.layout',
      JSON.stringify({
        version: 1,
        slots: {
          left: { panels: ['notes', 'pdf', 'video'], view: { kind: 'one', panel: 'notes' }, collapsed: false, size: 220 },
          right: { panels: ['vibe', 'chat'], view: { kind: 'one', panel: 'vibe' }, collapsed: true, size: 250 },
          top: { panels: ['map'], view: { kind: 'one', panel: 'map' }, collapsed: true, size: 240 },
        },
      }),
    )
  }, theme)
}

async function installPaperStorage(page, theme) {
  await page.addInitScript((value) => {
    if (!location.protocol.startsWith('http')) return
    localStorage.setItem('app_language', 'en')
    localStorage.setItem('theme', value)
  }, theme)
}

async function parkMouse(page, x = 1320, y = 850) {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  })
  await page.mouse.move(x, y)
  await page.waitForTimeout(150)
}

async function shot(page, name, park = { x: 1320, y: 850 }) {
  await parkMouse(page, park.x, park.y)
  await page.screenshot({ path: path.join(outDir, name + '.png') })
  console.log('screenshot: ' + name + '.png')
}

async function openNotes(page) {
  await page.goto('/html-notes?note=' + note.taskId)
  await page.locator('.tiptap').waitFor()
  await page.getByRole('toolbar', { name: 'Note tools' }).waitFor()
}

async function openPaper(page) {
  await page.goto('/paper-reader?paper=' + paperTaskId)
  await page.getByTestId('paper-reader-markdown-content').waitFor()
  await page.getByRole('toolbar', { name: 'Paper tools' }).waitFor()
  await page.getByText(paperTitle).first().waitFor()
}

async function selectPhrase(page, rootSelector, phrase) {
  const selected = await page.evaluate(
    ({ rootSelector, phrase }) => {
      const root = document.querySelector(rootSelector)
      if (!root) return false
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      let node = walker.nextNode()
      while (node) {
        const value = node.textContent ?? ''
        const index = value.indexOf(phrase)
        if (index >= 0) {
          const range = document.createRange()
          range.setStart(node, index)
          range.setEnd(node, index + phrase.length)
          const selection = window.getSelection()
          selection?.removeAllRanges()
          selection?.addRange(range)
          document.dispatchEvent(new Event('selectionchange'))
          return true
        }
        node = walker.nextNode()
      }
      return false
    },
    { rootSelector, phrase },
  )
  assert.equal(selected, true, 'selected text phrase: ' + phrase)
}

async function clearSelection(page) {
  await page.evaluate(() => {
    window.getSelection()?.removeAllRanges()
    document.dispatchEvent(new Event('selectionchange'))
  })
}

async function checkDefaultTools(toolbar, panel) {
  const expected = await toolbar.page().evaluate(async (panel) => {
    const { INTERNAL_ACTION_IDS, READING_ACTIONS, topToolIdsFor } = await import('/frontend/lib/actions/registry.ts')
    const { DEFAULT_TOOLBAR_PREFERENCES } = await import('/frontend/lib/toolbarPreferences.ts')
    return topToolIdsFor(panel, DEFAULT_TOOLBAR_PREFERENCES).filter(
      (id) => !INTERNAL_ACTION_IDS.has(id) && !READING_ACTIONS[id].positionFixed,
    )
  }, panel)
  const tools = toolbar.locator('button[data-reading-action]')
  assert.deepEqual(await tools.evaluateAll((buttons) => buttons.map((button) => button.dataset.readingAction)), expected)
  await tools.first().focus()
  for (const id of expected.slice(1)) {
    await toolbar.page().keyboard.press('ArrowRight')
    assert.equal(await toolbar.locator(':focus').getAttribute('data-reading-action'), id)
  }
  for (const id of expected.slice(0, -1).reverse()) {
    await toolbar.page().keyboard.press('ArrowLeft')
    assert.equal(await toolbar.locator(':focus').getAttribute('data-reading-action'), id)
  }
}

async function dragNotePassage(page) {
  const phrase = 'Highlight the sentence you want to revisit later.'
  const paragraph = page.locator('.tiptap p').filter({ hasText: phrase })
  const start = (await paragraph.innerText()).indexOf(phrase)
  await drag(page, await point(paragraph, start, 'left'), await point(paragraph, start + phrase.length - 1, 'right'))
}

async function runNoteShots(browser, baseURL) {
  const wide = await buildContext(browser, baseURL)
  const page = await wide.context.newPage()
  await installNoteStorage(page, 'light')
  await openNotes(page)
  const toolbar = page.getByRole('toolbar', { name: 'Note tools' })
  await checkDefaultTools(toolbar, 'note')
  const highlight = toolbar.getByRole('button', { name: 'Highlight', exact: true })
  assert.equal(await toolbar.locator('button[aria-pressed="true"]').count(), 0)
  assert.equal(await toolbar.getByRole('button', { name: 'Select', exact: true }).count(), 0)
  assert.equal(await highlight.getAttribute('aria-pressed'), 'false')
  for (const name of ['Highlight', 'Knowledge', 'Vibe Study']) {
    const button = toolbar.getByRole('button', { name, exact: true })
    assert.equal(await button.getAttribute('data-tooltip-shortcut'), null, 'editing mode hides ' + name + ' shortcut')
    assert.equal(await button.getAttribute('aria-keyshortcuts'), null, 'editing mode hides ' + name + ' key shortcut')
  }
  await parkMouse(page)
  await shot(page, 'notes-light')

  await highlight.click()
  const palette = page.getByRole('group', { name: 'Highlight colors' })
  await palette.waitFor()
  assert.equal(await highlight.getAttribute('aria-pressed'), 'true')
  await dragNotePassage(page)
  await page.waitForFunction(() => {
    const entry = CSS.highlights.get('note-highlight-yellow')
    return !!entry && Array.from(entry).some((range) => range.toString().includes('Highlight the sentence'))
  })
  assert.equal(await highlight.getAttribute('aria-pressed'), 'true')
  await shot(page, 'notes-highlight-active')

  await highlight.click()
  assert.equal(await highlight.getAttribute('aria-pressed'), 'false')
  await clearSelection(page)
  await dragNotePassage(page)
  const floating = page.getByTestId('reading-selection-toolbar')
  await floating.waitFor()
  for (const name of ['Ask Vibe', 'Add to Chat', 'Save as knowledge point', 'Format', 'Copy', 'Highlight', 'Eraser']) {
    assert.equal(await floating.getByRole('button', { name, exact: true }).count(), 1, 'floating action ' + name)
  }
  await shot(page, 'notes-floating')

  await clearSelection(page)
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
  assert.equal(await page.getByTestId('reading-selection-toolbar').count(), 0, 'selection toolbar hidden under image preview')
  assert.equal(
    await preview.evaluate((dialog) => dialog.parentElement === document.body),
    true,
    'image preview is portalled to body',
  )
  const previewToolbar = preview.getByRole('toolbar', { name: 'Image actions' })
  for (const name of [
    'Zoom in',
    'Zoom out',
    'Explain this image',
    'Ask Vibe',
    'Copy image',
    'Download',
    'Close image preview',
  ]) {
    assert.equal(await previewToolbar.getByRole('button', { name }).count(), 1, 'lightbox action ' + name)
  }
  await parkMouse(page, 1300, 850)
  await page.screenshot({ path: path.join(outDir, 'lightbox-notes.png') })
  console.log('screenshot: lightbox-notes.png')
  await preview.getByRole('button', { name: 'Close image preview' }).click()
  await preview.waitFor({ state: 'hidden' })
  await wide.context.close()
  assert.deepEqual(wide.errors, [], wide.errors.map(String).join('\n'))

  const dark = await buildContext(browser, baseURL)
  const darkPage = await dark.context.newPage()
  await installNoteStorage(darkPage, 'dark')
  await openNotes(darkPage)
  await waitForTheme(darkPage, 'dark')
  await shot(darkPage, 'notes-dark')
  await dark.context.close()
  assert.deepEqual(dark.errors, [], dark.errors.map(String).join('\n'))

  const narrow = await buildContext(browser, baseURL)
  await installNoteStorage(narrow.context, 'light')
  const narrowPage = await narrow.context.newPage()
  await narrowPage.setViewportSize({ width: 1024, height: 900 })
  await openNotes(narrowPage)
  const narrowToolbar = narrowPage.getByRole('toolbar', { name: 'Note tools' })
  assert.equal(await narrowToolbar.getByRole('button', { name: 'Select', exact: true }).count(), 0)
  assert.equal(await narrowToolbar.getByRole('button', { name: 'Highlight', exact: true }).count(), 1)
  await shot(narrowPage, 'notes-1024', { x: 500, y: 850 })
  await narrow.context.close()
  assert.deepEqual(narrow.errors, [], narrow.errors.map(String).join('\n'))

  const overflow = await buildContext(browser, baseURL)
  await installNoteStorage(overflow.context, 'light')
  const overflowPage = await overflow.context.newPage()
  await overflowPage.setViewportSize({ width: 300, height: 844 })
  await openNotes(overflowPage)
  await dragNotePassage(overflowPage)
  const overflowFloating = overflowPage.getByTestId('reading-selection-toolbar')
  await overflowFloating.waitFor()
  const floatingMore = overflowFloating.getByRole('button', { name: 'More toolbar actions' })
  if ((await floatingMore.count()) > 0) {
    await floatingMore.click()
    await overflowPage.getByRole('menu', { name: 'More toolbar actions' }).waitFor()
    await parkMouse(overflowPage, 350, 820)
    await overflowPage.screenshot({ path: path.join(outDir, 'floating-more.png') })
    console.log('screenshot: floating-more.png')
  } else {
    const topMore = overflowPage.getByRole('toolbar', { name: 'Note tools' }).getByRole('button', { name: 'More tools' })
    assert.equal(await topMore.count(), 1, 'narrow note layout exposes an overflow menu')
    await topMore.click()
    await overflowPage.getByRole('menu', { name: 'More tools' }).waitFor()
    await parkMouse(overflowPage, 350, 820)
    await overflowPage.screenshot({ path: path.join(outDir, 'floating-more.png') })
    console.log('screenshot: floating-more.png')
  }
  await overflow.context.close()
  assert.deepEqual(overflow.errors, [], overflow.errors.map(String).join('\n'))
}

async function collapsePaperPanels(page) {
  for (const side of ['left', 'right']) {
    const rail = page.locator(`[data-slot-rail="${side}"]`)
    await rail.waitFor()
    if (await rail.locator('[data-panel-icon][aria-pressed="true"]').count()) {
      await rail.getByRole('button', { name: `Collapse ${side} panel` }).click()
      await rail.getByRole('button', { name: `Expand ${side} panel` }).waitFor()
    }
  }
}

async function runPaperShots(browser, baseURL) {
  const wide = await buildContext(browser, baseURL)
  await installPaperStorage(wide.context, 'light')
  const page = await wide.context.newPage()
  await openPaper(page)
  await collapsePaperPanels(page)
  const toolbar = page.getByRole('toolbar', { name: 'Paper tools' })
  const statusbar = page.getByTestId('paper-reader-markdown-statusbar')
  assert.equal(await toolbar.getByRole('button', { name: 'Select', exact: true }).count(), 0)
  const translate = statusbar.getByRole('button', { name: 'Translate', exact: true })
  assert.equal(await translate.getAttribute('aria-pressed'), 'true')
  await checkDefaultTools(toolbar, 'paper')
  await statusbar.getByRole('button', { name: 'Translation menu', exact: true }).click()
  const translationMenu = page.getByRole('menu', { name: 'Translation menu' })
  const fullText = translationMenu.getByRole('menuitem', { name: /^Continue translation/ })
  assert.match(await fullText.innerText(), /5\/12/, 'full-text menu action shows partial progress')
  await page.keyboard.press('Escape')
  await translationMenu.waitFor({ state: 'hidden' })

  // Hover a paragraph that still lacks a translation, so its label shows.
  const paragraph = page
    .locator('[data-testid="paper-reader-markdown-content"] p:has(> .mineru-translate-label)')
    .first()
  await paragraph.hover()
  await paragraph.locator('.mineru-translate-label').waitFor()
  await page.waitForTimeout(150)
  await page.screenshot({ path: path.join(outDir, 'paper-light.png') })
  console.log('screenshot: paper-light.png')
  await parkMouse(page, 1200, 820)

  await selectPhrase(
    page,
    '[data-testid="paper-reader-markdown-content"]',
    'We trained a small Transformer on simulated garden logs',
  )
  const floating = page.getByTestId('reading-selection-toolbar')
  await floating.waitFor()
  for (const name of ['Translate passage', 'Annotate', 'Add to Chat', 'Copy']) {
    assert.equal(await floating.getByRole('button', { name, exact: true }).count(), 1, 'paper floating action ' + name)
  }
  await shot(page, 'paper-floating', { x: 1320, y: 200 })
  await clearSelection(page)
  await floating.waitFor({ state: 'hidden' })

  const figureImage = page.locator('[data-testid="paper-reader-markdown-content"] figure img').first()
  await figureImage.evaluate((element) => element.scrollIntoView({ block: 'center' }))
  await figureImage.waitFor()
  await page.waitForFunction(() => {
    const image = document.querySelector('[data-testid="paper-reader-markdown-content"] figure img')
    return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0
  })
  await figureImage.click()
  const previewDialog = page.getByRole('dialog', { name: 'Image preview' })
  await previewDialog.waitFor()
  assert.equal(await page.getByTestId('reading-selection-toolbar').count(), 0, 'selection toolbar hidden under image preview')
  assert.equal(
    await previewDialog.evaluate((dialog) => dialog.parentElement === document.body),
    true,
    'image preview is portalled to body',
  )
  const previewToolbar = previewDialog.getByRole('toolbar', { name: 'Image actions' })
  for (const name of ['Zoom in', 'Zoom out', 'Add to board', 'Explain this image', 'Copy image', 'Download', 'Close image preview']) {
    assert.equal(await previewToolbar.getByRole('button', { name }).count(), 1, 'paper lightbox action ' + name)
  }
  await page.waitForTimeout(150)
  await page.screenshot({ path: path.join(outDir, 'lightbox-paper.png') })
  console.log('screenshot: lightbox-paper.png')
  await previewDialog.getByRole('button', { name: 'Close image preview' }).click()
  await previewDialog.waitFor({ state: 'hidden' })
  const figureGroup = page.getByTestId('paper-contextual-group')
  await figureGroup.waitFor()
  assert.equal(await figureGroup.getAttribute('data-contextual-kind'), 'figure')
  for (const name of ['Zoom in', 'Add to board', 'Explain this image', 'Copy image']) {
    assert.equal(await figureGroup.getByRole('button', { name }).count(), 1, 'figure context action ' + name)
    assert.equal(
      await figureGroup.getByRole('button', { name }).evaluate((button) => button.textContent?.trim()),
      name,
      'wide figure context label ' + name,
    )
  }
  assert.equal(await page.locator('figure.reading-contextual-selected').count(), 1)
  await figureImage.evaluate((element) => element.scrollIntoView({ block: 'center' }))
  await parkMouse(page, 1320, 200)
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(outDir, 'paper-contextual-figure.png') })
  console.log('screenshot: paper-contextual-figure.png')

  const tableCell = page.locator('[data-testid="paper-reader-markdown-content"] table td').first()
  await tableCell.waitFor()
  await tableCell.click()
  const tableGroup = page.locator('[data-testid="paper-contextual-group"][data-contextual-kind="table"]')
  await tableGroup.waitFor()
  for (const name of ['Translate table', 'Export CSV', 'Explain']) {
    assert.equal(await tableGroup.getByRole('button', { name }).count(), 1, 'table context action ' + name)
    assert.equal(
      await tableGroup.getByRole('button', { name }).evaluate((button) => button.textContent?.trim()),
      name,
      'wide table context label ' + name,
    )
  }
  assert.equal(await page.locator('.mineru-artifact-table.reading-contextual-selected').count(), 1)
  await tableCell.evaluate((element) => element.scrollIntoView({ block: 'center' }))
  await parkMouse(page, 1320, 200)
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(outDir, 'paper-contextual-table.png') })
  console.log('screenshot: paper-contextual-table.png')

  await page.locator('[data-testid="paper-reader-markdown-content"] h1').filter({ hasText: paperTitle }).click()
  await page.getByTestId('paper-contextual-group').waitFor({ state: 'detached' })
  assert.equal(await page.locator('.reading-contextual-selected').count(), 0)
  await wide.context.close()
  assert.deepEqual(wide.errors, [], wide.errors.map(String).join('\n'))

  const dark = await buildContext(browser, baseURL)
  await installPaperStorage(dark.context, 'dark')
  const darkPage = await dark.context.newPage()
  await openPaper(darkPage)
  await collapsePaperPanels(darkPage)
  await waitForTheme(darkPage, 'dark')
  const darkParagraph = darkPage
    .locator('[data-testid="paper-reader-markdown-content"] p:has(> .mineru-translate-label)')
    .first()
  await darkParagraph.hover()
  await darkParagraph.locator('.mineru-translate-label').waitFor()
  await darkPage.waitForTimeout(200)
  await darkPage.screenshot({ path: path.join(outDir, 'paper-dark.png') })
  console.log('screenshot: paper-dark.png')
  await dark.context.close()
  assert.deepEqual(dark.errors, [], dark.errors.map(String).join('\n'))

  const narrow = await buildContext(browser, baseURL)
  await installPaperStorage(narrow.context, 'light')
  const narrowPage = await narrow.context.newPage()
  await narrowPage.setViewportSize({ width: 1024, height: 900 })
  await openPaper(narrowPage)
  const narrowToolbar = narrowPage.getByTestId('paper-reader-markdown-statusbar')
  assert.equal(await narrowToolbar.getByRole('button', { name: 'Translate', exact: true }).count(), 1)
  await shot(narrowPage, 'paper-1024', { x: 1000, y: 180 })
  await narrowPage.setViewportSize({ width: 390, height: 844 })
  await shot(narrowPage, 'paper-390', { x: 380, y: 700 })
  await narrow.context.close()
  assert.deepEqual(narrow.errors, [], narrow.errors.map(String).join('\n'))
}

let server
let browser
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
  if (process.env.EVIDENCE_ONLY !== 'paper') await runNoteShots(browser, baseURL)
  if (process.env.EVIDENCE_ONLY !== 'note') await runPaperShots(browser, baseURL)
  console.log('Toolbar evidence screenshots written to ' + outDir)
} finally {
  await browser?.close()
  await server?.close()
}
