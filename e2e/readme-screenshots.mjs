import './isolated-network.mjs'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { startViteServer } from './vite-server.mjs'
import { createNote, workbenchResponse } from './workbench-fixture.mjs'
import { byteResponse } from './workbench-layout.mjs'
import { expect } from './workbench-wait.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const slides = await readFile(root + 'backend/tests/fixtures/sample-slides.pdf')
const hash = createHash('sha256').update(slides).digest('hex').slice(0, 8)
const manifest = { [hash]: { original_name: 'Solar power.pdf', hash_name: hash + '.pdf', pages: 4 } }
const layout = {
  version: 1,
  slots: {
    left: { panels: ['notes', 'video'], view: { kind: 'one', panel: 'notes' }, collapsed: true, size: 260 },
    right: { panels: ['pdf', 'vibe', 'chat'], view: { kind: 'one', panel: 'pdf' }, collapsed: false, size: 646 },
    top: { panels: ['map'], view: { kind: 'one', panel: 'map' }, collapsed: true, size: 240 },
  },
}

function cite(page) {
  return `<span data-citation="" data-hash="${hash}" data-page="${page}" data-label="p.${page}"></span>`
}

const notes = {
  en: String.raw`# Two roofs, one solar panel

Each morning we put the panel on one roof. A full battery at dusk earns one point. We never see how the other roof would have done. ${cite(1)}

## Which roof leads after eight days?

We alternate roofs for eight days. On the chart, a solid dot means a full charge and a ring means a partial charge. ${cite(2)}

| Roof | Full charges | Trials | Success rate |
| --- | ---: | ---: | ---: |
| East | 3 | 4 | 75% |
| West | 2 | 4 | 50% |

## How quickly can the lead change?

East falls short on day 9. West gets a full charge on day 10. It’s a tie. ${cite(3)}

$$
\hat p_{\mathrm{East}} = \hat p_{\mathrm{West}} = \frac{3}{5} = 60\%
$$

## Where should the panel go next?

Flip a coin to break the tie. Once a roof pulls ahead, roll a ten-sided die. On a 1, choose at random. On 2 through 10, pick the leader. ${cite(4)}`,
  zh: String.raw`# 两处屋顶，一块太阳能板

每天早上选一处屋顶放太阳能板，傍晚电池充满就得一分。另一处屋顶当天能不能充满，我们无从得知。 ${cite(1)}

## 前八天，哪边领先？

两处屋顶轮流放，每处各试四天。右图上排是东侧，下排是西侧。实心圆代表充满，空心圆代表没充满。 ${cite(2)}

| 屋顶 | 充满次数 | 试验次数 | 充满率 |
| --- | ---: | ---: | ---: |
| 东侧 | 3 | 4 | 75% |
| 西侧 | 2 | 4 | 50% |

## 领先优势能保持多久？

第九天，东侧没充满。第十天，西侧充满了。只过了两天，两边的充满率就相同了。 ${cite(3)}

$$
\hat p_{\text{东}} = \hat p_{\text{西}} = \frac{3}{5} = 60\%
$$

## 明天把板放在哪边？

平局时抛硬币。分出高下后，掷一枚十面骰子。掷出 1 就随机选一边，掷出 2 到 10 就选充满率更高的那边。 ${cite(4)}`,
}

async function capture(browser, baseURL, language, theme) {
  const content = notes[language]
  const title = content.split('\n')[0].slice(2)
  const note = { ...createNote('solar'), taskId: 'solar', title, fileName: title + '.md', content }
  const task = '/api/html_notes/task/' + note.taskId
  const page = await browser.newPage({
    baseURL,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1.5,
    locale: language === 'en' ? 'en-US' : 'zh-CN',
    colorScheme: theme,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.route('**/*', (route) => {
    const request = route.request()
    const { origin, pathname: path } = new URL(request.url())
    if (origin !== baseURL) return route.abort()
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/auth/me') {
      return route.fulfill({ json: { username: 'maya', role: 'admin', display_name: 'Maya Linwood' } })
    }
    if (path === task + '/pdf-manifest') return route.fulfill({ json: manifest })
    if (path === task + '/file/' + hash + '.pdf') return route.fulfill(byteResponse(slides, request, 'application/pdf'))
    const response = workbenchResponse(note, { method: request.method(), path, request })
    if (response) return route.fulfill(response)
    errors.push(path)
    return route.abort()
  })
  await page.addInitScript(({ language, theme, layout }) => {
    localStorage.setItem('app_language', language)
    localStorage.setItem('theme', theme)
    localStorage.setItem('skiplec.workbench.layout', JSON.stringify(layout))
  }, { language, theme, layout })
  await page.goto('/html-notes?note=' + note.taskId, { waitUntil: 'networkidle' })
  assert.deepEqual(errors, [], 'Workbench startup failed')
  await page.getByText('1 / 4', { exact: true }).waitFor()
  await expect(page.locator('.tiptap h1')).toHaveText(title)
  await expect(page.locator('.tiptap table')).toBeInViewport({ ratio: 1 })
  await expect(page.locator('.tiptap .katex')).toBeInViewport({ ratio: 1 })
  // Keyboard activation keeps the citation in focus without opening the hover preview.
  await page.locator('[data-citation-page="2"]').press('Enter')
  await page.keyboard.press('Escape')
  await page.getByText('2 / 4', { exact: true }).waitFor()
  await expect(page.locator('.page[data-page-number="2"] canvas')).toBeInViewport({ ratio: 0.9 })
  await page.evaluate(() => document.fonts.ready)
  await page.waitForLoadState('networkidle')
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  await expect(page.locator('html.dark')).toHaveCount(theme === 'dark' ? 1 : 0)
  const screenshot = await page.screenshot({ animations: 'disabled' })
  // Let Chromium encode the full device-resolution capture with its built-in WebP codec.
  const data = await page.evaluate(async (png) => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + png
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    canvas.getContext('2d').drawImage(image, 0, 0)
    return canvas.toDataURL('image/webp', 0.9)
  }, screenshot.toString('base64'))
  assert.match(data, /^data:image\/webp;base64,/)
  assert.deepEqual(errors, [])
  await page.close()
  return Buffer.from(data.split(',')[1], 'base64')
}

const images = new Map()
const { server, baseURL } = await startViteServer({ root })
let browser
try {
  browser = await chromium.launch()
  for (const language of ['en', 'zh']) {
    for (const theme of ['light', 'dark']) {
      const bytes = await capture(browser, baseURL, language, theme)
      const name = `frontend/public/images/landing/note-${language}-${theme}.webp`
      images.set(name, bytes)
      console.log(name, bytes.length)
    }
  }
} finally {
  await browser?.close()
  await server.close()
}

// The public source distribution includes the images and omits the release manifest.
const mediaPath = root + 'scripts/public/media.toml'
let media = existsSync(mediaPath) ? await readFile(mediaPath, 'utf8') : null
if (media !== null) {
  for (const [name, bytes] of images) {
    const prefix = `[media."${name}"]\nsha256 = "`
    const start = media.indexOf(prefix)
    assert.notEqual(start, -1, 'Missing digest for ' + name)
    const offset = start + prefix.length
    assert.match(media.slice(offset), /^[0-9a-f]{64}"/)
    const digest = createHash('sha256').update(bytes).digest('hex')
    media = media.slice(0, offset) + digest + media.slice(offset + digest.length)
  }
}
for (const [name, bytes] of images) await writeFile(root + name, bytes)
if (media !== null) await writeFile(mediaPath, media)
