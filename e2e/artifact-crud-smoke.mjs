#!/usr/bin/env node
/**
 * Browser evidence for AI artifact CRUD (#88): cheat sheet download/delete/Undo/Trash restore,
 * explanation version toggle, retell re-display, and per-block translation retranslation.
 * Starts Vite on port 5185 and intercepts every /api request. Screenshots go to
 * ARTIFACT_SCREENSHOT_DIR (default coverage/artifact-crud-smoke).
 */
import './isolated-network.mjs'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { startViteServer } from './vite-server.mjs'
import { createNote, workbenchResponse } from './workbench-fixture.mjs'
import { buildPaperMarkdown } from './workbench-paper-fixture.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const outDir = process.env.ARTIFACT_SCREENSHOT_DIR ?? path.join(root, 'coverage', 'artifact-crud-smoke')
const PORT = 5185
await mkdir(outDir, { recursive: true })

const note = createNote('artifacts')
const course = {
  id: 'course-1',
  name: 'Algorithms',
  sort_order: 0,
  prerequisite_ids: [],
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
}
const sheetSummary = {
  id: '20261215T090000-a1b2c3',
  scope_type: 'course',
  scope_id: course.id,
  title: 'Algorithms cheat sheet',
  model: 'smoke-model',
  created_at: '2026-12-15T09:00:00Z',
  total_tokens: 1200,
  note_count: 1,
  point_count: 2,
  omitted_points: 0,
  personalized: true,
  sources_truncated: false,
}
const sheetMarkdown = '# Algorithms\n\n## Quick lookup\n\nThe median is the middle value.\n'
const explanation = {
  mode: 'draw',
  summary: 'Current explanation summary for the artifacts note.',
  diagram: null,
  steps: [],
  model: 'smoke-model',
  created_at: '2026-12-15T10:00:00Z',
  stale: false,
  previous: {
    mode: 'draw',
    summary: 'Previous explanation summary for the artifacts note.',
    diagram: null,
    steps: [],
    model: 'smoke-model',
    created_at: '2026-12-14T10:00:00Z',
    stale: true,
  },
}
const retellEntry = {
  id: 'retell-1',
  created_at: '2026-12-15T10:30:00Z',
  mode: 'retell',
  retelling: 'The median is the middle value after sorting.',
  stem: 'Retell in your own words the idea of the note "Smoke artifacts".',
  reference: explanation.summary,
  verdict: {
    correct: true,
    error_cause: null,
    feedback: 'You captured the central idea.',
    comparison: {
      title: 'Key ideas',
      items: [
        {
          status: 'correct',
          said: 'median is the middle value',
          expected: 'median is the middle value',
          why: null,
          link: null,
        },
      ],
    },
  },
}
const paperTaskId = 'paper-1'
const paperFileName = 'paper.md'
const paperTitle = 'Attention Paper'
const paperBlocks = [
  {
    id: 'p1-b1',
    pageIndex: 0,
    type: 'text',
    bbox: [0, 0, 10, 10],
    text: 'Linked paper paragraph',
    isTranslatableText: true,
  },
  {
    id: 'p1-b2',
    pageIndex: 0,
    type: 'text',
    bbox: [0, 10, 10, 20],
    text: 'Second paper paragraph',
    isTranslatableText: true,
  },
]
const paperMarkdown = buildPaperMarkdown(paperTitle, paperBlocks)
const state = {
  cheatsheetTrashed: false,
  trashRestores: [],
  deletes: [],
  retranslateRequests: [],
  translations: {
    'p1-b1': '旧的第一段译文',
    'p1-b2': '旧的第二段译文',
  },
}

function json(body, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) }
}

function trashEntries() {
  if (!state.cheatsheetTrashed) return []
  return [
    {
      kind: 'cheatsheet',
      id: sheetSummary.id,
      name: sheetSummary.title,
      deleted_at: '2026-12-15T11:00:00Z',
      expires_at: '2026-12-22T11:00:00Z',
      days_left: 7,
    },
  ]
}

function artifactResponse({ path: pathname, method, request, url }) {
  if (pathname === '/api/html_notes/courses/' && method === 'GET') return json([course])
  if (pathname === '/api/progress/courses' && method === 'GET') return json([])
  if (pathname === '/api/cheatsheets' && method === 'GET') {
    const scopeType = url.searchParams.get('scope_type')
    const scopeId = url.searchParams.get('scope_id')
    if (scopeType !== 'course' || scopeId !== course.id) return json([])
    return json(state.cheatsheetTrashed ? [] : [sheetSummary])
  }
  if (pathname === `/api/cheatsheets/${sheetSummary.id}` && method === 'GET') {
    if (state.cheatsheetTrashed) return json({ detail: 'Cheat sheet not found' }, 404)
    return json({ ...sheetSummary, markdown: sheetMarkdown })
  }
  if (pathname === `/api/cheatsheets/${sheetSummary.id}` && method === 'DELETE') {
    state.cheatsheetTrashed = true
    state.deletes.push({ kind: 'cheatsheet', id: sheetSummary.id })
    return json({ success: true })
  }
  if (pathname === `/api/cheatsheets/${sheetSummary.id}/download` && method === 'GET') {
    if (state.cheatsheetTrashed) return json({ detail: 'Cheat sheet not found' }, 404)
    return {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition':
          'attachment; filename="algorithms-cheat-sheet.md"; filename*=UTF-8\'\'Algorithms%20Cheat%20Sheet.md',
      },
      body: sheetMarkdown,
    }
  }
  if (pathname === '/api/html_notes/trash/' && method === 'GET') return json(trashEntries())
  if (pathname === `/api/html_notes/trash/cheatsheet/${sheetSummary.id}/restore` && method === 'POST') {
    state.cheatsheetTrashed = false
    state.trashRestores.push({ kind: 'cheatsheet', id: sheetSummary.id })
    return json({ success: true })
  }
  if (pathname === `/api/vibe-study/notes/${note.taskId}/explanation` && method === 'GET') {
    return json(explanation)
  }
  if (pathname === `/api/vibe-study/notes/${note.taskId}/retell` && method === 'GET') {
    const mode = url.searchParams.get('mode')
    const entries = mode && mode !== retellEntry.mode ? [] : [retellEntry]
    return json({ task_id: note.taskId, entries })
  }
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
  if (pathname === `/api/paper_reader/task/${paperTaskId}/pdf-manifest` && method === 'GET') {
    return json({})
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/mineru-layout` && method === 'GET') {
    return json({
      pages: [
        {
          pageIndex: 0,
          width: 100,
          height: 100,
          blocks: paperBlocks,
        },
      ],
      source_file: null,
    })
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/lens-workspace`) {
    if (method === 'GET') {
      return json({
        task_id: paperTaskId,
        version: 0,
        workspace: { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } },
        paper_created_at: '',
      })
    }
    if (method === 'PUT') {
      return json({
        task_id: paperTaskId,
        version: 1,
        workspace: { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } },
        paper_created_at: '',
      })
    }
  }
  if (pathname === '/api/settings/model-defaults' && method === 'GET') {
    return workbenchResponse(note, { path: pathname, method, request, url })
  }
  if (pathname === '/api/paper_reader/settings/translation-options') {
    if (method === 'GET' || method === 'PUT') {
      return json({
        translate_tables: true,
        translate_mineru_non_translatable_text: true,
        table_skip_word_threshold: 3,
        force_translate_table_header_edges: true,
      })
    }
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/translations` && method === 'GET') {
    return json({
      task_id: paperTaskId,
      file_name: paperFileName,
      target_language: 'zh-CN',
      translations: state.translations,
    })
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/translations/retranslate` && method === 'POST') {
    const body = request.postDataJSON()
    state.retranslateRequests.push(body)
    assert.equal(body.block.id, 'p1-b1')
    assert.equal(body.block.text, 'Linked paper paragraph')
    state.translations = { ...state.translations, 'p1-b1': '重新翻译的第一段译文' }
    return json({
      task_id: paperTaskId,
      file_name: paperFileName,
      target_language: 'zh-CN',
      translations: { 'p1-b1': '重新翻译的第一段译文' },
    })
  }
  if (pathname === `/api/paper_reader/task/${paperTaskId}/translations` && method === 'DELETE') {
    state.translations = {}
    return json({ success: true })
  }
  if (pathname === '/api/file_parser/tasks/active' && method === 'GET') return json({ tasks: [] })
  if (pathname === '/api/file_parser/tasks/unfinished-folders' && method === 'GET') return json({ folders: [] })
  return null
}

const errors = []
let server
let browser
try {
  const started = await startViteServer({ root, port: PORT })
  server = started.server
  const baseURL = started.baseURL
  try {
    browser = await chromium.launch()
  } catch {
    browser = await chromium.launch({ channel: 'chrome' })
  }
  const context = await browser.newContext({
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
      const response = artifactResponse(input) ?? workbenchResponse(note, input)
      assert(response, 'Unexpected API call: ' + method + ' ' + pathname)
      if (response.body !== undefined && typeof response.body === 'string') {
        await route.fulfill({
          status: response.status ?? 200,
          headers: response.headers,
          body: response.body,
        })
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
    } catch (error) {
      console.error(error)
      errors.push(error)
      await route.abort().catch(console.error)
    }
  })

  const page = await context.newPage()
  page.on('pageerror', console.error)
  const shot = async (name) => {
    await page.waitForTimeout(150)
    await page.screenshot({ path: path.join(outDir, name + '.png') })
    console.log('screenshot: ' + name)
  }

  // Cheat sheet: dialog, Markdown download, delete with Undo.
  await page.goto('/courses')
  await page.getByRole('button', { name: 'Cheat sheet: Algorithms' }).click()
  const cheatDialog = page.getByRole('dialog', { name: 'Cheat sheet: Algorithms' })
  await cheatDialog.getByText('The median is the middle value.').waitFor()
  await shot('01-cheatsheet-dialog')

  const downloadPromise = page.waitForEvent('download')
  await cheatDialog.getByRole('button', { name: 'Download' }).click()
  const download = await downloadPromise
  assert.equal(download.suggestedFilename(), 'Algorithms Cheat Sheet.md')
  const downloadedPath = path.join(outDir, 'cheat-sheet-download.md')
  await download.saveAs(downloadedPath)
  assert.equal(await readFile(downloadedPath, 'utf8'), sheetMarkdown)
  await shot('02-cheatsheet-downloaded')

  await cheatDialog.getByRole('button', { name: 'Delete cheat sheet' }).click()
  await page.getByRole('heading', { name: 'Delete cheat sheet' }).waitFor()
  await shot('03-cheatsheet-delete-confirm')
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await page.getByText('Moved to Trash').waitFor()
  await cheatDialog.getByText('No cheat sheet yet').waitFor()
  await shot('04-cheatsheet-deleted-undo')

  await page.getByRole('button', { name: 'Undo' }).click()
  await cheatDialog.getByText('The median is the middle value.').waitFor()
  assert.equal(state.cheatsheetTrashed, false)
  await shot('05-cheatsheet-restored-undo')

  // Delete again and restore through the Trash dialog.
  await cheatDialog.getByRole('button', { name: 'Delete cheat sheet' }).click()
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await page.getByText('Moved to Trash').waitFor()
  await cheatDialog.getByRole('button', { name: 'Close' }).click()
  await page.goto('/html-notes?note=' + note.taskId + '&panel=vibe')
  await page.locator('.tiptap').waitFor()
  await page.getByRole('button', { name: 'Trash', exact: true }).click()
  await page.getByText(sheetSummary.title).waitFor()
  await shot('06-trash-cheatsheet')
  await page.getByRole('button', { name: 'Restore: ' + sheetSummary.title }).click()
  await page.getByText('Trash is empty').waitFor()
  assert.equal(state.cheatsheetTrashed, false)
  await shot('07-trash-restored')
  await page.getByRole('button', { name: 'Close' }).first().click()
  await page.goto('/courses')
  await page.getByRole('button', { name: 'Cheat sheet: Algorithms' }).click()
  await cheatDialog.getByText('The median is the middle value.').waitFor()
  await shot('08-cheatsheet-restored-from-trash')
  await cheatDialog.getByRole('button', { name: 'Close' }).click()

  // Explanation previous version toggle and retell re-display.
  await page.goto('/html-notes?note=' + note.taskId + '&panel=vibe')
  await page.locator('.tiptap').waitFor()
  await page.getByText(explanation.summary).waitFor()
  await shot('09-explanation-current')
  await page.getByRole('button', { name: 'Previous version' }).click()
  await page.getByText(explanation.previous.summary).waitFor()
  await page.getByText('The note changed after this version was written.').waitFor()
  await shot('10-explanation-previous')
  await page.getByRole('button', { name: 'Current version' }).click()
  await page.getByText(explanation.summary).waitFor()

  await page.getByRole('button', { name: 'Retell', exact: true }).click()
  await page.getByText(retellEntry.retelling).waitFor()
  await page.getByText('Saved on').waitFor()
  await shot('11-retell-redisplay')
  await page.getByRole('button', { name: 'Show the explanation' }).click()
  await page.getByRole('button', { name: 'Retell', exact: true }).click()
  await page.getByText(retellEntry.retelling).waitFor()
  await shot('12-retell-reopened')

  // Paper Reader: retranslate one block and keep the other translation.
  await page.goto('/paper-reader')
  await page.getByText('Linked paper paragraph').first().waitFor()
  await page.getByText('旧的第一段译文').waitFor()
  await page.getByText('旧的第二段译文').waitFor()
  await shot('13-paper-before-retranslate')
  await page.getByRole('button', { name: /Retranslate block p1-b1/ }).click()
  await page.getByText('重新翻译的第一段译文').waitFor()
  await page.getByText('旧的第二段译文').waitFor()
  assert.equal(state.retranslateRequests.length, 1)
  assert.equal(state.retranslateRequests[0].provider, 'smoke')
  assert.equal(state.retranslateRequests[0].model, 'smoke-model')
  assert.equal(state.retranslateRequests[0].file_name, paperFileName)
  assert.equal(state.retranslateRequests[0].block.id, 'p1-b1')
  await shot('14-paper-after-retranslate')

  if (errors.length) throw errors[0]
  console.log('artifact CRUD browser smoke passed')
  await context.close()
} finally {
  await browser?.close()
  await server?.close()
}
