#!/usr/bin/env node

import './isolated-network.mjs'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib'
import { chromium, webkit } from 'playwright'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TRACE_PATH = path.join(PROJECT_ROOT, 'coverage/pdf-smoke/trace.zip')
const VIEWPORT = { width: 1100, height: 900 }
const LARGE_PDF_PAGES = 300
const LARGE_PDF_PAGE_SIZE = [612, 792]
const SHORT_PDF_PAGES = 75
const SHORT_PDF_PAGE_SIZE = [960, 540]
const OPERATIONS_PDF_PAGES = 20
const OPERATIONS_PDF_PAGE_SIZE = [612, 792]
const FAILURE_PDF_PAGES = 4
const FAILURE_PDF_PAGE_SIZE = [612, 792]
const RANGE_PDF_PAGES = 80
const RANGE_PDF_PAGE_SIZE = [612, 792]
const RANGE_PDF_MIN_BYTES = 1_000_000
const NARROW_PANEL_WIDTH = 360
const ZOOM_ROUNDS = 3
const ZOOM_STEP = 1.2
const ZOOM_TOLERANCE = 0.03
const LAST_PAGE_ZOOM_DELAY_MS = 180
const FAILURE_REASONS = {
  notFound: 'This PDF is no longer available',
  damaged: 'This PDF file is damaged',
  network: 'Could not load the PDF file',
}

const engine = process.env.SMOKE_BROWSER ?? 'chromium'
assert(['chromium', 'webkit'].includes(engine), `SMOKE_BROWSER must be chromium or webkit, got "${engine}"`)

async function launchBrowser() {
  if (engine === 'webkit') return webkit.launch()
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

/** Collects everything that must stay clean while the page runs, and the responses that served the PDF.js worker. */
async function observePage(page, runtimeErrors = [], { allowFailures = false } = {}) {
  const workerResponses = []
  const expectedErrors = []
  const record = (message) => {
    if (allowFailures) expectedErrors.push(message)
    else runtimeErrors.push(message)
  }

  if (allowFailures) {
    await page.exposeFunction('__smokePageError', (name, message) => {
      runtimeErrors.push(`pageerror: ${name}: ${message}`)
    })
    await page.addInitScript(() => {
      const report = (name, message) => window.__smokePageError?.(name, message)
      window.addEventListener('error', (event) => {
        report(event.error?.name ?? 'Error', event.error?.message ?? event.message)
      })
      window.addEventListener('unhandledrejection', (event) => {
        const reason = event.reason
        report(reason?.name ?? 'Error', reason?.message ?? String(reason))
      })
    })
  }

  // A rejection inside the PDF.js worker session also arrives as a page error, so failure scenarios filter it.
  page.on('pageerror', (error) => {
    if (allowFailures && error.message.includes('MissingPDFException')) record(`pageerror: ${error.message}`)
    else runtimeErrors.push(`pageerror: ${error.message}`)
  })
  page.on('console', (message) => {
    if (message.type() === 'error') record(`console: ${message.text()}`)
  })
  page.on('requestfailed', (request) => {
    record(`request: ${request.url()} (${request.failure()?.errorText ?? 'failed'})`)
  })
  page.on('response', (response) => {
    if (response.url().includes('pdf.worker.min')) {
      workerResponses.push({
        url: response.url(),
        contentType: response.headers()['content-type'] ?? '',
      })
    }
  })
  return { runtimeErrors, expectedErrors, workerResponses }
}

/** Builds a PDF of `pages` pages at `pageSize`, each with drawing that makes its canvas recognisable. */
async function generatePdf(pages, [pageWidth, pageHeight]) {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const xScale = pageWidth / 612
  const yScale = pageHeight / 792
  for (let number = 1; number <= pages; number++) {
    const page = pdf.addPage([pageWidth, pageHeight])
    page.drawText(`Page ${number}`, { x: 72 * xScale, y: pageHeight - 92 * yScale, size: 32 * yScale, font })
    page.drawRectangle({
      x: 72 * xScale,
      y: 420 * yScale,
      width: 468 * xScale,
      height: 220 * yScale,
      color: rgb(0.88, 0.92, 0.98),
    })
    for (let bar = 0; bar < 8; bar++) {
      const height = (30 + ((number * 37 + bar * 53) % 160)) * yScale
      page.drawRectangle({
        x: (96 + bar * 54) * xScale,
        y: 430 * yScale,
        width: 36 * xScale,
        height,
        color: rgb(0.2, 0.4, 0.75),
      })
    }
    page.drawLine({
      start: { x: 72 * xScale, y: 72 * yScale },
      end: { x: 540 * xScale, y: 72 * yScale },
      thickness: 1,
    })
  }
  return { pages, body: Buffer.from(await pdf.save()) }
}

/**
 * Builds a PDF of `pages` pages with several lines of selectable text per page.
 * `noiseBytes` spreads incompressible text across the pages, so the file exceeds PDF.js's range threshold and
 * the last page's content sits past the first response chunks.
 */
async function generateTextPdf(pages, [pageWidth, pageHeight] = [612, 792], { noiseBytes = 0 } = {}) {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const xScale = pageWidth / 612
  const yScale = pageHeight / 792
  const noise = noiseBytes > 0 ? randomBytes(Math.ceil(noiseBytes * 0.75)).toString('base64') : ''
  const noisePerPage = noise.length > 0 ? Math.ceil(noise.length / pages) : 0
  for (let number = 1; number <= pages; number++) {
    const page = pdf.addPage([pageWidth, pageHeight])
    page.drawText(`Page ${number}`, {
      x: 72 * xScale,
      y: pageHeight - 92 * yScale,
      size: 30 * yScale,
      font,
    })
    for (let line = 0; line < 8; line++) {
      page.drawText(`Line ${line + 1} of page ${number}: selectable study text for this page.`, {
        x: 72 * xScale,
        y: pageHeight - (140 + line * 30) * yScale,
        size: 14 * yScale,
        font,
      })
    }
    if (noisePerPage > 0) {
      const pageNoise = noise.slice((number - 1) * noisePerPage, number * noisePerPage)
      for (let offset = 0, line = 0; offset < pageNoise.length; offset += 140, line++) {
        page.drawText(pageNoise.slice(offset, offset + 140), {
          x: 10 * xScale,
          y: pageHeight - (16 + line * 8) * yScale,
          size: 6 * yScale,
          font,
        })
      }
    }
  }
  const body = Buffer.from(await pdf.save())
  if (noiseBytes > 0) {
    assert(
      body.length > RANGE_PDF_MIN_BYTES,
      `Range PDF is ${body.length} bytes, expected more than ${RANGE_PDF_MIN_BYTES}`,
    )
  }
  return { pages, body }
}

/**
 * Builds a one-page PDF with /Rotate 90 whose text is drawn rotated 90 degrees counter-clockwise,
 * so the rotated page shows the text upright.
 */
async function generateRotatedTextPdf(text = 'Chapter 1') {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const page = pdf.addPage([612, 792])
  page.setRotation(degrees(90))
  page.drawText(text, {
    x: 72,
    y: 72,
    size: 32,
    font,
    rotate: degrees(90),
  })
  return { pages: 1, body: Buffer.from(await pdf.save()) }
}

async function loadLargePdf() {
  if (process.env.PDF_SMOKE_FILE) {
    const body = await readFile(process.env.PDF_SMOKE_FILE)
    const pages = (await PDFDocument.load(body, { ignoreEncryption: true })).getPageCount()
    assert(pages > 2, `PDF_SMOKE_FILE needs more than two pages, got ${pages}`)
    return { pages, body }
  }

  return generatePdf(LARGE_PDF_PAGES, LARGE_PDF_PAGE_SIZE)
}

/** The viewer's own "current / total" label; the text layer of a PDF may hold the same text. */
function pageLabel(page, text) {
  return page.locator('.sidebar-pdf-viewer > div').first().getByText(text, { exact: true })
}

/** Clicks a citation in the note after moving the pointer away so its hover preview does not cover the next citation. */
async function clickCitation(page, pageNumber) {
  await page.mouse.move(0, 0)
  await page.waitForFunction(() => !document.querySelector('.citation-preview'), undefined, { timeout: 2_000 })
  await page.getByRole('button', { name: `p.${pageNumber}`, exact: true }).click()
}

/** The pages with a finished canvas; each `.page[data-page-number]` holds its canvas once drawn. */
function renderedCanvases(page) {
  return page.evaluate(() => {
    const scroller = document.querySelector('.sidebar-pdf-viewer__scroller')
    if (!scroller) return []
    const viewport = scroller.getBoundingClientRect()
    return [...document.querySelectorAll('.page[data-page-number] canvas')].map((canvas) => {
      const rect = canvas.getBoundingClientRect()
      const pageNumber = Number(canvas.closest('.page[data-page-number]')?.getAttribute('data-page-number') ?? 0)
      return {
        id: `page-${pageNumber}`,
        width: rect.width,
        onScreen:
          rect.width > 0 &&
          rect.bottom > viewport.top &&
          rect.top < viewport.bottom &&
          rect.right > viewport.left &&
          rect.left < viewport.right,
      }
    })
  })
}

/** Waits until the page's canvas is on screen with a width between `minWidth` and `maxWidth`, and returns its width. */
async function waitForCanvasWidth(page, pageNumber, { minWidth = 0, maxWidth = Infinity, timeout = 30_000 } = {}) {
  const handle = await page.waitForFunction(
    ({ pageNumber, minWidth, maxWidth }) => {
      const scroller = document.querySelector('.sidebar-pdf-viewer__scroller')
      const canvas = document.querySelector(`.page[data-page-number="${pageNumber}"] canvas`)
      if (!scroller || !canvas) return false
      const viewport = scroller.getBoundingClientRect()
      const rect = canvas.getBoundingClientRect()
      if (rect.width <= 0 || rect.width < minWidth || rect.width > maxWidth) return false
      const onScreen =
        rect.bottom > viewport.top &&
        rect.top < viewport.bottom &&
        rect.right > viewport.left &&
        rect.left < viewport.right
      return onScreen ? rect.width : false
    },
    { pageNumber, minWidth, maxWidth },
    { timeout },
  )
  return handle.jsonValue()
}

/** Waits until the page's canvas is on screen, optionally with a fraction of its height visible, and returns its rect. */
async function waitForCanvasOnScreen(page, pageNumber, { minVisibleHeight = 0, timeout = 30_000 } = {}) {
  const handle = await page.waitForFunction(
    ({ pageNumber, minVisibleHeight }) => {
      const scroller = document.querySelector('.sidebar-pdf-viewer__scroller')
      const canvas = document.querySelector(`.page[data-page-number="${pageNumber}"] canvas`)
      if (!scroller || !canvas) return false
      const viewport = scroller.getBoundingClientRect()
      const rect = canvas.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      const visibleWidth = Math.min(rect.right, viewport.right) - Math.max(rect.left, viewport.left)
      const visibleHeight = Math.min(rect.bottom, viewport.bottom) - Math.max(rect.top, viewport.top)
      if (visibleWidth <= 0 || visibleHeight <= 0 || visibleHeight < rect.height * minVisibleHeight) return false
      return { width: rect.width, height: rect.height, visibleHeight }
    },
    { pageNumber, minVisibleHeight },
    { timeout },
  )
  return handle.jsonValue()
}

/** Waits until the page's canvas keeps one width for 300 ms, close to `expected` when given, and returns that width. */
async function settledCanvasWidth(page, pageNumber, expected) {
  const id = `page-${pageNumber}`
  const deadline = performance.now() + 30_000
  let width = 0
  let since = performance.now()
  while (performance.now() < deadline) {
    const current = (await renderedCanvases(page)).find((canvas) => canvas.id === id)?.width ?? 0
    if (current !== width) {
      width = current
      since = performance.now()
    }
    const asExpected = !expected || Math.abs(width / expected - 1) <= ZOOM_TOLERANCE
    if (width > 0 && asExpected && performance.now() - since >= 300) return width
    await page.waitForTimeout(50)
  }
  throw new Error(`Page ${pageNumber} did not settle at fit width ${expected ?? ''} (last width ${width})`)
}

/** Arms an in-page observer that zooms in shortly after the page label shows the last page. */
async function armLastPageZoomIn(page, pages) {
  const lastLabel = `${pages} / ${pages}`
  await page.evaluate(
    ({ lastLabel, delayMs }) => {
      const viewer = document.querySelector('.sidebar-pdf-viewer')
      const bar = viewer?.firstElementChild
      if (!viewer || !bar) throw new Error('PDF viewer navigation bar is missing')
      const label = () =>
        [...bar.querySelectorAll('span')].find((span) => /^\d+ \/ \d+$/.test(span.textContent?.trim() ?? ''))
      const observer = new MutationObserver(() => {
        if (label()?.textContent?.trim() !== lastLabel) return
        observer.disconnect()
        // A page jump lands in one step. If jumps scrolled with an animation again, it would run for 400 ms from
        // about this label change, so this delay lands mid-scroll. A click sent through Playwright takes a round
        // trip that can outlast the animation, so the zoom is dispatched inside the page.
        setTimeout(() => {
          const zoomIn = [...viewer.querySelectorAll('button')].find(
            (button) => button.getAttribute('aria-label') === 'Zoom in',
          )
          if (!zoomIn) throw new Error('Zoom in button is missing')
          zoomIn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
          zoomIn.click()
        }, delayMs)
      })
      observer.observe(bar, { childList: true, characterData: true, subtree: true })
    },
    { lastLabel, delayMs: LAST_PAGE_ZOOM_DELAY_MS },
  )
}

/** Asserts the last page stays in place and is zoomed about `ZOOM_STEP` times wider than `referenceWidth`. */
async function assertZoomedLastPage(page, pages, lastPage, referenceWidth) {
  await page.waitForTimeout(600)
  assert.equal(await pageLabel(page, /^\d+ \/ \d+$/).innerText(), lastPage, 'Zoom in moved to another page')
  const canvas = (await renderedCanvases(page)).find(({ id }) => id === `page-${pages}`)
  assert(canvas, 'Last page canvas is missing')
  assert(canvas.onScreen, 'Zoom in moved the last page off screen')
  const ratio = canvas.width / referenceWidth
  assert(
    Math.abs(ratio - ZOOM_STEP) <= ZOOM_TOLERANCE,
    `Zoom in changed the page width ${ratio.toFixed(3)} times, expected about ${ZOOM_STEP}`,
  )
}

async function describeViewer(page) {
  const alert = await page
    .locator('.sidebar-pdf-viewer [role="alert"]')
    .innerText({ timeout: 300 })
    .catch(() => '')
  const alertText = alert ? `, alert "${alert.replace(/\s+/g, ' ').trim()}"` : ''
  try {
    const label = await pageLabel(page, /^\d+ \/ \d+$/).innerText({ timeout: 1_000 })
    const visible = (await renderedCanvases(page)).filter(({ onScreen }) => onScreen)
    return `page label "${label}", visible canvases ${visible.map(({ id, width }) => `${id} (${width}px)`).join(', ') || 'none'}${alertText}`
  } catch (error) {
    return `viewer state unavailable: ${error instanceof Error ? error.message : String(error)}${alertText}`
  }
}

/** Creates the browser context and reports the trace, runtime errors and metrics shared by PDF scenarios. */
async function runPdfScenario(browser, pageUrl, { label, pages, bytes, runScenario, allowFailures = false }) {
  const url = new URL(pageUrl)
  url.searchParams.set('largePages', String(pages))
  const metrics = {
    browser: browser.browserType().name(),
    version: browser.version(),
    pages,
    bytes,
    loadMs: null,
    rounds: [],
    error: null,
  }
  const state = { stage: 'load', activePage: null }
  const runtimeErrors = []

  await rm(TRACE_PATH, { force: true })
  const context = await browser.newContext({ viewport: VIEWPORT })
  await context.tracing.start({ screenshots: true, snapshots: true })
  try {
    const page = await context.newPage()
    state.activePage = page
    await observePage(page, runtimeErrors, { allowFailures })
    await runScenario({ page, url, metrics, state, runtimeErrors })
    assert.equal(runtimeErrors.length, 0, runtimeErrors.join('\n'))
    await context.tracing.stop()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    metrics.error = `${state.stage}: ${message}; ${await describeViewer(state.activePage)}`
    if (runtimeErrors.length > 0) metrics.error += `; runtime errors: ${runtimeErrors.join(' | ')}`
    await context.tracing.stop({ path: TRACE_PATH })
    console.log(`Playwright trace: ${TRACE_PATH}`)
    throw new Error(`${label} failed: ${metrics.error}`, { cause: error })
  } finally {
    console.log(`PDF metrics ${JSON.stringify(metrics)}`)
    await context.close()
  }
}

/** Zooming in right after a jump to the last page of a long PDF keeps that page on screen, 1.2 times as wide. */
async function checkLargePdf(browser, pageUrl) {
  const { pages, body } = await loadLargePdf()

  await runPdfScenario(browser, pageUrl, {
    label: 'Large PDF smoke',
    pages,
    bytes: body.length,
    runScenario: async ({ page, url, metrics, state }) => {
      const lastPage = `${pages} / ${pages}`
      await page.route(new URL('/large-smoke.pdf', url).href, (route) =>
        route.fulfill({ contentType: 'application/pdf', body }),
      )
      const loadStart = performance.now()
      await page.goto(url.href, { waitUntil: 'domcontentloaded' })
      await pageLabel(page, `1 / ${pages}`).waitFor()
      await waitForCanvasWidth(page, 1)
      metrics.loadMs = Math.round(performance.now() - loadStart)

      const fitButton = page.getByLabel('Fit PDF to width')
      let fitWidth
      for (let index = 0; index < ZOOM_ROUNDS; index++) {
        state.stage = `round ${index + 1}`
        const round = { jumpMs: null, zoomMs: null }
        metrics.rounds.push(round)

        await clickCitation(page, 2)
        await pageLabel(page, `2 / ${pages}`).waitFor()
        if (await fitButton.isEnabled()) await fitButton.click()
        fitWidth = await settledCanvasWidth(page, 2, fitWidth)

        await armLastPageZoomIn(page, pages)
        const jumpStart = performance.now()
        await clickCitation(page, pages)
        const zoomedWidth = fitWidth * ZOOM_STEP
        const width = await waitForCanvasWidth(page, pages, {
          minWidth: zoomedWidth * (1 - ZOOM_TOLERANCE),
          maxWidth: zoomedWidth * (1 + ZOOM_TOLERANCE),
        })
        round.jumpMs = Math.round(performance.now() - jumpStart)
        await assertZoomedLastPage(page, pages, lastPage, fitWidth)

        const zoomStart = performance.now()
        await page.getByRole('button', { name: 'Zoom in', exact: true }).click()
        const nextZoomWidth = width * ZOOM_STEP
        await waitForCanvasWidth(page, pages, {
          minWidth: nextZoomWidth * (1 - ZOOM_TOLERANCE),
          maxWidth: nextZoomWidth * (1 + ZOOM_TOLERANCE),
        })
        round.zoomMs = Math.round(performance.now() - zoomStart)
        await assertZoomedLastPage(page, pages, lastPage, width)
      }
    },
  })
}

/** A 360 px panel fits several 75-page 16:9 landscape pages on screen at once; paging and zoom keep the target page. */
async function checkShortPages(browser, pageUrl) {
  const { pages, body } = await generatePdf(SHORT_PDF_PAGES, SHORT_PDF_PAGE_SIZE)

  await runPdfScenario(browser, pageUrl, {
    label: 'Short-page PDF smoke',
    pages,
    bytes: body.length,
    runScenario: async ({ page, url, metrics, state }) => {
      url.searchParams.set('panelWidth', String(NARROW_PANEL_WIDTH))
      await page.route(new URL('/large-smoke.pdf', url).href, (route) =>
        route.fulfill({ contentType: 'application/pdf', body }),
      )
      const loadStart = performance.now()
      await page.goto(url.href, { waitUntil: 'domcontentloaded' })
      await pageLabel(page, `1 / ${pages}`).waitFor()
      await waitForCanvasOnScreen(page, 1)
      metrics.loadMs = Math.round(performance.now() - loadStart)

      const previousButton = page.getByLabel('Previous page')
      const nextButton = page.getByLabel('Next page')
      const lastPageLabel = `${pages} / ${pages}`

      state.stage = 'a: p.2 to p.75'
      await clickCitation(page, 2)
      await pageLabel(page, `2 / ${pages}`).waitFor()
      await clickCitation(page, pages)
      const lastLabel = pageLabel(page, lastPageLabel)
      await lastLabel.waitFor()
      assert.equal(await lastLabel.innerText(), lastPageLabel, 'Narrow panel did not show the last page')
      assert(await nextButton.isDisabled(), 'Next page is enabled on the last page')
      await waitForCanvasOnScreen(page, pages)
      await page.waitForTimeout(600)
      assert.equal(await lastLabel.innerText(), lastPageLabel, 'Narrow panel left the last page after settling')
      assert(await nextButton.isDisabled(), 'Next page became enabled on the last page')

      for (const targetPage of [74, 73, 72, 71]) {
        state.stage = `b: previous page ${targetPage}`
        await previousButton.click()
        await pageLabel(page, `${targetPage} / ${pages}`).waitFor()
        await waitForCanvasOnScreen(page, targetPage)
      }

      state.stage = 'c: p.2'
      await clickCitation(page, 2)
      await pageLabel(page, `2 / ${pages}`).waitFor()
      await waitForCanvasOnScreen(page, 2)
      for (const targetPage of [3, 4, 5, 6]) {
        state.stage = `c: next page ${targetPage}`
        await nextButton.click()
        await pageLabel(page, `${targetPage} / ${pages}`).waitFor()
        await waitForCanvasOnScreen(page, targetPage)
      }

      state.stage = 'd: p.73'
      await clickCitation(page, 73)
      await pageLabel(page, `73 / ${pages}`).waitFor()
      await page.waitForTimeout(1000)
      let width = (await waitForCanvasOnScreen(page, 73)).width
      for (let round = 1; round <= 4; round++) {
        state.stage = `d: p.73 zoom ${round}`
        await page.getByRole('button', { name: 'Zoom in', exact: true }).click()
        const expectedWidth = width * ZOOM_STEP
        await waitForCanvasWidth(page, 73, {
          minWidth: expectedWidth * (1 - ZOOM_TOLERANCE),
          maxWidth: expectedWidth * (1 + ZOOM_TOLERANCE),
        })
        await page.waitForTimeout(600)
        assert.equal(
          await pageLabel(page, /^\d+ \/ \d+$/).innerText(),
          `73 / ${pages}`,
          'Zoom in moved to another page',
        )
        const canvas = await waitForCanvasOnScreen(page, 73, { minVisibleHeight: 0.5 })
        width = canvas.width
      }

      state.stage = 'e: fit width'
      await page.getByLabel('Fit PDF to width').click()
      await page.waitForFunction(() => document.querySelector('[aria-label="Fit PDF to width"]')?.disabled === true)

      state.stage = 'e: p.75'
      await clickCitation(page, pages)
      const finalLabel = pageLabel(page, lastPageLabel)
      await finalLabel.waitFor()
      await waitForCanvasOnScreen(page, pages)
      const fitWidth = await settledCanvasWidth(page, pages)

      state.stage = 'e: p.75 zoom'
      await page.getByRole('button', { name: 'Zoom in', exact: true }).click()
      const zoomedWidth = fitWidth * ZOOM_STEP
      await waitForCanvasWidth(page, pages, {
        minWidth: zoomedWidth * (1 - ZOOM_TOLERANCE),
        maxWidth: zoomedWidth * (1 + ZOOM_TOLERANCE),
      })
      await page.waitForTimeout(600)
      assert.equal(await pageLabel(page, /^\d+ \/ \d+$/).innerText(), lastPageLabel, 'Zoom in moved off the last page')
      await waitForCanvasOnScreen(page, pages)
    },
  })
}

/** Waits for the page canvas to reach `referenceWidth * ratio` and asserts the measured ratio. */
async function assertCanvasWidthRatio(page, pageNumber, referenceWidth, ratio, message) {
  const expected = referenceWidth * ratio
  const width = await waitForCanvasWidth(page, pageNumber, {
    minWidth: expected * (1 - ZOOM_TOLERANCE),
    maxWidth: expected * (1 + ZOOM_TOLERANCE),
  })
  const actual = width / referenceWidth
  assert(
    Math.abs(actual - ratio) <= ZOOM_TOLERANCE,
    `${message}: width ${width}px is ${actual.toFixed(3)} times ${referenceWidth}px, expected ${ratio}`,
  )
  return width
}

/**
 * Starts a same-page-compatible PDF server that streams full responses slowly and answers byte-range requests
 * with 206. PDF.js then reads the xref and page data through range requests instead of one buffered response.
 * Setting `missing` makes every new request return 404 with the same CORS headers, so PDF.js reports the
 * replacement inside the same origin as the earlier range responses.
 */
async function startStreamingPdfServer(allowOrigin) {
  const state = { body: Buffer.alloc(0), missing: false, stats: { rangeRequests: 0 } }
  const server = createHttpServer((request, response) => {
    const headers = {
      'Access-Control-Allow-Origin': allowOrigin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Headers': 'Range',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Accept-Ranges': 'bytes',
      'Content-Type': 'application/pdf',
      'Cache-Control': 'no-store',
      Vary: 'Origin',
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, headers)
      response.end()
      return
    }
    if (state.missing) {
      response.writeHead(404, { ...headers, 'Content-Type': 'text/plain' })
      response.end('Not found')
      return
    }
    const body = state.body
    if (request.method === 'HEAD') {
      response.writeHead(200, { ...headers, 'Content-Length': String(body.length) })
      response.end()
      return
    }
    const range = request.headers.range
    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range)
      if (!match) {
        response.writeHead(416, { ...headers, 'Content-Range': `bytes */${body.length}` })
        response.end()
        return
      }
      const start = Number(match[1])
      const end = match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1
      if (start > end || start >= body.length) {
        response.writeHead(416, { ...headers, 'Content-Range': `bytes */${body.length}` })
        response.end()
        return
      }
      state.stats.rangeRequests += 1
      response.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${body.length}`,
        'Content-Length': String(end - start + 1),
      })
      response.end(body.subarray(start, end + 1))
      return
    }
    response.writeHead(200, { ...headers, 'Content-Length': String(body.length) })
    const chunkSize = 32 * 1024
    let offset = Math.min(chunkSize, body.length)
    response.write(body.subarray(0, offset))
    const timer = setInterval(() => {
      if (response.destroyed || response.writableEnded) {
        clearInterval(timer)
        return
      }
      if (offset >= body.length) {
        clearInterval(timer)
        response.end()
        return
      }
      const next = body.subarray(offset, Math.min(offset + chunkSize, body.length))
      offset += next.length
      response.write(next)
    }, 90)
    response.on('close', () => clearInterval(timer))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    state,
    url: `http://127.0.0.1:${address.port}/large-smoke.pdf`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

/** Fulfills a PDF route with Range support: 206 with Content-Range, Accept-Ranges and Content-Length. */
function fulfillPdfRoute(route, body, stats) {
  const request = route.request()
  const headers = { 'Accept-Ranges': 'bytes', 'Content-Type': 'application/pdf' }
  if (request.method() === 'HEAD') {
    return route.fulfill({ status: 200, headers: { ...headers, 'Content-Length': String(body.length) } })
  }
  const range = request.headers()['range']
  if (!range) {
    return route.fulfill({
      status: 200,
      headers: { ...headers, 'Content-Length': String(body.length) },
      body,
    })
  }
  const match = /^bytes=(\d+)-(\d*)$/.exec(range)
  if (!match) {
    return route.fulfill({ status: 416, headers: { ...headers, 'Content-Range': `bytes */${body.length}` } })
  }
  const start = Number(match[1])
  const end = match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1
  if (start > end || start >= body.length) {
    return route.fulfill({ status: 416, headers: { ...headers, 'Content-Range': `bytes */${body.length}` } })
  }
  if (stats) stats.rangeRequests += 1
  return route.fulfill({
    status: 206,
    headers: {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${body.length}`,
      'Content-Length': String(end - start + 1),
    },
    body: body.subarray(start, end + 1),
  })
}

/** Serves the PDF.js worker script from memory in the operation and failure scenarios to shorten their runtime. */
let workerScriptBody
async function serveWorkerScript(page) {
  workerScriptBody ??= await readFile(path.join(PROJECT_ROOT, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs'))
  await page.route(
    (candidate) => candidate.search === '' && candidate.pathname.endsWith('/pdf.worker.min.mjs'),
    (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: workerScriptBody }),
  )
}

/** Paging, citation jumps, zoom ratios, text selection, blank-area panning, Ctrl+wheel zoom and start-page restore. */
async function checkOperations(browser, pageUrl) {
  const started = performance.now()
  const { pages, body } = await generateTextPdf(OPERATIONS_PDF_PAGES, OPERATIONS_PDF_PAGE_SIZE)

  await runPdfScenario(browser, pageUrl, {
    label: 'PDF operations smoke',
    pages,
    bytes: body.length,
    runScenario: async ({ page, url, metrics, state }) => {
      await page.route(new URL('/large-smoke.pdf', url).href, (route) =>
        route.fulfill({ contentType: 'application/pdf', body }),
      )
      await serveWorkerScript(page)
      await page.goto(url.href, { waitUntil: 'domcontentloaded' })
      const label = (text) => pageLabel(page, text)
      await label(`1 / ${pages}`).waitFor()
      await waitForCanvasOnScreen(page, 1)
      const previousButton = page.getByRole('button', { name: 'Previous page', exact: true })
      const nextButton = page.getByRole('button', { name: 'Next page', exact: true })

      state.stage = 'navigation'
      assert(await previousButton.isDisabled(), 'Previous page is enabled on the first page')
      assert(await nextButton.isEnabled(), 'Next page is disabled on the first page')
      await nextButton.click()
      await label(`2 / ${pages}`).waitFor()
      await waitForCanvasOnScreen(page, 2)
      assert(await previousButton.isEnabled(), 'Previous page is disabled on page 2')
      await previousButton.click()
      await label(`1 / ${pages}`).waitFor()
      await waitForCanvasOnScreen(page, 1)
      assert(await previousButton.isDisabled(), 'Previous page became enabled on page 1')
      state.stage = 'keyboard paging'
      const canvasCenter = await page.evaluate(() => {
        const canvas = document.querySelector('.page[data-page-number="1"] canvas')
        const scrollerElement = document.querySelector('.sidebar-pdf-viewer__scroller')
        if (!canvas || !scrollerElement) return null
        const rect = canvas.getBoundingClientRect()
        const viewport = scrollerElement.getBoundingClientRect()
        const left = Math.max(rect.left, viewport.left)
        const right = Math.min(rect.right, viewport.right)
        const top = Math.max(rect.top, viewport.top)
        const bottom = Math.min(rect.bottom, viewport.bottom)
        if (right <= left || bottom <= top) return null
        return { x: (left + right) / 2, y: (top + bottom) / 2 }
      })
      assert(canvasCenter, 'Page 1 canvas is not visible for keyboard paging')
      await page.mouse.move(canvasCenter.x, canvasCenter.y)
      for (const [key, targetPage] of [
        ['PageDown', 2],
        ['Alt+ArrowDown', 3],
        ['PageUp', 2],
        ['Alt+ArrowUp', 1],
      ]) {
        await page.keyboard.press(key)
        await label(`${targetPage} / ${pages}`).waitFor()
        await waitForCanvasOnScreen(page, targetPage)
        state.stage = `keyboard paging ${key}`
      }
      await page.keyboard.press('PageUp')
      await page.waitForTimeout(150)
      assert.equal(
        await pageLabel(page, /^\d+ \/ \d+$/).innerText(),
        `1 / ${pages}`,
        'PageUp moved before the first page',
      )
      state.stage = 'citation jump'
      await clickCitation(page, 2)
      await label(`2 / ${pages}`).waitFor()
      await waitForCanvasOnScreen(page, 2)
      await clickCitation(page, pages)
      await label(`${pages} / ${pages}`).waitFor()
      await waitForCanvasOnScreen(page, pages)
      assert(await nextButton.isDisabled(), 'Next page is enabled on the last page')
      assert(await previousButton.isEnabled(), 'Previous page is disabled on the last page')
      state.stage = 'zoom ratios'
      await clickCitation(page, 2)
      await label(`2 / ${pages}`).waitFor()
      await waitForCanvasOnScreen(page, 2)
      const fitButton = page.getByRole('button', { name: 'Fit PDF to width', exact: true })
      const zoomInButton = page.getByRole('button', { name: 'Zoom in', exact: true })
      const zoomOutButton = page.getByRole('button', { name: 'Zoom out', exact: true })
      const fitWidth = await settledCanvasWidth(page, 2)
      assert(await fitButton.isDisabled(), 'Fit PDF to width is enabled at fit width')
      await zoomInButton.click()
      await assertCanvasWidthRatio(page, 2, fitWidth, ZOOM_STEP, 'Zoom in')
      assert(await fitButton.isEnabled(), 'Fit PDF to width stays disabled after zoom in')
      await zoomOutButton.click()
      await assertCanvasWidthRatio(page, 2, fitWidth, 1, 'Zoom out')
      await zoomInButton.click()
      await assertCanvasWidthRatio(page, 2, fitWidth, ZOOM_STEP, 'Second zoom in')
      await fitButton.click()
      await assertCanvasWidthRatio(page, 2, fitWidth, 1, 'Fit PDF to width')
      await page.waitForFunction(() => document.querySelector('[aria-label="Fit PDF to width"]')?.disabled === true)
      state.stage = 'text selection'
      const scroller = page.locator('.sidebar-pdf-viewer__scroller')
      const textBox = await page.waitForFunction(() => {
        const scrollerElement = document.querySelector('.sidebar-pdf-viewer__scroller')
        if (!scrollerElement) return null
        const viewport = scrollerElement.getBoundingClientRect()
        const spans = [
          ...document.querySelectorAll('.page[data-page-number="2"] .textLayer span[role="presentation"]'),
        ]
        for (const span of spans) {
          if ((span.textContent ?? '').trim().length < 4) continue
          const rect = span.getBoundingClientRect()
          if (rect.width < 24 || rect.height < 5) continue
          if (
            rect.top >= viewport.top + 4 &&
            rect.bottom <= viewport.bottom - 4 &&
            rect.left >= viewport.left &&
            rect.right <= viewport.right
          ) {
            return { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
          }
        }
        return null
      })
      const box = await textBox.jsonValue()
      const scrollBeforeTextDrag = await scroller.evaluate((el) => el.scrollTop)
      await page.evaluate(() => window.getSelection()?.removeAllRanges())
      await page.mouse.move(box.x + box.width * 0.15, box.y + box.height / 2)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width * 0.85, box.y + box.height / 2, { steps: 10 })
      await page.mouse.up()
      const selectedText = await page.evaluate(() => window.getSelection()?.toString() ?? '')
      const scrollAfterTextDrag = await scroller.evaluate((el) => el.scrollTop)
      assert(selectedText.trim().length > 0, 'Dragging over text selected no text')
      assert.equal(scrollAfterTextDrag, scrollBeforeTextDrag, 'Dragging over text moved the scroller')
      state.stage = 'blank pan'
      const blankPoint = await page.waitForFunction(() => {
        const scrollerElement = document.querySelector('.sidebar-pdf-viewer__scroller')
        const pageElement = document.querySelector('.page[data-page-number="2"]')
        if (!scrollerElement || !pageElement) return null
        const viewport = scrollerElement.getBoundingClientRect()
        const pageRect = pageElement.getBoundingClientRect()
        const top = Math.max(pageRect.top, viewport.top)
        const bottom = Math.min(pageRect.bottom, viewport.bottom)
        if (bottom - top < 160) return null
        const x = Math.min(pageRect.right - 12, viewport.right - 12)
        for (const fraction of [0.5, 0.35, 0.65, 0.25, 0.75]) {
          const y = top + (bottom - top) * fraction
          const element = document.elementFromPoint(x, y)
          if (!element || element.closest('span[role="presentation"]')) continue
          if (element.closest('button, a, input, textarea, select')) continue
          if (!element.closest('.page')) continue
          return { x, y }
        }
        return null
      })
      const point = await blankPoint.jsonValue()
      const scrollBeforePan = await scroller.evaluate((el) => el.scrollTop)
      await page.mouse.move(point.x, point.y)
      await page.mouse.down()
      await page.mouse.move(point.x, point.y - 120, { steps: 12 })
      await page.mouse.up()
      const scrollAfterPan = await scroller.evaluate((el) => el.scrollTop)
      const panSelection = await page.evaluate(() => window.getSelection()?.toString() ?? '')
      assert(
        scrollAfterPan > scrollBeforePan + 60,
        `Dragging blank area did not pan (scrollTop ${scrollBeforePan} -> ${scrollAfterPan})`,
      )
      assert.equal(panSelection.trim(), '', 'Dragging blank area left a text selection')
      state.stage = 'ctrl+wheel zoom'
      const wheelBase = await settledCanvasWidth(page, 2)
      const center = await scroller.evaluate((el) => {
        const rect = el.getBoundingClientRect()
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      })
      await page.mouse.move(center.x, center.y)
      await page.keyboard.down('Control')
      await page.mouse.wheel(0, -100)
      await page.keyboard.up('Control')
      await assertCanvasWidthRatio(page, 2, wheelBase, ZOOM_STEP, 'Ctrl+wheel up')
      await page.keyboard.down('Control')
      await page.mouse.wheel(0, 100)
      await page.keyboard.up('Control')
      await assertCanvasWidthRatio(page, 2, wheelBase, 1, 'Ctrl+wheel down')
      state.stage = 'startPage restore'
      url.searchParams.set('startPage', '7')
      await page.goto(url.href, { waitUntil: 'domcontentloaded' })
      await label(`7 / ${pages}`).waitFor()
      await waitForCanvasOnScreen(page, 7)
      await page.waitForTimeout(250)
      assert.equal(
        await pageLabel(page, /^\d+ \/ \d+$/).innerText(),
        `7 / ${pages}`,
        'startPage did not stay on page 7',
      )
      metrics.elapsedMs = Math.round(performance.now() - started)
    },
  })
}

/** A /Rotate 90 page keeps its text layer over the drawn glyphs, so dragging on the visible text selects it. */
async function checkRotatedText(browser, pageUrl) {
  const { body } = await generateRotatedTextPdf()

  await runPdfScenario(browser, pageUrl, {
    label: 'Rotated text smoke',
    pages: 1,
    bytes: body.length,
    runScenario: async ({ page, url, state }) => {
      await page.route(new URL('/large-smoke.pdf', url).href, (route) =>
        route.fulfill({ contentType: 'application/pdf', body }),
      )
      await serveWorkerScript(page)
      await page.goto(url.href, { waitUntil: 'domcontentloaded' })
      await pageLabel(page, '1 / 1').waitFor()
      await waitForCanvasOnScreen(page, 1)

      state.stage = 'glyph pixel bounds'
      const textBoundsHandle = await page.waitForFunction(() => {
        const canvas = document.querySelector('.page[data-page-number="1"] canvas')
        if (!(canvas instanceof HTMLCanvasElement) || canvas.width === 0) return null
        const context = canvas.getContext('2d')
        if (!context) return null
        const { width, height } = canvas
        const { data } = context.getImageData(0, 0, width, height)
        let minX = width
        let minY = height
        let maxX = -1
        let maxY = -1
        for (let y = 0; y < height; y += 1) {
          for (let x = 0; x < width; x += 1) {
            const index = (y * width + x) * 4
            if (data[index + 3] === 0) continue
            if (data[index] + data[index + 1] + data[index + 2] >= 400) continue
            if (x < minX) minX = x
            if (x > maxX) maxX = x
            if (y < minY) minY = y
            if (y > maxY) maxY = y
          }
        }
        if (maxX < minX || maxY < minY || maxX - minX < 20) return null
        const rect = canvas.getBoundingClientRect()
        const viewport = document.querySelector('.sidebar-pdf-viewer__scroller')?.getBoundingClientRect()
        if (!viewport || rect.width <= 0 || rect.height <= 0) return null
        const scaleX = rect.width / width
        const scaleY = rect.height / height
        const bounds = {
          left: rect.left + minX * scaleX,
          right: rect.left + (maxX + 1) * scaleX,
          top: rect.top + minY * scaleY,
          bottom: rect.top + (maxY + 1) * scaleY,
        }
        const onScreen =
          bounds.top >= viewport.top &&
          bounds.bottom <= viewport.bottom &&
          bounds.left >= viewport.left &&
          bounds.right <= viewport.right
        return onScreen ? bounds : null
      }, undefined, { timeout: 30_000 })
      const bounds = await textBoundsHandle.jsonValue()
      state.stage = 'drag over glyph pixels'
      await page.evaluate(() => window.getSelection()?.removeAllRanges())
      const y = (bounds.top + bounds.bottom) / 2
      await page.mouse.move(bounds.left + 1, y)
      await page.mouse.down()
      await page.mouse.move(bounds.right + 2, y, { steps: 12 })
      await page.mouse.up()
      const selected = await page.evaluate(() => window.getSelection()?.toString().trim() ?? '')
      assert.equal(selected, 'Chapter 1', `Dragging over the rotated glyphs selected "${selected}"`)
    },
  })
}

/** Load failures show their reasons and Retry recovers; a range-loaded file replaced by 404 retries at the last page. */
async function checkFailures(browser, pageUrl) {
  const started = performance.now()
  const small = await generateTextPdf(FAILURE_PDF_PAGES, FAILURE_PDF_PAGE_SIZE)
  const long = await generateTextPdf(RANGE_PDF_PAGES, RANGE_PDF_PAGE_SIZE, {
    noiseBytes: RANGE_PDF_MIN_BYTES,
  })
  const stream = await startStreamingPdfServer(new URL(pageUrl).origin)

  try {
    await runPdfScenario(browser, pageUrl, {
      label: 'PDF failure smoke',
      pages: small.pages,
      bytes: small.body.length,
      allowFailures: true,
      runScenario: async ({ page, url, metrics, state }) => {
        const routeState = { mode: 'notFound', body: small.body, stats: { rangeRequests: 0 } }
        await page.route(new URL('/large-smoke.pdf', url).href, (route) => {
          if (routeState.mode === 'notFound') {
            return route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' })
          }
          if (routeState.mode === 'damaged') {
            return route.fulfill({ status: 200, contentType: 'application/pdf', body: 'This is not a PDF file' })
          }
          if (routeState.mode === 'network') return route.abort('failed')
          if (routeState.mode === 'stream') return route.continue({ url: stream.url })
          return fulfillPdfRoute(route, routeState.body, routeState.stats)
        })
        await serveWorkerScript(page)
        const alert = page.locator('.sidebar-pdf-viewer [role="alert"]')
        const retry = page.locator('.sidebar-pdf-viewer').getByRole('button', { name: 'Retry', exact: true })
        const reloadViewer = (pages) =>
          page.evaluate(
            (nextPages) =>
              window.dispatchEvent(
                new CustomEvent('pdf-smoke-reload', { detail: nextPages ? { pages: nextPages } : {} }),
              ),
            pages,
          )

        const recoverToFirstPage = async (mode, reason, { remount = false, pages } = {}) => {
          state.stage = `${mode} failure`
          routeState.mode = mode
          if (remount) await reloadViewer(pages)
          else await page.goto(url.href, { waitUntil: 'domcontentloaded' })
          await alert.waitFor()
          await alert.getByText(reason, { exact: false }).waitFor()
          routeState.mode = 'pdf'
          await retry.click()
          await pageLabel(page, `1 / ${small.pages}`).waitFor()
          await waitForCanvasOnScreen(page, 1)
        }
        await recoverToFirstPage('notFound', FAILURE_REASONS.notFound)
        await recoverToFirstPage('damaged', FAILURE_REASONS.damaged, { remount: true })
        await recoverToFirstPage('network', FAILURE_REASONS.network, { remount: true })

        state.stage = 'range file replacement'
        stream.state.body = long.body
        stream.state.stats.rangeRequests = 0
        routeState.mode = 'stream'
        await reloadViewer(long.pages)
        await pageLabel(page, `1 / ${long.pages}`).waitFor()
        await waitForCanvasOnScreen(page, 1)
        assert(stream.state.stats.rangeRequests > 0, 'Long PDF did not request byte ranges')
        stream.state.missing = true
        await clickCitation(page, long.pages)
        await alert.waitFor()
        await alert.getByText(FAILURE_REASONS.notFound, { exact: false }).waitFor()
        stream.state.missing = false
        await retry.click()
        await pageLabel(page, `${long.pages} / ${long.pages}`).waitFor()
        await waitForCanvasOnScreen(page, long.pages)
        await page.waitForTimeout(250)
        assert.equal(
          await pageLabel(page, /^\d+ \/ \d+$/).innerText(),
          `${long.pages} / ${long.pages}`,
          'Retry did not stay on the last page',
        )
        metrics.elapsedMs = Math.round(performance.now() - started)
      },
    })
  } finally {
    await stream.close()
  }
}

let browser
let server

try {
  let origin = process.env.PDF_SMOKE_BASE_URL?.replace(/\/$/, '')
  let pagePath = process.env.PDF_SMOKE_PAGE_PATH ?? '/e2e/pdf-viewer-smoke.html'

  if (!origin) {
    const { startViteServer } = await import('./vite-server.mjs')
    const started = await startViteServer({
      root: PROJECT_ROOT,
      warmup: ['e2e/pdf-viewer-smoke.tsx'],
    })
    server = started.server
    origin = started.baseURL
  }
  if (!pagePath.startsWith('/')) pagePath = `/${pagePath}`

  browser = await launchBrowser()
  const page = await browser.newPage({ viewport: VIEWPORT })
  const { runtimeErrors, workerResponses } = await observePage(page)
  await page.goto(`${origin}${pagePath}`, { waitUntil: 'networkidle' })

  const canvas = page.locator('.sidebar-pdf-viewer__scroller .page[data-page-number="1"] canvas').first()
  try {
    await canvas.waitFor({ state: 'visible', timeout: 30_000 })
  } catch (error) {
    const bodyText = await page
      .locator('body')
      .innerText()
      .catch(() => '<unavailable>')
    const diagnostics = JSON.stringify({ url: page.url(), runtimeErrors, workerResponses, bodyText }, null, 2)
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\nPDF smoke diagnostics:\n${diagnostics}`,
      { cause: error },
    )
  }
  await page.waitForFunction(() => {
    const element = document.querySelector(
      '.sidebar-pdf-viewer__scroller .page[data-page-number="1"] canvas',
    )
    return element instanceof HTMLCanvasElement && element.width > 0 && element.height > 0
  })
  await page.getByText('1 / 4', { exact: true }).waitFor()

  const citationPill = page.getByRole('button', { name: 'p.2' })
  await citationPill.waitFor()
  assert.equal(await citationPill.getAttribute('data-citation-hash'), 'be1eb014')
  assert.equal(await citationPill.getAttribute('data-citation-page'), '2')
  assert.equal(await citationPill.getAttribute('data-citation-label'), 'p.2')
  await citationPill.click()
  await page.getByText('2 / 4', { exact: true }).waitFor()
  await page.getByLabel('Zoom in').click()
  await page.mouse.move(1000, 40)
  await page.waitForTimeout(300)

  if (process.env.PDF_SMOKE_SCREENSHOT_PATH) {
    await page.screenshot({ path: process.env.PDF_SMOKE_SCREENSHOT_PATH, fullPage: true })
  }

  assert(workerResponses.length > 0, 'PDF.js worker was not requested')
  assert(
    workerResponses.every(({ url }) => new URL(url).origin === origin && url.includes('.mjs')),
    `PDF.js worker must be a same-origin .mjs asset: ${workerResponses.map(({ url }) => url).join(', ')}`,
  )
  assert(
    workerResponses.every(({ contentType }) => /^(application|text)\/javascript(?:;|$)/i.test(contentType)),
    `PDF.js module worker must use a JavaScript MIME type: ${workerResponses
      .map(({ contentType }) => contentType)
      .join(', ')}`,
  )
  assert.equal(runtimeErrors.length, 0, runtimeErrors.join('\n'))

  console.log(
    `PDF viewer smoke passed: imported note citation p.2 rendered and jumped to PDF page 2, zoom, worker=${workerResponses[0].url}, content-type=${workerResponses[0].contentType}`,
  )
  await page.close()

  await checkLargePdf(browser, `${origin}${pagePath}`)
  await checkShortPages(browser, `${origin}${pagePath}`)
  await checkOperations(browser, `${origin}${pagePath}`)
  await checkRotatedText(browser, `${origin}${pagePath}`)
  await checkFailures(browser, `${origin}${pagePath}`)
} finally {
  await browser?.close()
  await server?.close()
}
