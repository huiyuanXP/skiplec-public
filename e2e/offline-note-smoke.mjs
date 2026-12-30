#!/usr/bin/env node
import './isolated-network.mjs'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import JSZip from 'jszip'
import { PDFDocument } from 'pdf-lib'
import { chromium } from 'playwright'
import { startViteServer } from './vite-server.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'skiplec-offline-smoke-'))
const evidence = process.env.OFFLINE_NOTE_SCREENSHOT_DIR
const pdfFixture = path.join(root, 'backend/tests/fixtures/sample-slides.pdf')
const secondContent =
  '# Batch search notebook\n\nThis note contains the batch-second-needle keyword for index search.\n\nSee <span data-citation data-hash="third" data-page="2">third p.2</span>.\n\n```mermaid\ngraph LR\n  Sense --> Act\n```'
const manifests = {
  'offline-smoke': {
    paper: { original_name: 'Bandits.pdf', hash_name: 'paper.pdf', pages: 4 },
    second: { original_name: 'Appendix.pdf', hash_name: 'second.pdf', pages: 4 },
  },
  'second-smoke': {
    third: { original_name: 'Methods.pdf', hash_name: 'third.pdf', pages: 4 },
    fourth: { original_name: 'Results.pdf', hash_name: 'fourth.pdf', pages: 4 },
  },
}

async function captureScreenshot(page, name, keepPointer = false) {
  if (!evidence) return
  await fs.mkdir(evidence, { recursive: true })
  if (!keepPointer) await page.mouse.move(0, 0)
  await page.locator('.citation-preview').waitFor({ state: 'hidden' })
  await page.screenshot({ path: path.join(evidence, name) })
}

async function parseEmbeddedData(html) {
  const match = html.match(/<script id="offline-note-data"[^>]*>([\s\S]*?)<\/script>/i)
  assert(match, 'offline payload is present')
  return JSON.parse(match[1])
}

async function inspectArchive(filename, copyright) {
  const zip = await JSZip.loadAsync(await fs.readFile(filename))
  const files = Object.keys(zip.files).filter((name) => !zip.files[name].dir)
  const htmlFiles = files.filter((name) => name.endsWith('.html') && name !== 'index.html')
  const pdfFiles = files.filter((name) => name.endsWith('.pdf'))
  assert.equal(files.length, 6)
  assert.equal(htmlFiles.length, 2)
  assert.equal(pdfFiles.length, 2)
  assert.equal(files.at(-1), 'index.html')
  assert(files.includes('readme.md'))
  assert((await zip.file('readme.md').async('string')).includes('Ctrl+K'))
  const expectedPages = copyright ? 1 : 8
  for (const name of pdfFiles) {
    const pdf = await PDFDocument.load(await zip.file(name).async('uint8array'))
    assert.equal(pdf.getPageCount(), expectedPages, `${name} page count`)
  }
  const notes = {}
  for (const name of htmlFiles) {
    const data = await parseEmbeddedData(await zip.file(name).async('string'))
    assert.equal(data.pdfs.length, 2, `${name} source PDF count`)
    assert(data.pdfs.every((pdf) => pdf.file === name.replace(/\.html$/, '.pdf')))
    assert(data.pdfs.every((pdf) => pdf.data === undefined))
    notes[name] = data
  }
  const index = await parseEmbeddedData(await zip.file('index.html').async('string'))
  assert.equal(index.kind, 'index')
  assert.equal(index.notes.length, 2)
  assert.equal(index.copyright, copyright)
  return { zip, index, notes, htmlFiles, pdfFiles }
}

async function extractArchive(zip, directory) {
  await fs.mkdir(directory, { recursive: true })
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue
    await fs.writeFile(path.join(directory, name), await entry.async('nodebuffer'))
  }
}

async function installDirectoryPicker(page, directory) {
  const payload = {}
  for (const name of await fs.readdir(directory)) {
    payload[name] = (await fs.readFile(path.join(directory, name))).toString('base64')
  }
  await page.exposeFunction('__skiplecWritePdf', async (name, encoded) => {
    assert(Object.hasOwn(payload, name) && name.endsWith('.pdf'))
    await fs.writeFile(path.join(directory, name), Buffer.from(encoded, 'base64'))
  })
  await page.addInitScript(
    ({ payload: initialFiles }) => {
      const bytesFor = (value) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
      const files = new Map(
        Object.entries(initialFiles).map(([name, value]) => [name, new File([bytesFor(value)], name)]),
      )
      window.showDirectoryPicker = async () => ({
        queryPermission: async () => 'granted',
        getFileHandle: async (name) => {
          if (!files.has(name)) throw new DOMException('Missing file', 'NotFoundError')
          return {
            getFile: async () => files.get(name),
            createWritable: async () => {
              let pending
              return {
                write: async (blob) => {
                  pending = blob
                },
                close: async () => {
                  const buffer = new Uint8Array(await pending.arrayBuffer())
                  let binary = ''
                  for (const value of buffer) binary += String.fromCharCode(value)
                  await window.__skiplecWritePdf(name, btoa(binary))
                  files.set(name, new File([pending], name, { type: 'application/pdf' }))
                },
              }
            },
          }
        },
      })
    },
    { payload },
  )
}

async function dispatchPdfDrop(page, target, filename) {
  const bytes = (await fs.readFile(filename)).toString('base64')
  await target.evaluate((element, value) => {
    const bytesFor = (encoded) => Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0))
    const file = new File([bytesFor(value)], 'note.pdf', { type: 'application/pdf' })
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(file)
    element.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer }))
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer }))
  }, bytes)
}

let browser
let server
try {
  const started = await startViteServer({ root, warmup: ['e2e/note-download-smoke.tsx'] })
  server = started.server
  const pdf = await fs.readFile(pdfFixture)
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="120"><rect width="360" height="120" fill="#e8e5df"/><text x="24" y="70" font-size="24">Embedded diagram</text></svg>'
  const filename = path.join(temporary, 'note.html')
  const normalZip = path.join(temporary, 'batch-normal.zip')
  const copyrightZip = path.join(temporary, 'batch-copyright.zip')
  const normalDirectory = path.join(temporary, 'normal-batch')
  const copyrightDirectory = path.join(temporary, 'copyright-batch')
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true })
  } catch {
    browser = await chromium.launch({ headless: true })
  }
  const source = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  const pdfRequests = []
  let releaseDownload
  const downloadGate = new Promise((resolve) => {
    releaseDownload = resolve
  })
  await source.route('**/__offline-note-template.html', async (route) => {
    await downloadGate
    await route.continue()
  })
  await source.route('**/api/html_notes/task/**', async (route) => {
    const url = new URL(route.request().url())
    const match = url.pathname.match(/\/task\/([^/]+)\/(.*)$/)
    const taskId = match?.[1]
    const resource = match?.[2] || ''
    const manifest = taskId && manifests[taskId]
    if (resource === 'pdf-manifest' && manifest) return route.fulfill({ json: manifest })
    if (taskId === 'second-smoke' && resource === 'content') {
      return route.fulfill({
        json: { task_id: taskId, content: secondContent, format: 'markdown', version: 1, updated_at: null },
      })
    }
    if (/\.pdf$/i.test(resource)) {
      pdfRequests.push(url.pathname)
      return route.fulfill({ contentType: 'application/pdf', body: pdf })
    }
    if (resource.endsWith('/images/figure.svg')) return route.fulfill({ contentType: 'image/svg+xml', body: svg })
    return route.fulfill({ status: 404 })
  })
  await source.route('https://example.test/external.svg', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: svg,
      headers: { 'Access-Control-Allow-Origin': '*' },
    }),
  )
  await source.goto(`${started.baseURL}/e2e/note-download-smoke.html`)

  await source.getByRole('button', { name: 'Download', exact: true }).click()
  const dialog = source.getByRole('dialog')
  await dialog.waitFor()
  assert(await dialog.locator('input[value="html"]').isChecked())
  await captureScreenshot(source, 'download-dialog-html.png')
  await dialog.locator('input[value="markdown"]').check()
  await captureScreenshot(source, 'download-dialog-markdown.png')
  await dialog.locator('input[value="html"]').check()
  const downloadEvent = source.waitForEvent('download', { timeout: 60000 })
  await dialog.getByRole('button', { name: 'Download', exact: true }).click()
  await dialog.getByRole('button', { name: 'Downloading…', exact: true }).waitFor()
  await captureScreenshot(source, 'download-progress.png')
  releaseDownload()
  const download = await downloadEvent
  assert(download.suggestedFilename().endsWith('.html'))
  await download.saveAs(filename)
  await dialog.waitFor({ state: 'hidden' })

  const batchDialog = async () => {
    await source.getByRole('button', { name: 'Download', exact: true }).click()
    const current = source.getByRole('dialog')
    await current.waitFor()
    await current.locator('input[type="checkbox"]').first().check()
    await current.getByRole('button', { name: 'Select all', exact: true }).click()
    return current
  }
  const normalDialog = await batchDialog()
  assert.equal(await normalDialog.locator('input[type="checkbox"]').count(), 4)
  const normalDownloadEvent = source.waitForEvent('download', { timeout: 60000 })
  await normalDialog.getByRole('button', { name: 'Download', exact: true }).click()
  const normalDownload = await normalDownloadEvent
  assert(normalDownload.suggestedFilename().endsWith('.zip'))
  await normalDownload.saveAs(normalZip)
  await normalDialog.waitFor({ state: 'hidden' })
  const normalArchive = await inspectArchive(normalZip, false)

  const copyrightDialog = await batchDialog()
  const copyright = copyrightDialog.locator('input[aria-label="Copyright mode"]')
  await copyright.check()
  await captureScreenshot(source, 'batch-dialog-copyright-desktop.png')
  await source.setViewportSize({ width: 390, height: 844 })
  await captureScreenshot(source, 'batch-dialog-copyright-mobile.png')
  const requestCountBeforeCopyright = pdfRequests.length
  const copyrightDownloadEvent = source.waitForEvent('download', { timeout: 60000 })
  await copyrightDialog.getByRole('button', { name: 'Download', exact: true }).click()
  const copyrightDownload = await copyrightDownloadEvent
  assert(copyrightDownload.suggestedFilename().endsWith('.zip'))
  await copyrightDownload.saveAs(copyrightZip)
  await copyrightDialog.waitFor({ state: 'hidden' })
  assert.equal(pdfRequests.length, requestCountBeforeCopyright, 'copyright batch keeps source PDFs local')
  const copyrightArchive = await inspectArchive(copyrightZip, true)
  if (evidence) {
    await fs.mkdir(evidence, { recursive: true })
    await fs.writeFile(
      path.join(evidence, 'placeholder.pdf'),
      await copyrightArchive.zip.file(copyrightArchive.pdfFiles[0]).async('nodebuffer'),
    )
  }

  await extractArchive(normalArchive.zip, normalDirectory)
  const indexUrl = pathToFileURL(path.join(copyrightDirectory, 'index.html')).href
  const indexPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  await extractArchive(copyrightArchive.zip, copyrightDirectory)
  await installDirectoryPicker(indexPage, copyrightDirectory)
  await indexPage.context().setOffline(true)
  await indexPage.goto(indexUrl)
  const search = indexPage.getByRole('searchbox').first()
  await search.fill('batch-second-needle')
  await indexPage
    .locator('.library-card')
    .filter({ hasText: '第二篇 · Batch Search' })
    .locator('a.library-note-link')
    .waitFor()
  await captureScreenshot(indexPage, 'batch-index-search.png')
  await indexPage.goto(indexUrl)
  assert.equal(await indexPage.locator('#choose-directory').count(), 0)
  const firstCard = indexPage.locator('.library-card').filter({ hasText: '离线阅读 · Bandit Notes' }).first()
  const dropTarget = firstCard.locator('.library-drop').first()
  await dispatchPdfDrop(indexPage, dropTarget, path.join(normalDirectory, normalArchive.pdfFiles[0]))
  await firstCard.getByText(/✓ PDF 已保存并替换/).waitFor()
  assert(await firstCard.locator('canvas.library-pdf-preview').isVisible())
  const replacedPdf = await PDFDocument.load(
    await fs.readFile(path.join(copyrightDirectory, copyrightArchive.pdfFiles[0])),
  )
  assert.equal(replacedPdf.getPageCount(), 8)
  await indexPage.reload()
  await firstCard.getByText(/✓ PDF 已保存并替换/).waitFor()
  await captureScreenshot(indexPage, 'batch-index-drop.png')
  assert(await indexPage.getByRole('region', { name: '使用说明' }).isVisible())
  assert.equal(await indexPage.locator('.offline-library header').count(), 0)
  await indexPage.setViewportSize({ width: 390, height: 844 })
  await captureScreenshot(indexPage, 'batch-index-drop-mobile.png')
  await indexPage.setViewportSize({ width: 1440, height: 1000 })
  await firstCard.getByRole('heading').hover()
  await captureScreenshot(indexPage, 'batch-index-card-hover.png', true)
  await firstCard.getByRole('heading').click()
  await indexPage.locator('.offline-pdf-upload').waitFor()
  assert.equal(await indexPage.locator('.offline-badge').count(), 0)
  const searchBar = indexPage.locator('.offline-search-bar')
  const columns = indexPage.locator('.offline-columns')
  assert((await searchBar.boundingBox()).y < (await columns.boundingBox()).y)
  await captureScreenshot(indexPage, 'batch-reader-search-toolbar.png')
  const pdfViewer = indexPage.locator('[data-testid="sidebar-pdf-viewer-viewport"] canvas').first()
  await pdfViewer.waitFor({ timeout: 60000 })
  await dispatchPdfDrop(
    indexPage,
    indexPage.locator('.offline-pdf-upload'),
    path.join(normalDirectory, normalArchive.pdfFiles[0]),
  )
  await indexPage.getByText(/✓ PDF 已保存并替换/).waitFor()
  await captureScreenshot(indexPage, 'batch-reader-saved.png')
  await indexPage.getByRole('button', { name: 'second p.3', exact: true }).click()
  await indexPage.getByText('7 / 8', { exact: true }).waitFor({ timeout: 30000 })
  await pdfViewer.waitFor({ state: 'visible' })
  await captureScreenshot(indexPage, 'batch-reader-citation.png')
  await indexPage.locator('select[aria-label="搜索范围 / Search scope"]').selectOption('global')
  await indexPage.getByRole('searchbox', { name: '搜索笔记和 PDF' }).fill('batch-second-needle')
  const globalResults = indexPage.getByRole('region', { name: '全局搜索结果 / Global search results' })
  await globalResults.waitFor()
  const secondHtml = Object.entries(normalArchive.notes).find(([, data]) => data.title === '第二篇 · Batch Search')?.[0]
  assert(secondHtml)
  const secondResult = globalResults.getByRole('link', { name: '第二篇 · Batch Search · 笔记' })
  await secondResult.waitFor()
  assert((await secondResult.getAttribute('href'))?.includes(encodeURIComponent(secondHtml)))
  await captureScreenshot(indexPage, 'batch-reader-global-desktop.png')
  await indexPage.setViewportSize({ width: 733, height: 972 })
  await captureScreenshot(indexPage, 'batch-reader-global-reference.png')
  await indexPage.setViewportSize({ width: 390, height: 844 })
  await captureScreenshot(indexPage, 'batch-reader-global-mobile.png')
  await indexPage.setViewportSize({ width: 1440, height: 1000 })
  await indexPage.getByRole('combobox', { name: '搜索范围 / Search scope' }).selectOption('notes')
  await indexPage.getByRole('searchbox', { name: '搜索笔记和 PDF' }).fill('complete local reading workspace')
  await indexPage.locator('mark.offline-search-current').waitFor()
  assert.equal(await indexPage.locator('mark.offline-search-hit').count(), 2)
  await indexPage.getByRole('button', { name: '下一条', exact: true }).click()
  await captureScreenshot(indexPage, 'batch-reader-note-highlights.png')
  await indexPage.getByRole('combobox', { name: '搜索范围 / Search scope' }).selectOption('pdf')
  await indexPage.getByRole('searchbox', { name: '搜索笔记和 PDF' }).fill('Bandit')
  await indexPage.getByRole('status').filter({ hasText: '页匹配' }).waitFor()
  await indexPage.getByRole('button', { name: '下一条', exact: true }).click()
  const pdfStatus = await indexPage.getByRole('status').filter({ hasText: '页匹配' }).textContent()
  const matchingPage = Number(pdfStatus.match(/第 (\d+) 页/)[1])
  await indexPage.getByText(`${matchingPage} / 8`, { exact: true }).waitFor()
  const currentPdfHit = indexPage.locator('mark.offline-pdf-hit.offline-search-current').first()
  await currentPdfHit.waitFor()
  // Each lazy PDF layer render rebuilds the marks, so scroll in the same page task that resolves the node.
  await currentPdfHit.evaluate((mark) => mark.scrollIntoView({ block: 'center' }))
  await captureScreenshot(indexPage, 'batch-reader-pdf-highlights.png')
  await indexPage.getByRole('combobox', { name: '搜索范围 / Search scope' }).selectOption('global')
  await indexPage.getByRole('searchbox', { name: '搜索笔记和 PDF' }).fill('batch-second-needle')
  await globalResults.waitFor()
  await indexPage.getByRole('button', { name: '收起结果', exact: true }).click()
  assert.equal(await globalResults.count(), 0)
  await captureScreenshot(indexPage, 'batch-reader-results-collapsed.png')
  await indexPage.getByRole('button', { name: '展开结果', exact: true }).click()
  await secondResult.click()
  await indexPage.waitForURL((url) => decodeURIComponent(url.pathname).endsWith(secondHtml))
  assert(decodeURIComponent(new URL(indexPage.url()).pathname).endsWith(secondHtml))
  await indexPage.locator('.mermaid-diagram[data-mermaid-state="ready"] svg').waitFor({ timeout: 30000 })
  const temporaryContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
  await temporaryContext.setOffline(true)
  await temporaryContext.addInitScript(() => {
    window.showDirectoryPicker = async () => {
      throw new DOMException('Cancelled', 'AbortError')
    }
  })
  const temporaryPage = await temporaryContext.newPage()
  await temporaryPage.goto(indexUrl)
  const temporaryCard = temporaryPage.locator('.library-card').filter({ hasText: '离线阅读 · Bandit Notes' }).first()
  const unexpectedDownloads = []
  temporaryPage.on('download', (download) => unexpectedDownloads.push(download))
  await dispatchPdfDrop(
    temporaryPage,
    temporaryCard.locator('.library-drop'),
    path.join(normalDirectory, normalArchive.pdfFiles[0]),
  )
  await temporaryCard.getByText(/✓ 临时使用/).waitFor()
  assert(await temporaryCard.locator('canvas.library-pdf-preview').isVisible())
  await captureScreenshot(temporaryPage, 'batch-index-session.png')
  await temporaryCard.locator('a.library-note-link').click()
  await temporaryPage.getByText(/✓ 临时使用/).waitFor()
  await temporaryPage.locator('[data-testid="sidebar-pdf-viewer-viewport"] canvas').first().waitFor()
  await captureScreenshot(temporaryPage, 'batch-reader-session.png')
  assert.equal(unexpectedDownloads.length, 0)
  const freshTab = await temporaryContext.newPage()
  await freshTab.goto(indexUrl)
  assert.equal(await freshTab.locator('.library-card.pdf-session').count(), 0)
  await temporaryContext.close()
  console.log(
    'Offline HTML smoke passed: file://, single HTML/Markdown dialog, normal and copyright batch ZIPs, searchable index, first-drop disk replacement, preview and session fallback, merged-PDF citation jump, global catalog search, mermaid diagram',
  )
} finally {
  await browser?.close()
  await server?.close()
  await fs.rm(temporary, { recursive: true, force: true })
}
