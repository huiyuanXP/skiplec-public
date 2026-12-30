import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { PDFDocument, rgb } from 'pdf-lib'
import { byteResponse, layoutFixture, PDF_MANIFEST } from './workbench-layout.mjs'
import {
  PAPER_TASK,
  PAPER_TEXT,
  PAPER_TITLE,
  SECOND_PAPER_TITLE,
  expectPaper,
  paperFixture,
} from './workbench-paper-fixture.mjs'
import { readPaperHeaderControls } from './workbench-paper.mjs'
import { drag, expect, showPanel, stableBox, wheelAndClick } from './workbench-wait.mjs'

const keys = { notes: 'skiplec.workbench.layout', paper: 'skiplec.paper-reader.layout' }
const desktop = { width: 1440, height: 900 }
const pageHeight = 2000
const draft = 'What changes in the third step?'
const storage = (page, key) => page.evaluate((key) => localStorage.getItem(key), key)
const icon = (page) => page.locator('[data-panel-icon="pdf"]')
const paperText = (page) => page.getByTestId('paper-reader-markdown-content')

const firstPdfPath = `/api/paper_reader/task/${PAPER_TASK}/file/placeholder.pdf`

// Run before PDF.js registers its message handler, only on the armed reload.
function pausePdfReaders() {
  if (window !== window.top) return
  const mode = sessionStorage.getItem('pausePdfReaders')
  if (!mode) return
  sessionStorage.removeItem('pausePdfReaders')
  const PULL = 6 // PDF.js StreamKind.PULL
  const NativeWorker = window.Worker
  const listeners = new AbortController()
  window.pdfPause = {
    held: 0,
    stop() {
      listeners.abort()
      window.Worker = NativeWorker
    },
  }
  window.Worker = class extends NativeWorker {
    constructor(...args) {
      super(...args)
      const readers = new Map()
      this.addEventListener(
        'message',
        (event) => {
          const { action, stream, streamId } = event.data
          if (action === 'GetReader') readers.set(streamId, 'full')
          if (action === 'GetRangeReader') readers.set(streamId, 'range')
          // Both headersReady and the first PULL can start waiting on the full request.
          // For ranges, let the headers through but keep the full body unread so PDF.js asks for bytes.
          if (mode === 'full' && action === 'ReaderHeadersReady') event.stopImmediatePropagation()
          if (stream === PULL && readers.has(streamId)) {
            event.stopImmediatePropagation()
            if (readers.get(streamId) === mode) window.pdfPause.held++
          }
        },
        { signal: listeners.signal },
      )
    }
  }
}

// Tall sheets let the top edge sit halfway down page three even with a full-height viewer.
async function installPaperPdf(api) {
  const pdf = await PDFDocument.create()
  for (let n = 1; n <= PDF_MANIFEST.hashA.pages; n++) {
    const sheet = pdf.addPage([600, pageHeight])
    if (n === 1) {
      Object.values(PAPER_TEXT).forEach((text, index) => {
        sheet.drawText(text, { x: 40, y: pageHeight - 108 - index * 60, size: 15 })
      })
      sheet.drawRectangle({ x: 80, y: pageHeight - 540, width: 480, height: 200, color: rgb(0.93, 0.88, 0.8) })
      sheet.drawText('Glucose    ->    Energy', { x: 195, y: pageHeight - 450, size: 22 })
    }
    for (let line = n === 1 ? 8 : 0; line < 20; line++) {
      sheet.drawText(`Page ${n}   /   ${line * 5}%`, { x: 40, y: pageHeight - 50 - line * 100 })
    }
  }
  const bytes = Buffer.from(await pdf.save())
  let hold
  api(async ({ path, request }) => {
    if (!path.startsWith('/api/paper_reader/task/')) return
    if (path.endsWith('/pdf-manifest')) return { json: PDF_MANIFEST }
    if (path.endsWith('/file/placeholder.pdf')) {
      const gate = path === firstPdfPath ? hold : null
      if (gate && (!gate.rangePdf || request.headers().range)) {
        gate.requests.push(request)
        await gate.pending
      }
      return byteResponse(gate?.rangePdf ?? bytes, request, 'application/pdf')
    }
  })
  return (mode) => {
    let release
    const pending = new Promise((resolve) => {
      release = resolve
    })
    // The generated four-page file is below PDF.js's threshold for range requests.
    const rangePdf =
      mode === 'range'
        ? readFileSync(new URL('../backend/tests/fixtures/sample-slides.pdf', import.meta.url))
        : null
    hold = { requests: [], pending, rangePdf }
    return {
      requests: hold.requests,
      release() {
        hold = null
        release()
      },
    }
  }
}

async function checkSwitchWhileLoading(page, holdFirstPdf, mode) {
  if (mode) await page.evaluate((mode) => sessionStorage.setItem('pausePdfReaders', mode), mode)
  // Until the new document commits, the old page can still send PDF requests, and the reload cancels them.
  await page.reload({ waitUntil: 'commit' })
  const hold = holdFirstPdf(mode)
  try {
    await expectPaper(page, PAPER_TITLE)
    await expect(
      paperText(page).locator('[data-pdf-figure-placeholder="true"]'),
      'Paper figure in viewport starts its crop',
    ).toBeInViewport()
    // The page prefetches the whole file. Only the figure cropper uses a PDF.js worker here.
    await expect
      .poll(() => hold.requests.length, 'Pending first paper PDF requests')
      .toBeGreaterThanOrEqual(mode === 'range' ? 1 : 2)
    if (mode) {
      await expect
        .poll(() => page.evaluate(() => window.pdfPause.held), mode + ' reader paused before first read')
        .toBeGreaterThan(0)
      await page.evaluate(() => window.pdfPause.stop())
    }
    assert(
      hold.requests.every((request) => !request.failure()),
      'First paper requests pending before switch',
    )
    const files = page.locator('[data-slot="left"] [data-panel="files"]')
    await files.getByRole('button', { name: SECOND_PAPER_TITLE, exact: true }).click()
    await expectPaper(page, SECOND_PAPER_TITLE)
    await expect(
      page.locator('[data-slot="left"] [data-panel="pdf"]').locator('.page[data-page-number="1"] canvas'),
      'Second paper first page rendered',
    ).toBeVisible()
    await expect
      .poll(() => hold.requests.filter((request) => !request.failure()).length, 'All first paper PDF requests canceled')
      .toBe(0)
    for (const request of hold.requests) assert.match(request.failure().errorText, /abort|cancel/i)
    console.log('paper-layout canceled PDF requests', mode ?? 'loading', hold.requests.length)
  } finally {
    hold.release()
  }
}

async function restoreFirstPaper(page) {
  await showPanel(page, 'Files')
  await page
    .locator('[data-slot="left"] [data-panel="files"]')
    .getByRole('button', { name: PAPER_TITLE, exact: true })
    .click()
  await expectPaper(page, PAPER_TITLE)
  await page.getByRole('button', { name: 'Reset layout' }).click()
  const resetNotice = page.locator('[aria-live="polite"]').filter({ hasText: 'Layout reset' })
  if (await resetNotice.count()) await resetNotice.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.locator('[data-slot="left"] [data-panel="files"]'), 'Default Files panel restored').toBeVisible()
  await expect(paperText(page).locator('[data-mineru-block-id="p1-b1"]'), 'First paper restored').toBeVisible()
}

async function checkWidth(page, width, minimum) {
  await page.setViewportSize({ width, height: desktop.height })
  const main = page.locator('main.paper-reader-markdown')
  const read = () =>
    main.evaluate((el) => ({
      width: el.clientWidth,
      overflow: Math.max(
        ...[document.documentElement, el, el.querySelector('[data-testid="paper-reader-markdown-scroll"]')].map(
          (node) => node.scrollWidth - node.clientWidth,
        ),
      ),
    }))
  await expect.poll(async () => (await read()).width, width + 'px paper column').toBeGreaterThanOrEqual(minimum)
  await expect.poll(async () => (await read()).overflow, width + 'px horizontal overflow').toBe(0)
  await stableBox(main)
  const result = await read()
  console.log('paper-layout', width, result)
  assert(result.width >= minimum && result.overflow === 0)
}

async function checkPaperBreakpoint(page, shot) {
  const scroller = page.getByTestId('paper-reader-markdown-scroll')
  const header = page.getByTestId('paper-reader-markdown-statusbar')
  await header.getByRole('button', { name: 'Translation menu', exact: true }).click()
  const translationMenu = page.getByRole('menu', { name: 'Translation menu' })
  await expect(
    translationMenu.getByRole('menuitem', { name: 'Continue translation', exact: true }),
    'Partial translation loaded',
  ).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(translationMenu, 'Translation menu closes').toHaveCount(0)
  const middle = await scroller.evaluate((el) => {
    el.scrollTop = (el.scrollHeight - el.clientHeight) / 2
    return el.scrollTop
  })
  assert(middle > 0, 'Paper has enough content to scroll')

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(header.getByRole('button', { name: 'Open panels' }), 'Mobile header').toBeVisible()
  await expect(header.getByRole('button', { name: 'More actions' }), 'Header overflow menu').toBeInViewport()
  await stableBox(header)
  const controls = await readPaperHeaderControls(header)
  assert.deepEqual(controls.filter(({ left, right, hit }) => left < 0 || right > 390 || !hit), [], '390px header controls')
  await expect(paperText(page), 'Paper content visible on mobile').toBeInViewport()
  await shot('header-390')
  const mobile = await scroller.evaluate((el) => el.scrollTop)
  assert(mobile > 0, 'Paper stays scrolled on mobile from ' + middle)

  await page.setViewportSize(desktop)
  await expect(page.locator('[data-slot="right"] [data-panel="chat"]'), 'Desktop Chat returns').toBeVisible()
  await stableBox(scroller)
  const restored = await scroller.evaluate((el) => el.scrollTop)
  console.log('paper-layout scrollTop', { middle, mobile, restored })
  assert(restored > 0, 'Paper stays scrolled on desktop')
  await scroller.evaluate((el) => {
    el.scrollTop = 0
  })
}

async function checkPosition(page, stage, initial) {
  const pdf = page.locator('[data-panel="pdf"]')
  const scroller = pdf.locator('.sidebar-pdf-viewer__scroller')
  if (initial === undefined) {
    await expect(pdf.locator('.page[data-page-number="1"] canvas'), 'First PDF page rendered').toBeInViewport()
    await scroller.evaluate((el) => {
      el.scrollTop = (el.scrollHeight * 2.5) / 4
    })
  }
  // Fit resizes the sheet while the panel settles. Read the current sheet and viewport in one frame.
  let offset
  let previous
  await expect
    .poll(async () => {
      const measurement = await scroller.evaluate((el) => {
        const box = el.querySelector('.page[data-page-number="3"] canvas')?.getBoundingClientRect()
        const viewport = el.getBoundingClientRect()
        if (!box?.height || Math.abs(viewport.width - box.width) >= 24) return null
        return { width: box.width, offset: (viewport.top - box.top) / box.height }
      })
      const settled = measurement && previous?.width === measurement.width && previous.offset === measurement.offset
      previous = measurement
      offset = measurement?.offset
      return settled
    }, stage + ' page three settled at fit width')
    .toBe(true)
  await expect(pdf.getByText('3 / 4', { exact: true }), stage + ' page counter').toBeVisible()
  console.log('paper-layout', stage, 'page 3 offset', offset)
  assert(Math.abs(offset - (initial ?? 0.5)) <= (initial === undefined ? 0.01 : 0.05), stage + ' page offset ' + offset)
  return offset
}

async function checkPaperActions(page, fixture) {
  const pdf = page.locator('[data-slot="right"] [data-panel="pdf"]')
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent('citation-jump', { detail: { hash: 'hashA', page: 2 } })),
  )
  await expect(pdf.getByText('2 / 4', { exact: true }), 'Citation moves PDF to page two').toBeVisible()
  await expect(pdf.locator('.page[data-page-number="2"] canvas'), 'Cited sheet visible').toBeInViewport()
  const choose = async (name) => {
    const tool = page.getByRole('toolbar', { name: 'Paper tools' }).getByRole('button', { name, exact: true })
    await tool.click()
    await expect(tool, name + ' tool active').toHaveAttribute('aria-pressed', 'true')
  }
  const block = paperText(page).locator('[data-mineru-block-id="p1-b1"]')
  const translateTool = page
    .getByTestId('paper-reader-markdown-statusbar')
    .getByRole('button', { name: 'Translate', exact: true })
  await translateTool.click()
  await expect(translateTool, 'Translate tool turns off before clicking a block').toHaveAttribute(
    'aria-pressed',
    'false',
  )
  await block.click()
  await expect(pdf.getByText('1 / 4', { exact: true }), 'Block opens its source page').toBeVisible()
  await expect(pdf.getByTestId('mineru-box-p1-b1'), 'Source block visible').toBeInViewport()
  await choose('Highlight')
  await block.click()
  const text = PAPER_TEXT['p1-b1']
  await expect
    .poll(() => fixture.workspace.annotations.map((item) => item.selectedText), 'Stored highlight')
    .toEqual([text])
  await expect
    .poll(
      () => page.evaluate(() => [...(CSS.highlights.get('paper-reader-highlight-yellow') ?? [])].map(String)),
      'Painted highlight',
    )
    .toEqual([text])
  await choose('Add to Chat')
  await block.click()
  const chat = page.locator('[data-slot="right"] [data-panel="chat"]')
  await expect(chat.getByRole('textbox', { name: 'Context added' }), 'Chat quotes the block').toHaveValue(text)
  await expect(chat.getByPlaceholder('Ask anything...'), 'Quote keeps draft').toHaveValue(draft)
  await expect(pdf, 'Chat keeps PDF in the split').toBeVisible()
}

async function checkShortFiles(page, shot) {
  const files = page.locator('[data-slot="top"] [data-panel="files"]')
  const resize = page.getByRole('separator', { name: 'Resize top panel' })
  await page.locator('[data-panel-icon="files"]').press('Alt+Shift+KeyT')
  await drag(page, resize, { dx: 0, dy: 60 - (await stableBox(files)).height })
  const height = async () => (await files.boundingBox())?.height
  await expect.poll(height, 'Files at minimum height').toBe(120)
  await page.reload()
  await expect.poll(height, 'Files height restored').toBe(120)
  await expectPaper(page, PAPER_TITLE)

  const paper = files.getByRole('button', { name: SECOND_PAPER_TITLE, exact: true })
  await wheelAndClick(page, files, paper, 'Paper')
  await expectPaper(page, SECOND_PAPER_TITLE)
  await shot('short-files')
  await page.mouse.wheel(0, 1000)
  const trash = files.getByRole('button', { name: 'Trash', exact: true })
  await expect(trash, 'Wheel reveals Trash').toBeInViewport({ ratio: 1 })
  await trash.click({ trial: true })
  await shot('short-trash')
  await page.getByRole('button', { name: 'Reset layout' }).click()
}

async function mobile(page, paper, shot, open) {
  await page.setViewportSize({ width: 390, height: 844 })
  // Enter directly, without the desktop URL's panel= deep link opening a drawer.
  if (paper) {
    await page.goto('/paper-reader?paper=' + PAPER_TASK)
    await expect(paperText(page), 'Mobile paper loaded').toBeVisible()
  } else await open(page)
  await page.getByRole('button', { name: paper ? 'Open panels' : 'Open Notes', exact: true }).click()
  const drawer = page.getByRole('dialog')
  const only = async (name) => {
    await expect(drawer, 'Drawer switches to ' + name).toHaveAccessibleName(name)
    await expect(drawer.locator(':scope > div > section[aria-label]:visible'), 'One visible panel').toHaveCount(1)
    await expect(drawer.getByRole('region', { name, exact: true }), name + ' drawer content').toBeVisible()
  }
  const names = paper ? ['Files', 'Figures', 'Notes', 'Chat', 'PDF'] : ['Notes', 'MindMap', 'Vibe Study', 'Chat', 'PDF']
  for (const name of names) {
    const panel = await showPanel(drawer, name)
    await only(name)
    if (name === 'Files') {
      await panel.getByRole('button', { name: SECOND_PAPER_TITLE, exact: true }).click()
      await only('PDF')
      await expectPaper(page, SECOND_PAPER_TITLE)
      await expect(drawer.locator('.page[data-page-number="1"] canvas'), 'Selection loads PDF').toBeInViewport()
    }
  }
  await expect(drawer.locator('.page[data-page-number="1"] canvas'), 'Drawer PDF loaded').toBeInViewport()
  await page.mouse.move(380, 800)
  await stableBox(drawer)
  await shot('narrow')
  await drawer.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(drawer, 'Drawer closed').toBeHidden()
  const body = paper ? paperText(page).locator('[data-mineru-block-id="p1-b1"]') : page.locator('.tiptap')
  await expect(body, 'Reading text visible').toBeInViewport()
  await body.click({ trial: true })
}

async function exercise({ page, checkpoint, open }, name, fixture) {
  const paper = name === 'paper'
  const key = keys[name]
  const other = paper ? keys.notes : keys.paper
  const untouched = await storage(page, other)
  assert(untouched, 'The other page has a saved layout')
  const right = page.locator('[data-slot="right"]')
  const rail = page.locator('[data-slot-rail="right"]')
  const chat = right.locator('[data-panel="chat"]')
  const pdf = right.locator('[data-panel="pdf"]')
  const divider = right.locator('[data-split-handle]')
  const shot = async (state) => {
    const label = name + '-' + state
    assert.equal(await storage(page, other), untouched, label + ' preserves the other layout')
    await checkpoint(label)
    const dir = process.env.PAPER_LAYOUT_SCREENSHOT_DIR
    if (dir) await page.screenshot({ path: path.join(dir, label + '.png') })
  }

  await expect(page.locator('[data-slot-rail="left"] [data-panel-icon="pdf"]'), 'Default PDF position').toBeEnabled()
  await expect(
    right.locator(paper ? '[data-panel="chat"]' : '[data-panel="vibe"]'),
    'Default right panel',
  ).toBeVisible()
  await expect.poll(() => storage(page, key), 'Default layout stored').not.toBeNull()
  const original = await storage(page, key)
  await expect(
    page.locator('[data-slot="left"] [data-panel="' + (paper ? 'files' : 'notes') + '"]'),
    'Default left panel',
  ).toBeVisible()
  if (paper) {
    await expect(paperText(page).locator('figure img'), 'Paper figure loaded').toHaveJSProperty('complete', true)
    await checkWidth(page, 1024, 320)
    await checkWidth(page, 1440, 560)
  }
  await shot('default')
  if (paper) await checkPaperBreakpoint(page, shot)
  await showPanel(page, 'Chat')
  const input = chat.getByPlaceholder('Ask anything...')
  await input.fill(draft)
  if (paper) {
    const chatIcon = page.locator('[data-panel-icon="chat"]')
    await chatIcon.press('Alt+Shift+KeyL')
    await expect(
      page.locator('[data-slot="left"] [data-panel="chat"]').getByPlaceholder('Ask anything...'),
      'Move Chat left',
    ).toHaveValue(draft)
    await chatIcon.press('Alt+Shift+KeyR')
    await expect(input, 'Move Chat back').toHaveValue(draft)
  }
  const leftPdf = await showPanel(page, 'PDF')
  await expect(leftPdf.locator('.page[data-page-number="1"] canvas'), 'Left PDF loaded').toBeInViewport()
  const offset = paper ? await checkPosition(page, 'initial') : undefined
  await drag(page, icon(page), { target: rail, fraction: 0.6 })
  await expect(rail.locator('[data-panel-icon="pdf"]'), 'Icon moved to right rail').toBeVisible()
  await expect(pdf, 'PDF moved to right column').toBeVisible()
  if (paper) await checkPosition(page, 'moved', offset)

  await showPanel(page, 'Chat')
  await expect(input, 'Draft after PDF moved').toHaveValue(draft)
  await drag(page, icon(page), { target: chat, fraction: 0.25 }, async () => {
    await expect(chat.locator('[data-drop-half="first"]'), 'Upper half drop preview').toBeVisible()
    await shot('dragging')
  })
  await expect(divider, 'Equal split').toHaveAttribute('aria-valuenow', '50')
  await expect(pdf, 'PDF above Chat').toBeVisible()
  await expect(input, 'Draft in split').toHaveValue(draft)
  if (paper) await checkPosition(page, 'split', offset)
  else await expect(pdf.locator('.page[data-page-number="1"] canvas'), 'Notes PDF in split').toBeInViewport()
  await shot('split')
  await drag(page, divider, { dx: 0, dy: 80 })
  await expect
    .poll(async () => Number(await divider.getAttribute('aria-valuenow')), 'Larger upper panel')
    .toBeGreaterThan(55)
  const ratio = await divider.getAttribute('aria-valuenow')
  const before = (await stableBox(right)).width
  const resize = page.getByRole('separator', { name: 'Resize chat panel' })
  await drag(page, resize, { dx: 64, dy: 0 })
  await expect.poll(async () => (await right.boundingBox())?.width, 'Drag right edge inward').toBe(before - 64)
  if (paper) await checkPosition(page, 'narrower', offset)
  await drag(page, resize, { dx: -32, dy: 0 })
  const width = before - 32
  const checkSplit = async (step) => {
    await expect(divider, step + ' split ratio').toHaveAttribute('aria-valuenow', ratio)
    await expect.poll(async () => (await right.boundingBox())?.width, step + ' right width').toBe(width)
    const upper = await stableBox(pdf)
    const lower = await stableBox(chat)
    assert(Math.abs(upper.y + upper.height - lower.y) < 1 && upper.height > lower.height, step + ' PDF above Chat')
    assert.equal(await storage(page, other), untouched, step + ' layout isolation')
  }
  console.log('paper-layout', name, { ratio, before, narrower: before - 64, width })
  await checkSplit('resize')
  if (paper) await checkPosition(page, 'resized', offset)
  await shot('resized')
  await rail.getByRole('button', { name: 'Collapse right panel' }).click()
  await expect(pdf, 'Collapsed PDF').toBeHidden()
  await expect(chat, 'Collapsed Chat').toBeHidden()
  await rail.getByRole('button', { name: 'Expand right panel' }).click()
  await checkSplit('expand')
  await expect(input, 'Draft after collapse').toHaveValue(draft)
  if (paper) await checkPaperActions(page, fixture)
  await expect
    .poll(async () => JSON.parse(await storage(page, key)).slots.right, 'Expanded split saved')
    .toMatchObject({ collapsed: false, size: width, view: { kind: 'split', panels: ['pdf', 'chat'] } })
  const saved = await storage(page, key)
  await page.reload()
  await expect(paper ? paperText(page) : page.locator('.tiptap'), 'Reading body restored').toBeVisible()
  await checkSplit('reload')
  await expect(pdf.locator('.page[data-page-number] canvas').first(), 'Reloaded PDF rendered').toBeVisible()
  assert.equal(await storage(page, key), saved, 'All saved slots restored')
  if (paper) await expect(paperText(page).locator('figure img'), 'Restored figure').toHaveJSProperty('complete', true)
  await shot('reloaded')
  await icon(page).press('Alt+Shift+KeyT')
  await expect(page.locator('[data-slot="top"] [data-panel="pdf"]'), 'Keyboard moved PDF above body').toBeVisible()
  await expect(page.locator('[data-slot-rail="top"] [data-panel-icon="pdf"]'), 'Keyboard follows icon').toBeFocused()
  await page.getByRole('button', { name: 'Reset layout' }).click()
  await expect.poll(() => storage(page, key), 'Reset restores defaults').toBe(original)
  await expect(
    page.locator('[data-slot-rail="left"] [data-panel-icon="pdf"]'),
    'Reset returns PDF to left',
  ).toBeVisible()
  await expect(
    right.locator(paper ? '[data-panel="chat"]' : '[data-panel="vibe"]'),
    'Default right panel after reset',
  ).toBeVisible()
  if (paper) {
    await checkShortFiles(page, shot)
    await expect.poll(() => storage(page, key), 'Reset short Files').toBe(original)
  }
  await mobile(page, paper, shot, open)
  assert.equal(await storage(page, other), untouched, 'Drawer preserves other layout')
}

export default async function paperLayout(scenario) {
  const { page, api, note, open } = scenario
  const holdFirstPdf = await installPaperPdf(api)
  // Partial translation adds enough actions to require the overflow menu at 390px.
  const fixture = paperFixture(api, { seed: ['p1-b4'], secondPaper: true, pageHeight })
  layoutFixture(api, note)
  // Note B starts on page one. Note A's inline citation can move the viewer to page three.
  note.taskId = 'layout-pdf-b'
  note.fileName = 'layout-pdf-b.md'
  await open(page)
  await expect.poll(() => storage(page, keys.notes), 'Initialize notes layout').not.toBeNull()
  await page.goto('/paper-reader?paper=' + PAPER_TASK)
  await expect(paperText(page).locator('[data-mineru-block-id="p1-b1"]'), 'Paper loaded').toBeVisible()
  await checkSwitchWhileLoading(page, holdFirstPdf)
  await restoreFirstPaper(page)
  await page.addInitScript(pausePdfReaders)
  for (const mode of ['full', 'range']) {
    await checkSwitchWhileLoading(page, holdFirstPdf, mode)
    await restoreFirstPaper(page)
  }
  await exercise(scenario, 'paper', fixture)
  await page.setViewportSize(desktop)
  await open(page)
  await exercise(scenario, 'notes')
}
