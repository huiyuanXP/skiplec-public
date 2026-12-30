import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'

/** Lays the offline reader out as one flowing document: only the note column stays. */
const PRINT_CSS = `
.offline-header, .offline-search-bar, .offline-global-results, .offline-pdf, .offline-divider,
.offline-pane-heading, .offline-title > span { display: none !important; }
html, body, #root, .offline-reader, .offline-columns, .offline-notes, .offline-note-scroll {
  height: auto !important; min-height: 0 !important; overflow: visible !important; display: block !important;
}
.offline-reader { padding: 0 !important; }
.offline-notes { border: 0 !important; box-shadow: none !important; background: transparent !important; }
.offline-note-scroll { padding: 0 !important; }
.offline-title { padding: 0 0 12px !important; }
.offline-title h1 { white-space: normal !important; overflow: visible !important; }
img, svg, table, pre, figure { break-inside: avoid; max-width: 100%; }
h1, h2, h3, h4 { break-after: avoid; }
`

/** Renders a self-contained offline-reader HTML document to PDF with headless Chrome. */
export async function renderHtmlToPdf(html: string): Promise<Uint8Array> {
  const browser = await chromium
    .launch({ channel: 'chrome', headless: true })
    .catch(() => chromium.launch({ headless: true }))
  // The reader needs a secure context (crypto.randomUUID), so the page loads from a file:// URL.
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'skiplec-pdf-'))
  try {
    const file = path.join(directory, 'note.html')
    await fs.writeFile(file, html)
    const page = await browser.newPage()
    await page.goto(pathToFileURL(file).href, { waitUntil: 'load' })
    await page.waitForSelector('.offline-note-scroll', { timeout: 60_000 })
    await page.addStyleTag({ content: PRINT_CSS })
    await page.emulateMedia({ media: 'print' })
    await page.evaluate(() => document.querySelectorAll('img').forEach((img) => img.setAttribute('loading', 'eager')))
    // Mermaid diagrams render asynchronously; wait until none is still loading.
    await page.waitForFunction(() => !document.querySelector('[data-mermaid-state="loading"]'), undefined, {
      timeout: 60_000,
    })
    await page.waitForFunction(() => Array.from(document.images).every((img) => img.complete), undefined, {
      timeout: 60_000,
    })
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '16mm', bottom: '16mm', left: '14mm', right: '14mm' },
    })
    return new Uint8Array(pdf)
  } finally {
    await browser.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
}
