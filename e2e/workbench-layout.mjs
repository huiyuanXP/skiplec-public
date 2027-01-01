import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { PDFDocument } from 'pdf-lib'
import { workbenchResponse } from './workbench-fixture.mjs'
import { drag, expect, stableBox, wheelAndClick } from './workbench-wait.mjs'

const pdfBytes = readFileSync(
  fileURLToPath(new URL('../backend/tests/fixtures/sample-slides.pdf', import.meta.url)),
)

let sixPagePdfPromise
function sixPagePdfBytes() {
  // The fixture's four-page PDF plus two blank pages is the six-page replacement file.
  sixPagePdfPromise ??= (async () => {
    const document = await PDFDocument.load(pdfBytes)
    document.addPage()
    document.addPage()
    return Buffer.from(await document.save())
  })()
  return sixPagePdfPromise
}

const SLIDE_IMAGE = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"></svg>'

export function byteResponse(buffer, request, contentType) {
  const method = request.method()
  const headers = { 'Accept-Ranges': 'bytes', 'Content-Type': contentType }
  const range = request.headers()['range']
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range)
    if (!match) return { status: 416, headers: { ...headers, 'Content-Range': `bytes */${buffer.length}` } }
    const start = Number(match[1])
    const end = match[2] ? Math.min(Number(match[2]), buffer.length - 1) : buffer.length - 1
    headers['Content-Range'] = `bytes ${start}-${end}/${buffer.length}`
    headers['Content-Length'] = String(end - start + 1)
    return {
      status: 206,
      headers,
      body: method === 'HEAD' ? undefined : buffer.subarray(start, end + 1),
    }
  }
  headers['Content-Length'] = String(buffer.length)
  return { status: 200, headers, body: method === 'HEAD' ? undefined : buffer }
}

const NOT_PDF = 'layout-no-pdf'
const PDF_NOTES = ['layout-pdf-a', 'layout-pdf-b']
const NOTES = {
  'layout-pdf-a': { title: 'Layout PDF A', file: 'layout-pdf-a.md' },
  [NOT_PDF]: { title: 'Layout No PDF', file: 'layout-no-pdf.md' },
  'layout-pdf-b': { title: 'Layout PDF B', file: 'layout-pdf-b.md' },
  'layout-pdf-pair': { title: 'Layout PDF Pair', file: 'layout-pdf-pair.md' },
  'layout-pdf-replaced': { title: 'Layout PDF Replaced', file: 'layout-pdf-replaced.md' },
}
const noteContent = (taskId) => {
  const intro = `# ${NOTES[taskId].title}\n\nA study note used to check the workbench layout.`
  if (taskId === 'layout-pdf-a') {
    return intro + '\n\nSee <span data-citation="" data-hash="hashA" data-page="3" data-label="p.3"></span>.'
  }
  if (taskId === 'layout-pdf-b') {
    return intro + '\n\nIntroduction.'.repeat(12) + '\n\n## Results' + '\n\nDiscussion.'.repeat(30)
  }
  if (taskId === 'layout-pdf-pair') {
    return (
      intro +
      '\n\nSee <span data-citation="" data-hash="hashB" data-page="1" data-label="p.1"></span>' +
      ' and <span data-citation="" data-hash="hashA" data-page="3" data-label="p.3"></span>.'
    )
  }
  if (taskId === 'layout-pdf-replaced') {
    return intro + '\n\nSee <span data-citation="" data-hash="oldHash" data-page="3" data-label="p.3"></span>.'
  }
  return intro
}
export const PDF_MANIFEST = { hashA: { original_name: 'lecture.pdf', hash_name: 'placeholder.pdf', pages: 4 } }
const PAIR_MANIFEST = {
  hashA: { original_name: 'a.pdf', hash_name: 'pair-a.pdf', pages: 4 },
  hashB: { original_name: 'b.pdf', hash_name: 'pair-b.pdf', pages: 6 },
}
const REPLACED_MANIFEST = {
  oldHash: { original_name: 'old.pdf', hash_name: 'replaced-old.pdf', pages: 4 },
}
const REPLACED_MANIFEST_AFTER = {
  newHash: { original_name: 'new.pdf', hash_name: 'replaced-new.pdf', pages: 6, aliases: ['oldHash'] },
}
let replacedPdfManifest = REPLACED_MANIFEST

async function checkShortNotesAndChat(page, storedLayout) {
  const notes = page.locator('[data-slot="top"] [data-panel="notes"]')
  const resize = page.getByRole('separator', { name: 'Resize top panel' })
  await page.locator('[data-panel-icon="notes"]').press('Alt+Shift+KeyT')
  await expect(notes, 'Notes moved to top').toBeVisible()
  await drag(page, resize, { dx: 0, dy: 120 - (await stableBox(notes)).height })
  const notesHeight = async () => (await notes.boundingBox())?.height
  await expect.poll(notesHeight, 'Notes at minimum height').toBe(120)
  await page.reload()
  await page.locator('.tiptap').waitFor()
  await expect.poll(notesHeight, 'Notes height restored').toBe(120)

  const target = notes.getByRole('button', { name: NOTES[NOT_PDF].title, exact: true })
  await wheelAndClick(page, notes, target, 'Note', 8)
  await page.waitForFunction(
    (taskId) => new URLSearchParams(location.search).get('note') === taskId,
    NOT_PDF,
  )
  await expect(page.locator('.tiptap h1'), 'Note body switches').toHaveText(NOTES[NOT_PDF].title)

  const chat = page.locator('[data-slot="top"] [data-panel="chat"]')
  await page.locator('[data-panel-icon="chat"]').press('Alt+Shift+KeyT')
  await expect(chat, 'Chat moved to top').toBeVisible()
  await expect.poll(async () => (await chat.boundingBox())?.height, 'Chat at top height').toBe(120)
  const input = chat.locator('#chat-input')
  await wheelAndClick(page, chat, input, 'Chat input', 8)
  await page.keyboard.type('Short chat works')
  await expect(input, 'Typed in short Chat').toHaveValue('Short chat works')

  await page.getByRole('button', { name: 'Reset layout' }).click()
  await expect.poll(async () => (await storedLayout())?.slots.top.collapsed, 'Layout reset').toBe(true)
}

const LEFT_SPLIT = {
  version: 1,
  slots: {
    left: {
      panels: ['notes', 'pdf', 'video'],
      view: { kind: 'split', panels: ['notes', 'pdf'], ratio: 0.3 },
      collapsed: false,
      size: 480,
    },
    right: { panels: ['vibe', 'chat'], view: { kind: 'one', panel: 'vibe' }, collapsed: false, size: 400 },
    top: { panels: ['map'], view: { kind: 'one', panel: 'map' }, collapsed: true, size: 240 },
  },
}

const RIGHT_SPLIT = {
  version: 1,
  slots: {
    left: { panels: ['notes', 'video'], view: { kind: 'one', panel: 'notes' }, collapsed: false, size: 300 },
    right: {
      panels: ['pdf', 'vibe', 'chat'],
      view: { kind: 'split', panels: ['pdf', 'vibe'], ratio: 0.35 },
      collapsed: false,
      size: 520,
    },
    top: { panels: ['map'], view: { kind: 'one', panel: 'map' }, collapsed: true, size: 240 },
  },
}

const TOP_SPLIT = {
  version: 1,
  slots: {
    left: { panels: ['notes', 'video'], view: { kind: 'one', panel: 'notes' }, collapsed: false, size: 300 },
    right: { panels: ['vibe', 'chat'], view: { kind: 'one', panel: 'vibe' }, collapsed: false, size: 400 },
    top: {
      panels: ['pdf', 'map'],
      view: { kind: 'split', panels: ['pdf', 'map'], ratio: 0.35 },
      collapsed: false,
      size: 300,
    },
  },
}

export function layoutFixture(api, note) {
  note.taskId = 'layout-pdf-a'
  note.fileName = 'layout-pdf-a.md'

  const emptyMap = (taskId) => ({
    task_id: taskId,
    title: NOTES[taskId].title,
    course_id: null,
    sections: [{ id: 'intro', title: 'Intro', level: 2, parent_id: null }],
    points: [
      {
        id: 'p1',
        term: 'Intro point',
        kind: 'concept',
        mastery: 0,
        needs_attention: false,
        definition: 'The point introduced in the opening section.',
        definition_source: 'user',
        source_url: null,
        // B's prerequisite selects a node in place, so the click exercises setNode.
        ...(taskId === 'layout-pdf-b'
          ? { in_note: false, occurrences: [], status: 'unmet' }
          : { in_note: true, occurrences: [{ task_id: taskId, section_id: 'intro', count: 1 }], status: 'new' }),
        learned_in: null,
      },
    ],
    suggestions: [],
    suggestions_enabled: true,
    edges: [],
    earlier_truncated: false,
  })

  api(async ({ method, path, request, url }) => {
    if (method === 'GET' && path === '/api/search') {
      const query = url.searchParams.get('q') ?? ''
      const needle = query.toLowerCase()
      const items = Object.entries(NOTES)
        .filter(([, meta]) => needle && meta.title.toLowerCase().includes(needle))
        .map(([taskId, meta]) => ({
          type: 'note',
          id: `${taskId}/${meta.file}`,
          title: meta.title,
          snippet: meta.title,
          task_id: taskId,
          file_name: meta.file,
          note_type: 'markdown',
        }))
      const groups = ['note', 'folder', 'knowledge', 'conversation', 'paper', 'course']
      return {
        json: {
          query,
          limit: 20,
          groups: groups.map((type) => ({
            type,
            status: 'ok',
            items: type === 'note' ? items : [],
            next_cursor: null,
          })),
        },
      }
    }
    if (method === 'GET' && path === '/api/html_notes/list') {
      return {
        json: Object.entries(NOTES).map(([taskId, meta], index) => ({
          task_id: taskId,
          file_name: meta.file,
          display_name: meta.title,
          note_type: 'markdown',
          size: 120,
          mtime: 1735689600 + index,
          folder_id: null,
          course_id: null,
        })),
      }
    }
    const noteApi = /^\/api\/(?:quiz|progress)\/notes\/([^/]+)(?:\/reading)?$/.exec(path)
    if (noteApi && NOTES[noteApi[1]]) {
      const taskId = noteApi[1]
      const note = { taskId, title: NOTES[taskId].title, content: noteContent(taskId) }
      return workbenchResponse(note, { method, path, request })
    }
    const taskMatch = /^\/api\/html_notes\/task\/([^/]+)(\/.*)?$/.exec(path)
    if (taskMatch && NOTES[taskMatch[1]]) {
      const taskId = taskMatch[1]
      const suffix = taskMatch[2] ?? ''
      const content = noteContent(taskId)
      if (method === 'GET' && suffix === '/content') {
        return {
          json: {
            task_id: taskId,
            format: 'markdown',
            content,
            version: 1,
            updated_at: null,
          },
        }
      }
      if (method === 'GET' && suffix.startsWith('/markdown/')) {
        return { contentType: 'text/markdown', body: content }
      }
      if (method === 'GET' && suffix === '/pdf-manifest') {
        if (taskId === 'layout-pdf-pair') return { json: PAIR_MANIFEST }
        if (taskId === 'layout-pdf-replaced') return { json: replacedPdfManifest }
        return { json: PDF_NOTES.includes(taskId) ? PDF_MANIFEST : {} }
      }
      if (method === 'GET' && suffix === '/video-manifest') return { json: { videos: [] } }
      if (method === 'GET' && suffix === '/mineru-layout') return { json: { pages: [], source_file: null } }
      if (method === 'GET' && suffix === '/highlights') return { json: { highlights: [] } }
      if (method === 'GET' && suffix === '/translations') return { json: { translations: [] } }
      if (
        method === 'GET' &&
        (suffix === '/file/slides_img/all_pages.json' || suffix === '/file/frames/all_pages.json')
      ) {
        return { json: {} }
      }
      if (method === 'GET' && suffix.startsWith('/file/slides_img/') && suffix.endsWith('.png')) {
        return { contentType: 'image/svg+xml', body: SLIDE_IMAGE }
      }
      // A remembered reading position can request its hash before the fresh manifest arrives.
      if (suffix === '/file/placeholder.pdf' || suffix === '/file/hashA.pdf' || suffix === '/file/pair-a.pdf') {
        return byteResponse(pdfBytes, request, 'application/pdf')
      }
      if (suffix === '/file/pair-b.pdf' || suffix === '/file/replaced-new.pdf') {
        return byteResponse(await sixPagePdfBytes(), request, 'application/pdf')
      }
      if (suffix === '/file/replaced-old.pdf') {
        return { status: 404, json: { detail: 'Not found' } }
      }
    }
    if (method === 'GET' && /^\/api\/notes\/[^/]+\/source-change$/.test(path)) {
      return { json: { changed: false, kinds: [], changed_at: null } }
    }
    if (method === 'POST' && path === '/api/knowledge/match') return { json: { point_count: 0, matches: [] } }
    if (method === 'GET' && path === '/api/knowledge-map/relation-suggestions') {
      return { json: { suggestions: [], running_task_id: null } }
    }
    const mapMatch = /^\/api\/knowledge-map\/notes\/([^/]+)$/.exec(path)
    if (method === 'GET' && mapMatch && NOTES[mapMatch[1]]) return { json: emptyMap(mapMatch[1]) }
    const vibeMatch = /^\/api\/vibe-study\/notes\/([^/]+)\/(tree|explanation)$/.exec(path)
    if (vibeMatch && NOTES[vibeMatch[1]]) {
      if (vibeMatch[2] === 'tree') {
        return { json: { task_id: vibeMatch[1], nodes: [], version: 0 } }
      }
      return { status: 404, json: { detail: 'No explanation stored for this note' } }
    }
    return null
  })
}

export default async function layout({ page, api, note, checkpoint, open, reload }) {
  layoutFixture(api, note)
  replacedPdfManifest = REPLACED_MANIFEST

  async function waitPanels(slot, expected) {
    await page.waitForFunction(
      ({ slot, expected }) => {
        const root = document.querySelector(`[data-slot="${slot}"]`)
        const panels = root
          ? Array.from(root.querySelectorAll('[data-panel]:not([hidden])')).map((el) => el.getAttribute('data-panel'))
          : []
        return JSON.stringify(panels) === JSON.stringify(expected)
      },
      { slot, expected },
    )
  }

  async function writeLayout(raw) {
    await page.evaluate((value) => localStorage.setItem('skiplec.workbench.layout', JSON.stringify(value)), raw)
  }

  async function seed(raw) {
    await writeLayout(raw)
    await reload(page)
    await page.locator('.tiptap').waitFor()
  }

  async function storedLayout() {
    return page.evaluate(() => JSON.parse(localStorage.getItem('skiplec.workbench.layout') || 'null'))
  }

  async function selectFromList(taskId) {
    await page.locator(`[data-panel="notes"]:not([hidden])`).getByText(NOTES[taskId].title, { exact: true }).click()
    await page.waitForFunction(
      (taskId) => new URLSearchParams(location.search).get('note') === taskId,
      taskId,
    )
  }

  async function quickSwitch(taskId) {
    await page.keyboard.press('Control+k')
    const dialog = page.getByRole('dialog', { name: 'Quick switcher' })
    await dialog.waitFor()
    await dialog.getByRole('combobox', { name: 'Quick switcher' }).fill(NOTES[taskId].title)
    await dialog.getByRole('option', { name: new RegExp(NOTES[taskId].title) }).first().click()
    await page.waitForFunction(
      (taskId) => new URLSearchParams(location.search).get('note') === taskId,
      taskId,
    )
  }

  const pdfOnly = (slot) => {
    const saved = structuredClone(slot === 'right' ? RIGHT_SPLIT : TOP_SPLIT)
    saved.slots[slot].view = { kind: 'one', panel: 'pdf' }
    return saved
  }

  // Chromium defers new evaluations during navigation. Start observing the old document first.
  async function duringReload(change, action) {
    const saved = page.evaluate(async (change) => {
      const ready = () => {
        if (change === 'note') return new URLSearchParams(location.search).get('note') === 'layout-pdf-a'
        if (change === 'scroll') {
          return JSON.parse(sessionStorage.getItem('skiplec:note-reading-position:layout-pdf-b'))?.headingId === 'results'
        }
        return JSON.parse(localStorage.getItem('skiplec.workbench.layout')).slots.right.view.panel === 'pdf'
      }
      while (!ready()) await new Promise(requestAnimationFrame)
    }, change)
    await page.route('**/html-notes?**', async (route) => {
      await action()
      await saved
      await route.continue()
    }, { times: 1 })
    await reload(page)
  }

  // The entry remembers Vibe even after a different layout was saved in another tab.
  const vibeLink = '/html-notes?note=layout-pdf-b&panel=vibe'
  await page.goto(vibeLink)
  await waitPanels('right', ['vibe'])
  await page.waitForFunction(
    () =>
      history.state?.usr?.noteLinkAppliedTask === 'layout-pdf-b' &&
      new URLSearchParams(location.search).get('sec') === 'layout-pdf-b',
  )
  await writeLayout(pdfOnly('right'))
  assert.equal(new URL(page.url()).searchParams.get('panel'), 'vibe')
  await page.locator('.tiptap p').first().hover()
  await duringReload('scroll', () => page.mouse.wheel(0, 1200))
  await expect(page.locator('.tiptap h1')).toHaveText(NOTES['layout-pdf-b'].title)
  await page.waitForFunction(() => history.state?.usr?.noteLinkAppliedTask === 'layout-pdf-b')
  const pdfView = { kind: 'one', panel: 'pdf' }
  assert.deepEqual((await storedLayout()).slots.right.view, pdfView, 'scroll during reload keeps the saved PDF')
  await waitPanels('right', ['pdf'])

  await page.locator('[data-panel-icon="vibe"]').click()
  await waitPanels('right', ['vibe'])
  assert.deepEqual((await storedLayout()).slots.right.view, { kind: 'one', panel: 'vibe' })
  const pdfIcon = await stableBox(page.locator('[data-panel-icon="pdf"]'))
  await duringReload('pdf', () => page.mouse.click(pdfIcon.x + pdfIcon.width / 2, pdfIcon.y + pdfIcon.height / 2))
  await waitPanels('right', ['pdf'])
  assert.deepEqual((await storedLayout()).slots.right.view, pdfView, 'PDF chosen during reload stays open')

  await page.locator('[data-panel-icon="map"]').click()
  const point = page.locator('[data-panel="map"]').getByRole('treeitem', { name: 'Intro point' })
  await point.waitFor()
  // A renderer-initiated reload can be stopped by window.stop() while its request is held.
  const aborted = page.waitForEvent('requestfailed', (request) => request.isNavigationRequest())
  await page.route('**/html-notes?**', async (route) => {
    await page.keyboard.press('Escape')
    await aborted
    await route.continue()
  }, { times: 1 })
  await page.evaluate(async () => {
    const stop = new Promise((resolve) => window.addEventListener('keydown', resolve, { once: true }))
    window.location.reload()
    await stop
    window.stop()
  })
  await aborted
  await point.click()
  await expect(point, 'node selected after stopping reload').toHaveAttribute('aria-current', 'true')
  assert.equal(new URL(page.url()).searchParams.get('node'), 'p1')

  // A fresh entry for the same note can reload before the app consumes the previous entry's record.
  const savedLayout = await storedLayout()
  assert.deepEqual(savedLayout.slots.right.view, pdfView)
  await page.waitForFunction(() => history.state?.usr?.noteLinkAppliedTask === 'layout-pdf-b')
  await page.goto('about:blank')
  // A function here would hold every request of the page and release those in flight once this one is aborted.
  await page.route('**/frontend/index.tsx*', (route) => route.abort(), { times: 1 })
  await page.goto(vibeLink)
  // A remembered PDF page could add pdf= to the next reload and mask a replay of panel=vibe.
  await page.evaluate(() => sessionStorage.removeItem('skiplec:note-reading-position:layout-pdf-b'))
  assert.match(await page.evaluate(() => sessionStorage.getItem('skiplec:note-reload-entry')), /layout-pdf-b/)
  await reload(page)
  await waitPanels('right', ['vibe'])

  // The click pushes a new history entry while the reload still targets B.
  await page.waitForFunction(() => history.state?.usr?.noteLinkAppliedTask === 'layout-pdf-b')
  assert.equal(new URL(page.url()).searchParams.get('panel'), 'vibe')
  await writeLayout(pdfOnly('right'))
  const otherNote = await stableBox(
    page.locator('[data-panel="notes"]').getByRole('button', { name: NOTES['layout-pdf-a'].title, exact: true }),
  )
  await duringReload('note', () =>
    page.mouse.click(otherNote.x + otherNote.width / 2, otherNote.y + otherNote.height / 2),
  )
  const reloadedNote = new URL(page.url()).searchParams.get('note')
  assert.ok(PDF_NOTES.includes(reloadedNote))
  if (reloadedNote === 'layout-pdf-b') {
    await page.waitForFunction(() => history.state?.usr?.noteLinkAppliedTask === 'layout-pdf-b')
    await waitPanels('right', ['pdf'])
    assert.deepEqual((await storedLayout()).slots.right.view, pdfView, 'switching notes during reload keeps the saved PDF')
  }
  await writeLayout(savedLayout)

  // Left 30/70 split through PDF -> no PDF -> PDF, with a reload in the no-PDF note.
  await open(page)
  await page.locator('.tiptap').waitFor()
  await seed(LEFT_SPLIT)
  await waitPanels('left', ['notes', 'pdf'])
  const leftHandle = page.locator('[data-slot="left"] [data-split-handle]')
  await leftHandle.waitFor()
  await page.evaluate(() => {
    const notes = document.querySelector('[data-slot="left"] [data-panel="notes"]')
    if (notes) notes.setAttribute('data-layout-list-token', 'keep')
  })
  await page.locator('[data-slot="left"] [data-panel="pdf"] canvas').first().waitFor({ timeout: 30_000 })
  assert.equal(await leftHandle.getAttribute('aria-valuenow'), '30', 'left split keeps its saved 30% share')
  await checkpoint('layout-pdf-left-split')

  await selectFromList(NOT_PDF)
  await waitPanels('left', ['notes'])
  assert.equal(await page.locator('[data-slot="left"] [data-split-handle]').count(), 0, 'hidden PDF leaves Notes alone')
  assert.equal(
    await page.locator('[data-panel-icon="pdf"]').getAttribute('aria-disabled'),
    'true',
    'PDF icon is disabled in a note without PDF',
  )
  assert.equal(
    await page.locator('[data-panel="notes"][data-layout-list-token="keep"]').count(),
    1,
    'the list stays mounted while selecting another note',
  )
  assert.deepEqual((await storedLayout()).slots.left, LEFT_SPLIT.slots.left, 'saved split is untouched')
  await checkpoint('layout-no-pdf-list')

  await reload(page)
  await page.locator('.tiptap').waitFor()
  await waitPanels('left', ['notes'])
  assert.equal(await page.locator('[data-panel-icon="pdf"]').getAttribute('aria-disabled'), 'true')
  assert.deepEqual((await storedLayout()).slots.left, LEFT_SPLIT.slots.left, 'reload keeps the saved split')

  await selectFromList('layout-pdf-b')
  await waitPanels('left', ['notes', 'pdf'])
  await page.locator('[data-slot="left"] [data-split-handle]').waitFor()
  assert.equal(
    await page.locator('[data-slot="left"] [data-split-handle]').getAttribute('aria-valuenow'),
    '30',
    'restored split keeps the saved 30% share',
  )
  assert.deepEqual((await storedLayout()).slots.left, LEFT_SPLIT.slots.left)
  await page.locator('[data-slot="left"] [data-panel="pdf"] canvas').first().waitFor({ timeout: 30_000 })
  await checkpoint('layout-pdf-restored')

  // Right slot: PDF + Vibe Study split, hidden PDF leaves Vibe Study alone and returns.
  await seed(RIGHT_SPLIT)
  await waitPanels('right', ['pdf', 'vibe'])
  const rightHandle = page.locator('[data-slot="right"] [data-split-handle]')
  await rightHandle.waitFor()
  assert.equal(await rightHandle.getAttribute('aria-orientation'), 'horizontal')
  await selectFromList(NOT_PDF)
  await waitPanels('right', ['vibe'])
  assert.equal(await page.locator('[data-slot="right"] [data-split-handle]').count(), 0)
  assert.equal(await page.locator('[data-panel-icon="pdf"]').getAttribute('aria-disabled'), 'true')
  assert.deepEqual((await storedLayout()).slots.right, RIGHT_SPLIT.slots.right)
  await selectFromList('layout-pdf-a')
  await waitPanels('right', ['pdf', 'vibe'])
  await page.locator('[data-slot="right"] [data-split-handle]').waitFor()
  assert.deepEqual((await storedLayout()).slots.right, RIGHT_SPLIT.slots.right)

  const start = async (raw) => {
    await open(page)
    await page.locator('.tiptap').waitFor()
    await seed(raw)
  }
  const waitNote = (taskId) =>
    page.waitForFunction((taskId) => new URLSearchParams(location.search).get('note') === taskId, taskId)
  const settle = () => page.waitForTimeout(250)
  // A replacement panel's own state (a Vibe Study tab, a map node) never saves that panel in
  // place of the hidden PDF, and the saved PDF panel survives a reload on the same URL.
  await start(pdfOnly('right'))
  await selectFromList(NOT_PDF)
  await waitPanels('right', ['vibe'])
  await page.locator('[data-panel="vibe"]').getByRole('tab', { name: 'Deep dive' }).first().click()
  await page.waitForFunction(() => new URLSearchParams(location.search).get('panel') === 'vibe')
  assert.deepEqual((await storedLayout()).slots.right.view, { kind: 'one', panel: 'pdf' })
  await reload(page)
  await page.locator('.tiptap').waitFor()
  await waitPanels('right', ['vibe'])
  assert.deepEqual((await storedLayout()).slots.right.view, { kind: 'one', panel: 'pdf' })
  await selectFromList('layout-pdf-b')
  await waitPanels('right', ['pdf'])

  // Reordering icons keeps the replacement panel that is on screen and saves it as the choice.
  await start(pdfOnly('right'))
  await selectFromList(NOT_PDF)
  await waitPanels('right', ['vibe'])
  await page.locator('[data-panel-icon="vibe"]').focus()
  await page.keyboard.press('Alt+Shift+ArrowDown')
  await waitPanels('right', ['vibe'])
  assert.deepEqual((await storedLayout()).slots.right.view, { kind: 'one', panel: 'vibe' })

  // Back/Forward after a fill-in panel's own tab keeps the saved PDF layout.
  await start(pdfOnly('right'))
  await selectFromList(NOT_PDF)
  await waitPanels('right', ['vibe'])
  await page.locator('[data-panel="vibe"]').getByRole('tab', { name: 'Deep dive' }).first().click()
  await page.waitForFunction(() => new URLSearchParams(location.search).get('panel') === 'vibe')
  await page.goBack()
  await waitNote('layout-pdf-a')
  await waitPanels('right', ['pdf'])
  await settle()
  assert.deepEqual((await storedLayout()).slots.right.view, { kind: 'one', panel: 'pdf' }, 'Back to PDF keeps the saved layout')
  await page.goForward()
  await waitNote(NOT_PDF)
  await waitPanels('right', ['vibe'])
  await settle()
  assert.deepEqual((await storedLayout()).slots.right.view, { kind: 'one', panel: 'pdf' }, 'Forward to the fill-in keeps the saved layout')
  await selectFromList('layout-pdf-b')
  await waitPanels('right', ['pdf'])
  assert.deepEqual((await storedLayout()).slots.right.view, { kind: 'one', panel: 'pdf' })

  // A split the user adjusts in a note with a read PDF survives a reload; the URL's own
  // pdf= and panel= do not reopen or replace the saved layout.
  await start(pdfOnly('right'))
  await page.locator('[data-slot="right"] [data-panel="pdf"] canvas').first().waitFor({ timeout: 30_000 })
  await page.waitForFunction(() => new URLSearchParams(location.search).get('pdf') === 'hashA')
  await page.locator('[data-panel-icon="vibe"]').click()
  await page.locator('[data-panel-icon="chat"]').click({ modifiers: ['Shift'] })
  await waitPanels('right', ['vibe', 'chat'])
  await page.waitForFunction(() => new URLSearchParams(location.search).get('panel') === 'chat')
  const adjustedRight = (await storedLayout()).slots.right
  assert.deepEqual(adjustedRight.view, { kind: 'split', panels: ['vibe', 'chat'], ratio: 0.5 })
  await reload(page)
  await page.locator('.tiptap').waitFor()
  await waitPanels('right', ['vibe', 'chat'])
  assert.deepEqual((await storedLayout()).slots.right, adjustedRight, 'reload keeps the adjusted split and ratio')

  // Ctrl+K note switches carry an unchanged panel= but never replace the saved PDF layout, and
  // Back/Forward show each note's own panels while the saved layout stays as the user left it.
  await start(pdfOnly('right'))
  await page.evaluate(() => sessionStorage.clear())
  await open(page, 'vibe&pdf=hashA&p=1')
  await page.locator('.tiptap').waitFor()
  await waitPanels('right', ['pdf'])
  await page.locator('[data-slot="right"] [data-panel="pdf"] canvas').first().waitFor({ timeout: 30_000 })
  assert.deepEqual((await storedLayout()).slots.right.view, { kind: 'one', panel: 'pdf' })

  await quickSwitch('layout-pdf-b')
  await waitPanels('right', ['pdf'])
  await settle()
  assert.deepEqual(
    (await storedLayout()).slots.right.view,
    { kind: 'one', panel: 'pdf' },
    'Ctrl+K to a PDF note shows PDF',
  )

  await quickSwitch(NOT_PDF)
  await waitPanels('right', ['vibe'])
  await settle()
  assert.deepEqual(
    (await storedLayout()).slots.right.view,
    { kind: 'one', panel: 'pdf' },
    'Ctrl+K to a no-PDF note keeps the saved layout',
  )

  await quickSwitch('layout-pdf-b')
  await waitPanels('right', ['pdf'])
  await settle()
  assert.deepEqual(
    (await storedLayout()).slots.right.view,
    { kind: 'one', panel: 'pdf' },
    'Ctrl+K back to a PDF note restores PDF',
  )

  for (const [action, taskId, panels, message] of [
    ['goBack', NOT_PDF, ['vibe'], 'Back to the no-PDF note keeps the saved layout'],
    ['goBack', 'layout-pdf-b', ['pdf'], 'Back to the PDF note shows PDF'],
    ['goForward', NOT_PDF, ['vibe'], 'Forward to the no-PDF note keeps the saved layout'],
  ]) {
    await page[action]()
    await waitNote(taskId)
    await waitPanels('right', panels)
    await settle()
    assert.deepEqual((await storedLayout()).slots.right.view, { kind: 'one', panel: 'pdf' }, message)
  }

  await page.getByRole('button', { name: 'Reset layout' }).click()
  await expect.poll(async () => (await storedLayout()).slots.left.panels).toContain('pdf')
  const defaults = await storedLayout()
  assert.equal(defaults.slots.top.collapsed, true)
  assert.deepEqual(defaults.slots.left.view, { kind: 'one', panel: 'notes' })
  assert.deepEqual(defaults.slots.right.view, { kind: 'one', panel: 'vibe' })
  const taskId = 'layout-pdf-b'
  // A fresh entry applies its link once. Reloading it respects the subsequent icon click.
  for (const [query, initial, slot, linked, icon] of [
    ['panel=vibe', pdfOnly('right'), 'right', 'vibe', 'pdf'],
    ['pdf=hashA&p=2', defaults, 'left', 'pdf', 'notes'],
  ]) {
    // Leave the note first: its pagehide handler saves the reading position in sessionStorage.
    await page.goto('/api/html_notes/list')
    await page.evaluate(() => sessionStorage.clear())
    await writeLayout(initial)
    await page.goto('about:blank')
    await page.goto(`/html-notes?note=${taskId}&${query}`)
    await waitNote(taskId)
    await expect(page.locator('.tiptap h1')).toHaveText(NOTES[taskId].title)
    await waitPanels(slot, [linked])
    if (linked === 'pdf') {
      await expect(page.locator('[data-panel="pdf"]').getByText('2 / 4', { exact: true })).toBeVisible()
    }

    await page.locator(`[data-panel-icon="${icon}"]`).click()
    const choice = initial.slots[slot]
    const expected = choice.collapsed ? [] : [choice.view.panel]
    await waitPanels(slot, expected)
    await expect.poll(async () => (await storedLayout()).slots[slot], query).toEqual(choice)
    await Promise.all([
      ...['pdf-manifest', 'video-manifest'].map((name) =>
        page.waitForResponse((r) => r.ok() && new URL(r.url()).pathname === `/api/html_notes/task/${taskId}/${name}`),
      ),
      page.reload(),
    ])
    await waitNote(taskId)
    await expect(page.locator('.tiptap h1')).toHaveText(NOTES[taskId].title)
    await waitPanels(slot, expected)
    assert.deepEqual((await storedLayout()).slots[slot], choice, `reload after ${query}`)
  }

  await page.getByRole('button', { name: 'Reset layout' }).click()
  await waitPanels('left', ['notes'])
  await checkShortNotesAndChat(page, storedLayout)

  const clickCitation = async (pageNumber) => {
    await page.mouse.move(0, 0)
    await page.waitForFunction(() => !document.querySelector('.citation-preview'), undefined, { timeout: 2_000 })
    await page.locator(`.tiptap .citation-pill[data-citation-page="${pageNumber}"]`).click()
  }

  // A replaced source file keeps returning 404; Retry re-reads the manifest so the new entry's
  // alias for the old hash opens the replacement at the cited page.
  const replacedManifest = page.waitForResponse(
    (response) =>
      response.ok() &&
      new URL(response.url()).pathname === '/api/html_notes/task/layout-pdf-replaced/pdf-manifest',
  )
  await selectFromList('layout-pdf-replaced')
  await replacedManifest
  await expect(page.locator('.tiptap h1')).toHaveText(NOTES['layout-pdf-replaced'].title)
  await expect(page.locator('[data-panel-icon="pdf"]')).not.toHaveAttribute('aria-disabled', 'true')
  await clickCitation(3)
  const pdfPanel = page.locator('[data-panel="pdf"]')
  await expect(
    pdfPanel.getByText('This PDF is no longer available. It may have been replaced or deleted.'),
    'Missing replacement PDF explains the failure',
  ).toBeVisible()
  replacedPdfManifest = REPLACED_MANIFEST_AFTER
  const newPdfRequest = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === '/api/html_notes/task/layout-pdf-replaced/file/replaced-new.pdf',
  )
  await pdfPanel.getByRole('button', { name: 'Retry' }).click()
  await newPdfRequest
  await expect(
    pdfPanel.getByText('3 / 6', { exact: true }),
    'Retry opens the aliased replacement at the cited page',
  ).toBeVisible()

  // Moving from page 3 of one PDF to page 1 of another must report the new file and page one, so
  // the URL, the history entry, session storage and reload all restore the second PDF.
  const pairManifest = page.waitForResponse(
    (response) =>
      response.ok() &&
      new URL(response.url()).pathname === '/api/html_notes/task/layout-pdf-pair/pdf-manifest',
  )
  await quickSwitch('layout-pdf-pair')
  await pairManifest
  await expect(page.locator('.tiptap h1')).toHaveText(NOTES['layout-pdf-pair'].title)
  await expect(pdfPanel.getByText('1 / 4', { exact: true }), 'Pair PDF A opens first').toBeVisible()
  await clickCitation(3)
  await expect(pdfPanel.getByText('3 / 4', { exact: true }), 'Citation jumps to PDF A page 3').toBeVisible()
  await clickCitation(1)
  await expect(pdfPanel.getByText('1 / 6', { exact: true }), 'Citation switches to PDF B page 1').toBeVisible()
  await page.waitForFunction(() => {
    const params = new URLSearchParams(location.search)
    const historyPosition = history.state?.usr?.noteReadingPosition
    const stored = JSON.parse(sessionStorage.getItem('skiplec:note-reading-position:layout-pdf-pair') || 'null')
    return (
      params.get('note') === 'layout-pdf-pair' &&
      params.get('pdf') === 'hashB' &&
      params.get('p') === '1' &&
      historyPosition?.taskId === 'layout-pdf-pair' &&
      historyPosition?.hash === 'hashB' &&
      historyPosition?.page === 1 &&
      stored?.hash === 'hashB' &&
      stored?.page === 1
    )
  })
  await reload(page)
  await expect(page.locator('.tiptap h1')).toHaveText(NOTES['layout-pdf-pair'].title)
  await expect(
    page.locator('[data-panel="pdf"]').getByText('1 / 6', { exact: true }),
    'Reload restores PDF B page 1',
  ).toBeVisible()
}
