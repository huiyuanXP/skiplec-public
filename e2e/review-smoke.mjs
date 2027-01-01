#!/usr/bin/env node
/**
 * Browser verification for review sessions, stats heatmap, CSV import preview and lesson
 * progress actions. Intercepts the API with fixture state and drives real keyboard and mouse.
 * Set REVIEW_SMOKE_SCREENSHOT_DIR to keep screenshots outside the default coverage folder.
 */
import './isolated-network.mjs'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { startViteServer } from './vite-server.mjs'
import { createNote, workbenchResponse } from './workbench-fixture.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const screenshots = process.env.REVIEW_SMOKE_SCREENSHOT_DIR
  ? path.resolve(process.env.REVIEW_SMOKE_SCREENSHOT_DIR)
  : path.join(root, 'coverage', 'review-smoke')

const courses = [
  { id: 'c1', name: 'Operating systems', sort_order: 0, prerequisite_ids: [], created_at: '2026-01-01T00:00:00+00:00', updated_at: '2026-01-01T00:00:00+00:00' },
  { id: 'c2', name: 'Networks', sort_order: 1, prerequisite_ids: [], created_at: '2026-01-01T00:00:00+00:00', updated_at: '2026-01-01T00:00:00+00:00' },
]

const points = [
  ['p1', 'TLB', 'memory', 'Translation lookaside buffer'],
  ['p2', 'Page table', 'concept', 'Maps virtual pages to frames'],
  ['p3', 'Context switch', 'procedure', 'Saves one process and loads another'],
  ['p4', 'Belady anomaly', 'design', 'More frames can mean more faults'],
]

function reviewCard(id, term, kind, definition, index, isNew = false) {
  return {
    review_id: `review-${index + 1}`,
    card_version: `version-${id}`,
    is_new: isNew,
    point: {
      id,
      term,
      kind,
      definition,
      course_id: null,
      mastery: 50,
      mastery_source: 'computed',
      needs_attention: true,
      review_step: 1,
      next_review_at: '2026-12-17T00:00:00+00:00',
      created_at: '2026-12-01T00:00:00+00:00',
      updated_at: '2026-12-01T00:00:00+00:00',
      version: 'v1',
    },
  }
}

function buildStats() {
  const today = new Date()
  today.setUTCHours(0, 0, 0, 0)
  const counts = new Map()
  const mark = (daysAgo, count) => {
    const day = new Date(today)
    day.setUTCDate(today.getUTCDate() - daysAgo)
    counts.set(day.toISOString().slice(0, 10), count)
  }
  mark(0, 2)
  mark(1, 1)
  mark(2, 1)
  mark(5, 4)
  mark(4, 4)
  const days = []
  for (let index = 364; index >= 0; index -= 1) {
    const day = new Date(today)
    day.setUTCDate(today.getUTCDate() - index)
    const date = day.toISOString().slice(0, 10)
    days.push({ date, count: counts.get(date) ?? 0 })
  }
  return {
    timezone: 'UTC',
    today: today.toISOString().slice(0, 10),
    current_streak: 3,
    longest_streak: 3,
    total_reviews: 12,
    days,
  }
}

function importPlan(onExisting) {
  const update = onExisting === 'update'
  return {
    plan_version: `preview-${onExisting}`,
    course_id: 'c1',
    unknown_courses: [],
    total_rows: 5,
    new_rows: 2,
    update_rows: 0,
    restore_rows: update ? 1 : 0,
    kept_rows: 0,
    trashed_rows: update ? 0 : 1,
    duplicate_rows: 1,
    error_rows: 1,
    rows: [
      { line: 2, term: 'TLB', definition: 'Translation lookaside buffer', tags: 'memory', status: 'new', course: null, kind: null },
      { line: 3, term: 'Page table', definition: 'Maps virtual pages to frames', tags: 'memory', status: 'new', course: null, kind: null },
      { line: 4, term: 'TLB', definition: 'Translation lookaside buffer', tags: 'memory', status: 'duplicate', course: null, kind: null },
      { line: 6, term: 'Belady anomaly', definition: 'More frames can mean more faults', tags: 'memory', status: update ? 'restore' : 'trashed', course: null, kind: null },
    ],
    errors: [{ line: 5, message: 'Definition is empty' }],
  }
}

const baseNote = {
  task_id: 't1',
  title: 'Virtual memory',
  note_digest: 'digest-1',
  opened: true,
  furthest_fraction: 0.6,
  summary: { completion: 0.5, status: 'in_progress', to_verify: false, total: 1, done: 0, started: 1, to_verify_count: 0 },
  chapters: [
    {
      index: 0,
      title: 'Paging',
      read_fraction: 0.6,
      read_status: 'in_progress',
      completion: 0.45,
      status: 'in_progress',
      to_verify: false,
      mastery_score: 0.4,
      quiz_score: null,
      due_count: 1,
      at_risk_count: 0,
      manual_complete: false,
      points: [
        {
          id: 'p1',
          term: 'TLB',
          kind: 'memory',
          mastery: 40,
          effective_mastery: 40,
          verified: true,
          mastery_source: 'computed',
          review: 'due',
          next_review_at: '2026-12-17T00:00:00+00:00',
        },
      ],
    },
  ],
  due_count: 1,
  at_risk_count: 0,
  review_queue: [],
}

let noteProgress = structuredClone(baseNote)

async function run(browser, baseURL) {
  const note = createNote('review')
  const definition = [
    'A translation lookaside buffer caches recent translations from virtual pages to physical frames.',
    'A hit lets the processor use a cached frame number and permission bits without walking the page table.',
    'On a miss the processor consults the page table and can fill the cache with a new translation.',
    'A miss alone does not mean a page fault. The page can already be present in memory.',
  ].join('\n')
  const example = 'A cached translation avoids a page table walk.'
  const errors = []
  const graded = []
  const importRequests = []
  const progressRequests = []
  let reviewLoads = 0
  let reviewTimeZone

  const context = await browser.newContext({
    baseURL,
    viewport: { width: 1440, height: 1000 },
    locale: 'en-US',
    serviceWorkers: 'block',
  })
  context.setDefaultTimeout(15_000)
  context.on('weberror', (event) => errors.push(event.error()))

  await context.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const pathname = url.pathname
    const method = request.method()
    try {
      if (url.origin !== baseURL) throw new Error('Unexpected external request to ' + url.origin)
      if (!pathname.startsWith('/api/')) return await route.continue()

      let response = null
      if (method === 'GET' && pathname === '/api/html_notes/courses/') response = { json: courses }
      else if (method === 'GET' && pathname === '/api/knowledge/points') {
        const items = importRequests.some(({ commit }) => commit === 'true')
          ? points.slice(0, 2).map(([id, term, kind, definition], index) => ({
              ...reviewCard(id, term, kind, definition, index).point,
              definition_excerpt: definition,
              last_answered_at: null,
            }))
          : []
        response = { json: { items, total: items.length, limit: 25, offset: 0 } }
      } else if (method === 'GET' && pathname === '/api/knowledge/points/p1') {
        response = { json: {
          ...reviewCard(...points[0], 0).point,
          definition,
          source_task_id: note.taskId,
          answers: [],
          answers_truncated: false,
          explanation: null,
          explanation_unavailable: false,
          explaining: false,
          changes: [],
        } }
      } else if (method === 'GET' && pathname === '/api/knowledge-map/points/p1/notes') {
        response = { json: {
          notes: [{
            task_id: note.taskId, title: note.title, is_source: true, count: 1,
            sections: [{ section_id: 'paging', title: 'Paging', count: 1 }],
          }],
          truncated: false,
          index_building: false,
        } }
      } else if (method === 'GET' && pathname === '/api/vibe-study/points/p1/tree') {
        response = { json: {
          point_id: 'p1',
          version: 1,
          nodes: [{
            id: 'tlb', parent_id: null, anchor_text: 'TLB', answer: example,
            model: 'smoke', diagram: null, created_at: '2026-01-01T00:00:00Z',
          }],
        } }
      } else if (method === 'GET' && pathname === '/api/knowledge/reviews/due') {
        reviewLoads += 1
        reviewTimeZone = url.searchParams.get('tz')
        assert.ok(reviewTimeZone, 'Due cards carry the review timezone')
        response = {
          json: {
            items: points.map(([id, term, kind, definition], index) =>
              reviewCard(id, term, kind, definition, index, index < 2),
            ),
            course_id: null,
            limit: 50,
          },
        }
      } else if (method === 'GET' && pathname === '/api/knowledge/reviews/stats') {
        response = { json: buildStats() }
      } else if (method === 'POST' && /^\/api\/knowledge\/reviews\/[^/]+\/grade$/.test(pathname)) {
        const reviewId = decodeURIComponent(pathname.split('/').at(-2))
        const body = request.postDataJSON()
        const card = points.findIndex(([id]) => id === body.point_id)
        assert.notEqual(card, -1, 'Grade must name a fixture point')
        graded.push({ reviewId, ...body })
        response = {
          json: {
            review_id: reviewId,
            point: {},
            review: {
              id: reviewId,
              point_id: body.point_id,
              grade: body.grade,
              review_step: 1,
              reviewed_at: '2026-12-17T00:00:00+00:00',
              next_review_at: '2026-12-20T00:00:00+00:00',
            },
            created: true,
          },
        }
      } else if (method === 'POST' && pathname === '/api/knowledge/import') {
        const body = request.postDataBuffer()?.toString('utf8') ?? ''
        const commit = /name="commit"\r?\n\r?\n(true|false)/.exec(body)?.[1]
        assert.ok(commit === 'true' || commit === 'false', 'Import request carries the commit flag')
        assert.match(body, /name="course_id"\r?\n\r?\nc1/)
        assert.match(body, /filename="cards\.csv"/)
        const onExisting = /name="on_existing"\r?\n\r?\n(keep|update)/.exec(body)?.[1]
        const importId = /name="import_id"\r?\n\r?\n([^\r\n]{1,64})\r?\n/.exec(body)?.[1]
        assert.ok(onExisting && importId, 'Import request carries the mode and the import id')
        if (commit === 'true') {
          const planVersion = /name="plan_version"\r?\n\r?\n([^\r\n]+)/.exec(body)?.[1]
          assert.equal(planVersion, importPlan(onExisting).plan_version, 'Confirming uses the previewed plan')
        }
        importRequests.push({ commit, onExisting, importId })
        response =
          commit === 'true'
            ? { json: { plan: importPlan(onExisting), created: 2, updated: 0, imported: 2 } }
            : { json: { plan: importPlan(onExisting), created: 0, updated: 0, imported: 0 } }
      } else if (method === 'GET' && pathname === '/api/progress/notes/t1') {
        response = { json: noteProgress }
      } else if (method === 'PUT' && pathname === '/api/progress/notes/t1/chapters/0/completion') {
        const body = request.postDataJSON()
        assert.equal(body.note_digest, baseNote.note_digest, 'Chapter completion carries the note digest')
        progressRequests.push({ kind: 'chapter', ...body })
        noteProgress = {
          ...structuredClone(baseNote),
          summary: { ...baseNote.summary, completion: 1, status: 'done', done: 1 },
          chapters: [{ ...baseNote.chapters[0], manual_complete: true, completion: 1, status: 'done' }],
        }
        response = { json: noteProgress }
      } else if (method === 'POST' && pathname === '/api/progress/notes/t1/reading/reset') {
        progressRequests.push({ kind: 'reset' })
        noteProgress = {
          ...structuredClone(baseNote),
          furthest_fraction: 0,
          summary: { ...baseNote.summary, completion: 0, status: 'unread', done: 0, started: 0 },
          chapters: [
            {
              ...baseNote.chapters[0],
              read_fraction: 0,
              read_status: 'unread',
              completion: 0,
              status: 'unread',
              manual_complete: false,
            },
          ],
        }
        response = { json: noteProgress }
      }
      response ??= workbenchResponse(note, { path: pathname, method, request, url })
      assert(response, 'Unexpected API call: ' + method + ' ' + pathname)
      await route.fulfill(response)
    } catch (error) {
      errors.push(error)
      await route.abort().catch(console.error)
    }
  })

  try {
    const page = await context.newPage()

    // Review session: real Space/Enter reveal and 1-4 grading, then heatmap and summary.
    await page.goto('/review')
    await page.getByRole('heading', { name: 'TLB', exact: true }).waitFor()
    await page.getByText('New card', { exact: true }).waitFor()
    await page.getByText('New 2 · Review 2').waitFor()
    const progress = page.getByRole('progressbar', { name: 'Review progress' })
    assert.equal(await progress.getAttribute('aria-valuemax'), String(points.length))
    assert.equal(await page.locator('text=Translation lookaside buffer').count(), 0, 'Answer stays hidden before reveal')

    const stats = buildStats()
    const heatmap = page.getByRole('figure', { name: 'Daily reviews over the last year' })
    await heatmap.waitFor()
    const table = heatmap.getByRole('table', { name: 'Daily reviews over the last year' })
    assert.equal(await table.locator('tbody tr').count(), 365, 'Heatmap exposes all 365 local days')
    assert.equal(await table.locator('tbody tr').last().locator('td').first().textContent(), stats.today)
    assert.equal(await table.locator('tbody tr').last().locator('td').nth(1).textContent(), '2')
    await page.getByText('3 days').first().waitFor()

    const keys = ['Space', 'Enter', 'Space', 'Enter']
    for (let index = 0; index < points.length; index += 1) {
      const [id, term, , definition] = points[index]
      await page.getByRole('heading', { name: term, exact: true }).waitFor()
      assert.equal(await progress.getAttribute('aria-valuenow'), String(index + 1))
      await page.keyboard.press(keys[index])
      await page.getByText(definition, { exact: true }).waitFor()
      if (index === 0) await page.screenshot({ path: path.join(screenshots, 'review-card-answer.png'), fullPage: true })
      await page.keyboard.press(String(index + 1))
      if (index + 1 < points.length) {
        await page.getByRole('heading', { name: points[index + 1][1], exact: true }).waitFor()
        if (index === 1) {
          await page.getByText('New 0 · Review 2').waitFor()
          assert.equal(await page.getByText('New card', { exact: true }).count(), 0)
        }
      } else {
        await page.getByRole('status').waitFor()
      }
      assert.equal(graded.length, index + 1, `Grade ${index + 1} posted`)
      assert.deepEqual(graded[index], {
        reviewId: `review-${index + 1}`,
        point_id: id,
        grade: ['again', 'hard', 'good', 'easy'][index],
        card_version: `version-${id}`,
        tz: reviewTimeZone,
      })
    }

    const summary = page.getByRole('status')
    await summary.waitFor()
    await summary.getByText('You reviewed 4 cards.').waitFor()
    const distribution = summary.getByLabel('Grade distribution')
    for (const [label, expected] of [['Again', '1'], ['Hard', '1'], ['Good', '1'], ['Easy', '1']]) {
      assert.equal(await distribution.getByText(label, { exact: true }).locator('..').locator('dd').textContent(), expected)
    }
    assert.equal(reviewLoads, 1, 'One due-card load drives the session')
    await page.screenshot({ path: path.join(screenshots, 'review-session-summary.png'), fullPage: true })
    await page.goto('/review')
    await page.getByRole('figure', { name: 'Daily reviews over the last year' }).waitFor()
    await page.screenshot({ path: path.join(screenshots, 'review-stats-heatmap.png'), fullPage: true })

    const desktop = page.viewportSize()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.reload()
    await heatmap.waitFor()
    const today = heatmap.getByTitle(`${stats.today}: 2 reviews`, { exact: true })
    assert.ok(await today.evaluate((cell) => {
      const rect = cell.getBoundingClientRect()
      return rect.left >= 0 && rect.right <= document.documentElement.clientWidth
    }), 'The most recent heatmap day starts in view')
    await page.getByRole('button', { name: 'Show answer' }).click()
    const grades = page.getByRole('group', { name: 'Grade this card' })
    await grades.waitFor()
    const positions = await grades.getByRole('button').evaluateAll((buttons) => buttons.map((b) => b.offsetTop))
    assert.equal(positions.length, 4)
    assert.ok(positions[0] === positions[1] && positions[1] < positions[2] && positions[2] === positions[3])
    assert.ok(await page.locator('main').evaluate((main) => main.scrollWidth <= main.clientWidth), 'Cards fit at 390px')
    await page.setViewportSize(desktop)

    // CSV import: preview rows and errors, then confirm the same file.
    await page.goto('/knowledge')
    await page.getByRole('heading', { name: 'No knowledge points yet' }).waitFor()
    assert.equal(await page.getByRole('link', { name: 'Review due cards' }).count(), 0)
    assert.equal(await page.getByRole('link', { name: 'Review history' }).getAttribute('href'), '/review')
    await page.getByRole('button', { name: 'Import CSV' }).click()
    const dialog = page.getByRole('dialog', { name: 'Import cards' })
    await dialog.waitFor()
    await dialog.getByLabel('Card file').setInputFiles({
      name: 'cards.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('term,definition,tags\nTLB,Translation lookaside buffer,memory\n'),
    })
    const course = dialog.getByLabel('Course')
    await course.locator('option', { hasText: 'Operating systems' }).waitFor({ state: 'attached' })
    assert.deepEqual(
      await course.locator('option').allTextContents(),
      ['Use the courses in the file', 'Operating systems', 'Networks'],
    )
    assert.equal(await course.inputValue(), '', 'The file courses are the default target')
    await course.selectOption('c1')
    await dialog.getByRole('button', { name: 'Preview' }).click()
    const preview = dialog.getByRole('table', { name: 'Import preview rows' })
    await preview.waitFor()
    await dialog.getByText('Total rows: 5').waitFor()
    await dialog.getByText('New: 2').waitFor()
    await dialog.getByText('With errors: 1').waitFor()
    await dialog.getByText('Line 5: Definition is empty').waitFor()
    assert.equal(await preview.locator('tbody tr').count(), 4)
    await preview.getByText('In Trash, skipped').waitFor()
    await page.screenshot({ path: path.join(screenshots, 'import-preview.png'), fullPage: true })
    await dialog.getByRole('button', { name: 'Update from file' }).click()
    await preview.getByText('Restores from Trash and updates').waitFor()
    await dialog.getByRole('button', { name: 'Import 3 cards' }).waitFor()
    await dialog.getByRole('button', { name: 'Keep existing content' }).click()
    await preview.getByText('In Trash, skipped').waitFor()
    await page.setViewportSize({ width: 390, height: 844 })
    assert.ok(await dialog.evaluate((element) => [element, ...element.querySelectorAll('*')].every((node) => {
      const rect = node.getBoundingClientRect()
      return node.closest('table') || (rect.left >= 0 && rect.right <= document.documentElement.clientWidth)
    })), 'Import dialog fits at 390px')
    assert.ok(await preview.evaluate((table) => table.scrollWidth <= table.parentElement.clientWidth), 'Every preview column is visible at 390px')
    await page.screenshot({ path: path.join(screenshots, 'import-preview-390.png'), fullPage: true })
    await page.setViewportSize(desktop)
    await dialog.getByRole('button', { name: 'Import 2 cards' }).click()
    await dialog.getByRole('status').getByText('Imported 2 cards: 2 created, 0 updated.').waitFor()
    assert.deepEqual(
      importRequests.map(({ commit, onExisting }) => `${commit} ${onExisting}`),
      ['false keep', 'false update', 'false keep', 'true keep'],
    )
    assert.equal(importRequests[3].importId, importRequests[2].importId, 'Confirming keeps the previewed import id')
    await page.screenshot({ path: path.join(screenshots, 'import-complete.png'), fullPage: true })
    await dialog.getByRole('button', { name: 'Done' }).click()
    await page.getByRole('progressbar', { name: 'Mastery: TLB' }).waitFor()
    await page.getByRole('link', { name: 'Review due cards' }).waitFor()

    note.content = `# ${note.title}\n\n## Paging\n\nTLB\n`
    const term = page.getByRole('button', { name: 'TLB', exact: true })
    await term.click()
    await page.waitForURL('/knowledge?point=p1')
    const full = page.getByText(definition, { exact: true })
    await full.waitFor()
    assert.ok(await full.evaluate((el) => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth),
      'The entire definition fits in its paragraph')
    const source = page.getByRole('listitem').filter({ hasText: 'Added from this note' })
    const noteLink = `/html-notes?note=${note.taskId}`
    assert.equal(await source.getByRole('link', { name: note.title }).getAttribute('href'), noteLink)
    assert.equal(await source.getByRole('link', { name: 'Paging' }).getAttribute('href'), noteLink + '&sec=paging')
    await page.screenshot({ path: path.join(screenshots, 'knowledge-detail.png'), fullPage: true })
    await page.goBack()
    await page.waitForURL('/knowledge')
    await page.getByRole('button', { name: 'TLB', exact: true, expanded: false }).waitFor()
    await full.waitFor({ state: 'hidden' })
    await term.click()
    await page.getByRole('button', { name: 'Vibe Study', exact: true }).click()
    await page.waitForURL(noteLink + '&panel=vibe')
    await page.getByRole('tab', { name: 'Deep dive', selected: true }).waitFor()
    const branch = page.getByRole('tabpanel')
    await branch.getByRole('button', { name: 'TLB', pressed: true }).waitFor()
    await branch.getByText(example).waitFor()
    await page.screenshot({ path: path.join(screenshots, 'knowledge-vibe.png'), fullPage: true })

    // Lesson progress: manual chapter mark and confirmed reading reset.
    await page.goto('/courses/c1/lessons/t1')
    await page.getByRole('heading', { name: 'Virtual memory' }).waitFor()
    await page.screenshot({ path: path.join(screenshots, 'lesson-progress-before.png'), fullPage: true })
    await page.getByRole('button', { name: 'Mark chapter complete: Paging' }).click()
    const chapter = page.getByRole('region', { name: 'Paging' })
    await page.locator('section[aria-label="Paging"][data-manual-complete="true"]').waitFor()
    await chapter.getByText('Completed manually').waitFor()
    await page.getByRole('button', { name: 'Reset reading progress' }).click()
    const resetDialog = page.getByRole('dialog', { name: 'Reset reading progress?' })
    await resetDialog.waitFor()
    await page.screenshot({ path: path.join(screenshots, 'progress-reset-dialog.png'), fullPage: true })
    await resetDialog.getByRole('button', { name: 'Reset progress' }).click()
    await resetDialog.waitFor({ state: 'detached' })
    await chapter.getByText('Read 0%').waitFor()
    assert.equal(await chapter.getAttribute('data-manual-complete'), 'false')
    assert.deepEqual(progressRequests, [
      { kind: 'chapter', complete: true, note_digest: baseNote.note_digest, chapter_count: baseNote.chapters.length },
      { kind: 'reset' },
    ])
    await page.screenshot({ path: path.join(screenshots, 'lesson-progress-after.png'), fullPage: true })

    if (errors.length) throw errors[0]
  } finally {
    await context.close()
  }
}

let server
let browser
try {
  await mkdir(screenshots, { recursive: true })
  const started = await startViteServer({
    root,
    port: process.env.REVIEW_SMOKE_VITE_PORT ? Number(process.env.REVIEW_SMOKE_VITE_PORT) : 0,
  })
  server = started.server
  try {
    browser = await chromium.launch()
  } catch {
    browser = await chromium.launch({ channel: 'chrome' })
  }
  await run(browser, started.baseURL)
  console.log('Review smoke passed. Screenshots: ' + screenshots)
} finally {
  await browser?.close()
  await server?.close()
}
