import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { crc32, deflateSync } from 'node:zlib'
import { expectHighlightDelete, highlightApi } from './workbench-highlight.mjs'
import { expect, stableBox } from './workbench-wait.mjs'

const ALPHA = 'Alpha sentence stays put.'
const ENTROPY = 'Entropy counts microstates.'
const MEDIAN = 'MedianQA200 splits the data in half.'
const TERM = 'MedianQA200'
const DEFINITION = 'The middle value in sorted order.'
const LONG = 'Longform ' + 'passage '.repeat(300) + 'ends here.'
// Wider than the note panel, so it scrolls sideways.
const COLUMNS = Array.from({ length: 14 }, (_, index) => 'column_header_' + index)
const WIDE_TABLE = [COLUMNS, COLUMNS.map(() => '---'), COLUMNS].map((row) => '| ' + row.join(' | ') + ' |').join('\n')
// Wider than the note panel, so the note itself scrolls sideways.
const LONG_FORMULA = '$$\n' + Array.from({ length: 100 }, (_, index) => `x_{${index + 1}}`).join(' + ') + '\n$$'
// Ends in a list: the editor appends a paragraph after such a note, which must stay unsaved.
const LIST = '- closing item\n- final item'
const CONTENT = ['# Smoke note tools', ALPHA, ENTROPY, MEDIAN, '$$\nE = mc^2\n$$', LONG, WIDE_TABLE, LONG_FORMULA, LIST].join('\n\n')
const THREE_BLOCKS = [ALPHA, ENTROPY, MEDIAN].join('\n')
const TRUNCATED = 'Only the first 2000 characters are quoted'
const NO_TEXT = 'The boxed content has no text to quote'
// Longer than the editor's autosave debounce, so a write caused by a tool would have been sent.
const AUTOSAVE_WINDOW = 2500
const EXTLINK_TEXT = 'EXTLINK phrase'
const EXTLINK_CONTENT = [
  '# Click targets',
  'Before [EXTLINK phrase](https://example.com/page) after.',
  '![Figure one](slides_img/page_001.png)',
  'Plain end stays.',
].join('\n\n')
// A 300x200 grey PNG for the note image the preview dialog shows.
const IMAGE_PNG = (() => {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const length = Buffer.alloc(4)
    const checksum = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    checksum.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, checksum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(300, 0)
  header.writeUInt32BE(200, 4)
  header[8] = 8
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(301 * 200, 120))),
    chunk('IEND', Buffer.alloc(0)),
  ])
})()

/** The knowledge endpoints the note uses: create, then match the stored terms in the note text. */
function knowledgeApi(api) {
  const points = []
  api(({ method, path, request }) => {
    if (method === 'POST' && path === '/api/knowledge/points') {
      const point = {
        id: '00000000-0000-4000-8000-000000000200',
        ...request.postDataJSON(),
        version: 'v1',
        mastery: 0,
        needs_attention: true,
      }
      points.push(point)
      return { status: 201, json: point }
    }
    if (method === 'POST' && path === '/api/knowledge/match') {
      const { text } = request.postDataJSON()
      const matches = points.flatMap(({ id, term, kind, mastery, needs_attention }) => {
        const start = text.indexOf(term)
        if (start < 0) return []
        return [
          { point: { id, term, kind, mastery, needs_attention }, occurrences: [{ start, end: start + term.length }] },
        ]
      })
      return { json: { point_count: points.length, matches } }
    }
  })
  return points
}

/** Viewport position of the first occurrence of `text` under `selector`, once two frames agree. */
export function textBox(page, selector, text) {
  return page.evaluate(
    async ({ selector, text }) => {
      const frame = () => new Promise((done) => requestAnimationFrame(done))
      const measure = () => {
        const root = document.querySelector(selector)
        if (!root) return null
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const at = node.data.indexOf(text)
          if (at < 0) continue
          const range = document.createRange()
          range.setStart(node, at)
          range.setEnd(node, at + text.length)
          const { left, right, top, bottom } = range.getBoundingClientRect()
          return { left, right, top, bottom, y: (top + bottom) / 2 }
        }
        return null
      }
      const deadline = performance.now() + 12_000
      let previous = null
      let seen = false
      while (performance.now() < deadline) {
        const current = measure()
        if (current) {
          seen = true
          if (
            previous &&
            previous.left === current.left &&
            previous.right === current.right &&
            previous.top === current.top &&
            previous.bottom === current.bottom
          ) {
            return current
          }
        }
        previous = current
        await frame()
      }
      throw new Error((seen ? 'Text did not settle: ' : 'Text not found: ') + text)
    },
    { selector, text },
  )
}

async function drag(page, from, to, { release = true } = {}) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 8 })
  if (release) await page.mouse.up()
}

async function dragText(page, text, options) {
  const box = await textBox(page, '.tiptap', text)
  await drag(page, { x: box.left + 1, y: box.y }, { x: box.right - 1, y: box.y }, options)
}

const block = (page, root, text) =>
  stableBox(page.locator(root + ' p').filter({ hasText: text }))

/** Draws a box from the first paragraph to the third one. */
async function boxThreeBlocks(page, root, options) {
  const first = await block(page, root, ALPHA)
  const third = await block(page, root, MEDIAN)
  await drag(
    page,
    { x: first.x + 6, y: first.y + first.height / 2 },
    { x: third.x + 160, y: third.y + third.height / 2 },
    options,
  )
}

/**
 * Boxes while the failure notice shows: the notice takes no room in the note, so the block under the
 * pointer is the one quoted.
 */
async function quoteUnderNotice(page, root) {
  const notice = page.getByRole('alert').filter({ hasText: NO_TEXT })
  const quoted = async () => (await page.locator('blockquote').textContent()).trim().replace(/\n+/g, '\n')
  const resting = (await block(page, root, ENTROPY)).y
  const showNotice = async () => {
    await page.locator(root + ' .katex-display').first().click()
    await notice.waitFor()
    assert.equal((await block(page, root, ENTROPY)).y, resting, 'The notice leaves the note where it is')
  }

  await showNotice()
  const entropy = await block(page, root, ENTROPY)
  await page.mouse.click(entropy.x + 40, entropy.y + entropy.height / 2)
  await notice.waitFor({ state: 'hidden' })
  await expect.poll(quoted, 'Clicking the block quotes it while clearing the notice').toEqual(ENTROPY)

  await showNotice()
  const start = await block(page, root, ENTROPY)
  const median = await block(page, root, MEDIAN)
  await drag(
    page,
    { x: start.x + 6, y: start.y + start.height / 2 },
    { x: median.x + 160, y: median.y + median.height / 2 },
  )
  await notice.waitFor({ state: 'hidden' })
  await expect
    .poll(quoted, 'Dragging the two blocks quotes both while clearing the notice')
    .toEqual([ENTROPY, MEDIAN].join('\n'))
}

const highlightRanges = (page, color) =>
  page.evaluate(
    (name) => Array.from(CSS.highlights.get(name) ?? [], (range) => range.toString()),
    'note-highlight-' + color,
  )

const waitForRanges = (page, name, expected) =>
  page.waitForFunction(
    ({ name, expected }) =>
      JSON.stringify(Array.from(CSS.highlights.get(name) ?? [], (range) => range.toString())) === expected,
    { name, expected: JSON.stringify(expected) },
  )

/** Drags rightwards along a horizontal scrollbar and waits for it to scroll. */
async function dragScrollbar(page, scroller) {
  const bar = await scroller.evaluate(async (element) => {
    const frame = () => new Promise((done) => requestAnimationFrame(done))
    const measure = () => {
      const rect = element.getBoundingClientRect()
      const thickness = element.offsetHeight - element.clientHeight
      return { x: rect.left + 30, y: rect.top + element.clientHeight + thickness / 2, thickness }
    }
    const deadline = performance.now() + 12_000
    let previous = measure()
    while (performance.now() < deadline) {
      await frame()
      const current = measure()
      if (current.x === previous.x && current.y === previous.y && current.thickness === previous.thickness) {
        return current
      }
      previous = current
    }
    throw new Error('The scrollbar did not settle')
  })
  assert.ok(bar.thickness > 0, 'The scrollbar is shown')
  await drag(page, bar, { x: bar.x + 120, y: bar.y })
  await page.waitForFunction((element) => element.scrollLeft > 0, await scroller.elementHandle())
  await scroller.evaluate((element) => (element.scrollLeft = 0))
  await page.waitForFunction((element) => element.scrollLeft === 0, await scroller.elementHandle())
}

/** The element that scrolls the note holding `root`. */
export const noteScroller = (page, root) =>
  page.locator(root).locator('xpath=ancestor::div[contains(@class, "overflow-auto")][1]')

/** How far the wheel scrolls to bring a floating scrollbar back, in pixels. */
const WAKE_SCROLL = 40

/** Drags a floating scrollbar, which lies over the content's edge, and waits for its scroller to move. */
async function dragFloatingScrollbar(page, scroller, axis) {
  const bar = await scroller.evaluate((element, axis) => {
    element.scrollTo(0, 0)
    const rect = element.getBoundingClientRect()
    const right = rect.left + element.clientLeft + element.clientWidth
    const bottom = rect.top + element.clientTop + element.clientHeight
    const border = getComputedStyle(element)
    const room =
      axis === 'x'
        ? element.offsetHeight -
          element.clientHeight -
          parseFloat(border.borderTopWidth) -
          parseFloat(border.borderBottomWidth)
        : element.offsetWidth -
          element.clientWidth -
          parseFloat(border.borderLeftWidth) -
          parseFloat(border.borderRightWidth)
    // On the thumb both at rest and WAKE_SCROLL further: a busy browser can take the press before it draws the way back.
    const onThumb = 50
    return axis === 'x'
      ? { x: rect.left + onThumb, y: bottom - 4, room }
      : { x: right - 4, y: rect.top + onThumb, room }
  }, axis)
  assert.equal(bar.room, 0, 'The scrollbar floats over the content')
  // A floating scrollbar fades out soon after its container appears and then lets a press through to the text.
  if (process.platform === 'darwin') {
    // A script's scroll shows it, and the pointer arriving on it keeps it there; waiting exercises an idle press.
    await scroller.evaluate(async (element) => {
      const frame = () => new Promise((done) => requestAnimationFrame(done))
      element.scrollTo(5, 5)
      await frame()
      await frame()
      element.scrollTo(0, 0)
      await frame()
    })
    await page.mouse.move(bar.x, bar.y)
    await page.waitForTimeout(3000)
  } else {
    // Only the reader's own scroll shows it, and it fades under a resting pointer, so the press follows at once.
    await page.mouse.move(bar.x, bar.y)
    await page.mouse.wheel(axis === 'x' ? WAKE_SCROLL : 0, axis === 'y' ? WAKE_SCROLL : 0)
    await page.waitForFunction(
      ({ element, axis, distance }) => (axis === 'x' ? element.scrollLeft : element.scrollTop) >= distance,
      { element: await scroller.elementHandle(), axis, distance: WAKE_SCROLL },
    )
    await scroller.evaluate((element) => element.scrollTo(0, 0))
  }
  await drag(page, bar, axis === 'x' ? { x: bar.x + 120, y: bar.y } : { x: bar.x, y: bar.y + 140 })
  await page.waitForFunction(({ element, axis }) => (axis === 'x' ? element.scrollLeft : element.scrollTop) > 0, {
    element: await scroller.elementHandle(),
    axis,
  })
  await scroller.evaluate((element) => element.scrollTo(0, 0))
}

/** Scrollbars that float over the content (the macOS default) scroll without drawing a box. */
export async function noteOverlayScrollbars({ page, note, api, open, openReading, checkpoint }) {
  assert.ok(openReading, 'note-overlay-scrollbars scenario needs the reading-mode Vite server')
  const code = '```\n' + 'wide_code_token '.repeat(40) + '\n```'
  const filler = Array.from({ length: 30 }, (_, index) => 'Filler paragraph ' + index + '.')
  note.content = ['# Smoke overlay scrollbars', LONG_FORMULA, ALPHA, code, ENTROPY, ...filler].join('\n\n')
  highlightApi(api, note)

  const tools = page.getByRole('toolbar', { name: 'Note tools' })
  const draft = page.getByRole('textbox', { name: 'Ask about the selection' })
  const quote = page.locator('blockquote')
  const quoteAndType = async (view, root) => {
    await view(page)
    await tools.getByRole('button', { name: 'Vibe Study', exact: true }).click()
    await page
      .locator(root + ' p')
      .filter({ hasText: ALPHA })
      .click({ position: { x: 20, y: 8 } })
    await draft.fill('my half typed question')
  }
  const draftKept = async () => {
    assert.equal((await quote.textContent()).trim(), ALPHA)
    assert.equal(await draft.inputValue(), 'my half typed question')
  }

  // The note's own scrollbars.
  await quoteAndType(open, '.tiptap')
  for (const axis of ['x', 'y']) {
    await dragFloatingScrollbar(page, noteScroller(page, '.tiptap'), axis)
    await draftKept()
  }
  await checkpoint('note-overlay-scrollbars-edit')

  // A code block's scrollbar.
  await quoteAndType(openReading, '.markdown-renderer')
  const scroller = await page
    .locator('.markdown-renderer')
    .evaluateHandle((body) =>
      Array.from(body.querySelectorAll('pre, pre *')).find(
        (element) =>
          element.scrollWidth > element.clientWidth && /auto|scroll/.test(getComputedStyle(element).overflowX),
      ),
    )
  await scroller.evaluate((element) => element.setAttribute('data-smoke-scroller', ''))
  await dragFloatingScrollbar(page, page.locator('[data-smoke-scroller]'), 'x')
  await draftKept()
  await checkpoint('note-overlay-scrollbars-read')
}

const LINES = 40
const MARKED = [2, 5, 7, 9, 12, 35]
const line = (n) => 'Line-' + n + ' has a whole sentence of study material.'
const mark = (n) => 'Line-' + n + ' has a wh'
const HEADING = 'Gesture edges'
// Headings for the rail, then the blocks whose blank sides belong to no line of text.
const BLOCKS = [
  '# Gesture blocks',
  '## Section one',
  'Para1 has text.',
  '## Section two',
  'Para2 has text.',
  '- item alpha text\n- item beta text\n- item delta text',
  'Para3 has text.',
  '| A | B |\n| --- | --- |\n| cellone | celltwo |\n| cellthree | cellfour |',
  'Para4 has text.',
  '$$\nE = mc^2\n$$',
  '## Section three',
  'Para5 has text.',
].join('\n\n')
const BLOCK_MARKS = [
  'Section one',
  'Para2 has',
  'item alpha',
  'item beta',
  'item delta',
  'cellone',
  'celltwo',
  'cellthree',
  'cellfour',
  'Para4 has',
]
// Far wider than the note: the columns in the middle are only reached by scrolling sideways.
const numbered = (prefix) =>
  Array.from({ length: 14 }, (_, index) => prefix + String(index).padStart(2, '0') + '_column')
const SCROLLED_TABLE = [numbered('top_'), Array(14).fill('---'), numbered('low_')]
  .map((row) => '| ' + row.join(' | ') + ' |')
  .join('\n')
const CELL_MARKS = ['top_05', 'top_06', 'top_07', 'low_05', 'low_06', 'low_07']
/** A highlight is keyed by its line number, or by the words it covers in the block notes. */
const quoteOf = (key) => (typeof key === 'number' ? mark(key) : key)
const idOf = (key) => 'mark-' + String(key).replaceAll(' ', '_')
/** The keys behind highlight ids, in the order of `marked`. */
const keysOf = (ids, marked) =>
  ids.map((id) => marked.find((key) => idOf(key) === id)).sort((a, b) => marked.indexOf(a) - marked.indexOf(b))

/** Stored highlights for `keys`; a line's one is anchored in the rendered note text, a block's by its quote. */
function marksFor(keys) {
  return keys.map((key) => ({
    id: idOf(key),
    color: 'yellow',
    quote: quoteOf(key),
    start:
      typeof key === 'number'
        ? [HEADING, ...Array.from({ length: key - 1 }, (_, index) => line(index + 1))].join('\n').length + 1
        : 0,
    prefix: '',
    suffix: '',
    created_at: '2026-12-19T00:00:00Z',
  }))
}

/** Box of the note body, its scroller and, given `n`, line `n` with points inside and after its highlight. */
export function geometry(page, root, n) {
  return page.evaluate(
    ({ root, n, text }) => {
      const body = document.querySelector(root)
      const box = (element) => element.getBoundingClientRect().toJSON()
      const result = { body: box(body), view: box(body.closest('div.overflow-auto')) }
      if (!n) return result
      const paragraph = Array.from(body.querySelectorAll('p')).find((p) => p.textContent === text)
      const word = (value) => {
        const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const at = node.data.indexOf(value)
          if (at < 0) continue
          const range = document.createRange()
          range.setStart(node, at)
          range.setEnd(node, at + value.length)
          const rect = range.getBoundingClientRect()
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
        }
        throw new Error('Word not found: ' + value)
      }
      return { ...result, line: box(paragraph), inside: word('has'), after: word('study') }
    },
    { root, n, text: n ? line(n) : null },
  )
}

/**
 * The painted gesture range while the button is still down: its text, and which highlights it reaches,
 * judged the same way the eraser judges a stored highlight.
 */
export function paintedRange(page, root, marked) {
  return page.evaluate(
    ({ root, marks }) => {
      const ranges = Array.from(CSS.highlights.get('note-tool-selection') ?? [])
      const reached = marks.filter(({ quote }) => {
        const walker = document.createTreeWalker(document.querySelector(root), NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const at = node.data.indexOf(quote)
          if (at < 0) continue
          const stored = document.createRange()
          stored.setStart(node, at)
          stored.setEnd(node, at + quote.length)
          return ranges.some(
            (range) =>
              range.compareBoundaryPoints(Range.START_TO_END, stored) > 0 &&
              stored.compareBoundaryPoints(Range.START_TO_END, range) > 0,
          )
        }
        return false
      })
      return { text: ranges.map(String).join(''), reached: reached.map(({ key }) => key) }
    },
    { root, marks: marked.map((key) => ({ key, quote: quoteOf(key) })) },
  )
}

/**
 * The eraser, Highlight and Knowledge act on the text between where a drag starts and where it ends,
 * however far past the note the pointer travels; the painted range is the one processed.
 */
async function noteToolEdges(mode, { page, context, note, api, open, openReading, checkpoint }) {
  if (mode === 'read') assert.ok(openReading, 'note-tool-edges-read scenario needs the reading-mode Vite server')
  // Every load opens the note at its top: no case inherits the reading position of the one before.
  await context.addInitScript(() => {
    if (location.pathname.startsWith('/html-notes')) sessionStorage.clear()
  })
  const [view, root] = mode === 'edit' ? [open, '.tiptap'] : [openReading, '.markdown-renderer']
  const full = ['# ' + HEADING, ...Array.from({ length: LINES }, (_, index) => line(index + 1))].join('\n\n')
  const short = ['# ' + HEADING, line(1), line(2), line(3)].join('\n\n')
  const { stored, creates, deletes } = highlightApi(api, note)
  await context.route('https://example.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'EXTERNAL' }),
  )
  api(({ path }) => (/page_001\.png$/.test(path) ? { contentType: 'image/png', body: IMAGE_PNG } : undefined))

  const tools = page.getByRole('toolbar', { name: 'Note tools' })
  const tool = (name) => tools.getByRole('button', { name, exact: true })
  const readBack = () =>
    page.evaluate(
      async (url) => (await (await fetch(url)).json()).highlights.map(({ id }) => id),
      '/api/html_notes/task/' + note.taskId + '/highlights',
    )
  const failures = []
  const report = (label, result, expected) => {
    const wrong = Object.keys(expected).filter((key) => JSON.stringify(result[key]) !== JSON.stringify(expected[key]))
    console.log(JSON.stringify({ case: label, ok: wrong.length === 0, wrong, ...result }))
    if (wrong.length) failures.push(label + ': ' + wrong.join(', '))
  }

  const paintedMarks = () =>
    page.waitForFunction((count) => CSS.highlights.get('note-highlight-yellow')?.size === count, stored.length)
  const prepare = async (content, marked, name) => {
    note.content = content
    stored.splice(0, stored.length, ...marksFor(marked))
    await view(page)
    await paintedMarks()
    await tool('Highlight').click()
    if (name === 'Eraser') await page.getByRole('button', { name: 'Eraser', exact: true }).click()
    else if (name !== 'Highlight') await tool(name).click()
    deletes.length = 0
  }

  /** One eraser gesture; `expected` lists the lines whose highlight it removes. */
  const erase = async (label, gesture, { expected, content = full, marked = MARKED, prepared }) => {
    await prepare(content, marked, 'Eraser')
    await prepared?.()
    const writes = note.writes.length
    const { from, to } = await gesture()
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 8 })
    await page.waitForTimeout(60)
    const painted = await paintedRange(page, root, marked)
    await page.mouse.up()
    // A gesture that should remove nothing gets time to prove it.
    if (expected.length) await expect.poll(() => deletes.flat().length, label).toBeGreaterThanOrEqual(expected.length)
    else await page.waitForTimeout(600)
    const removed = keysOf(deletes.flat(), marked)
    const remaining = keysOf(await readBack(), marked)
    report(
      mode + ' ' + label,
      { deleted: removed, remaining, painted: painted.reached, writes: note.writes.length - writes },
      { deleted: expected, remaining: marked.filter((key) => !expected.includes(key)), painted: expected, writes: 0 },
    )
  }

  /** A drag from a point of line `n` to a point worked out from the note's geometry. */
  const across = (n, start, end) => async () => {
    const at = await geometry(page, root, n)
    return { from: start(at), to: end(at) }
  }
  const gutterLeft = ({ body, line: box }) => ({ x: body.left - 6, y: box.top + box.height / 2 })
  const gutterRight = ({ body, line: box }) => ({ x: body.right + 6, y: box.top + box.height / 2 })
  const outsideRight = ({ view, line: box }) => ({ x: view.right + 2, y: box.top + box.height / 2 })
  const after = ({ after }) => after
  const below = ({ view, after }) => ({ x: after.x, y: view.bottom + 12 })

  // A release below the panel is read at once. The browser scrolls towards a held pointer there, for
  // longer before the release arrives on a loaded machine, so the note is held still.
  const held = () => noteScroller(page, root).evaluate((element) => (element.style.overflow = 'hidden'))
  for (const [label, start, end, expected, prepared] of [
    ['left gutter to right gutter', gutterLeft, gutterRight, [5]],
    ['after a highlight past the right edge', after, outsideRight, []],
    ['past the bottom edge', after, below, [7, 9, 12], held],
  ]) {
    await erase(label, across(5, start, end), { expected, prepared })
  }
  await erase(
    'across two highlights',
    async () => ({ from: (await geometry(page, root, 5)).inside, to: (await geometry(page, root, 7)).inside }),
    { expected: [5, 7] },
  )
  await erase('after scrolling', across(35, gutterLeft, gutterRight), {
    expected: [35],
    prepared: () =>
      page
        .locator(root + ' p')
        .filter({ hasText: line(35) })
        .evaluate((element) => element.scrollIntoView({ block: 'center' })),
  })

  // Blank beside a table cell, a list item or a heading belongs to that line alone.
  const block = { content: BLOCKS, marked: BLOCK_MARKS }
  const spot = async (text) => ({ ...(await textBox(page, root, text)), ...(await geometry(page, root)) })
  const startOf = async (text) => {
    const { left, y } = await spot(text)
    return { x: left + 1, y }
  }
  const rightOf = async (text) => {
    const { body, y } = await spot(text)
    return { x: body.right - 3, y }
  }
  const leftOf = async (text) => {
    const { view, y } = await spot(text)
    return { x: view.left + 6, y }
  }
  for (const [label, from, to, expected] of [
    ['table row gutter to gutter', () => leftOf('cellone'), () => rightOf('cellone'), ['cellone', 'celltwo']],
    [
      'paragraph down to a list item',
      () => startOf('Para2 has'),
      () => rightOf('item beta'),
      ['Para2 has', 'item alpha', 'item beta'],
    ],
  ]) {
    await erase(label, async () => ({ from: await from(), to: await to() }), { ...block, expected })
  }

  // Cells past the note column, scrolled into view, are dragged over where they are seen.
  const table = { content: 'Before the table.\n\n' + SCROLLED_TABLE, marked: CELL_MARKS }
  const showColumn = () =>
    page
      .locator(root + ' td')
      .filter({ hasText: 'low_06' })
      .evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' }))
  await erase(
    'across one cell of a table scrolled sideways',
    async () => {
      const { left, right, y } = await textBox(page, root, 'low_06_column')
      return { from: { x: left + 1, y }, to: { x: right - 1, y } }
    },
    { ...table, expected: ['low_06'], prepared: showColumn },
  )

  await prepare(full, MARKED, 'Eraser')
  const word = (await geometry(page, root, 5)).inside
  await page.mouse.dblclick(word.x, word.y)
  await expect.poll(() => deletes.flat().length, 'The double click deletes a highlight').toBeGreaterThan(0)
  report(
    mode + ' double click on a highlighted word',
    { deleted: deletes.flat().map((id) => Number(id.split('-')[1])), remaining: (await readBack()).length },
    { deleted: [5], remaining: MARKED.length - 1 },
  )

  // A triple click on the last block: the browser ends that selection just past the note.
  await prepare(short, [1], 'Highlight')
  const end = (await geometry(page, root, 3)).after
  const before = creates.length
  await page.mouse.click(end.x, end.y, { clickCount: 3 })
  await expect.poll(() => creates.length, 'The triple click stores a highlight').toBeGreaterThan(before)
  report(
    mode + ' triple click on the last line',
    { quotes: creates.slice(before).map(({ quote }) => quote) },
    { quotes: [line(3)] },
  )

  await checkpoint('note-tool-edges-' + mode)

  // A click on a link or an image runs it; a drag with Highlight armed inside one runs
  // only the tool, and the release that ends a drag is not a click on it.
  note.content = EXTLINK_CONTENT
  const linkTarget = async () => {
    const start = await textBox(page, root, 'EXTLINK')
    const end = await textBox(page, root, 'phrase')
    return {
      from: { x: start.left + 1, y: start.y },
      to: { x: end.right - 1, y: end.y },
      click: { x: (start.left + start.right) / 2, y: start.y },
    }
  }
  const imageTarget = async () => {
    await page.waitForFunction((root) => document.querySelector(root + ' img')?.naturalWidth > 0, root)
    const box = await page
      .locator(root + ' img')
      .first()
      .boundingBox()
    assert.ok(box && box.width > 60 && box.height > 40, 'The note image is laid out')
    return {
      from: { x: box.x + 20, y: box.y + box.height / 2 },
      to: { x: box.x + box.width - 20, y: box.y + box.height / 2 },
      click: { x: box.x + box.width / 2, y: box.y + box.height / 2 },
    }
  }
  const previews = () =>
    page
      .getByRole('dialog', { name: 'Image preview' })
      .evaluateAll((dialogs) => dialogs.filter((dialog) => dialog.getClientRects().length > 0).length)
  const extraTabs = () => context.pages().filter((openPage) => openPage !== page).length
  const closeExtraTabs = async () => {
    for (const extra of context.pages()) if (extra !== page) await extra.close()
  }
  const dragInside = async ({ from, to }) => {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 8 })
    await page.mouse.up()
  }
  const dragInsideThenEscape = async ({ from, to }) => {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 8 })
    await page.keyboard.press('Escape')
    await page.mouse.up()
  }
  const clickTarget = ({ click }) => page.mouse.click(click.x, click.y)
  const misclick = async (label, target, gesture, expected) => {
    stored.splice(0, stored.length)
    deletes.length = 0
    const before = creates.length
    await view(page)
    await tools.waitFor()
    await tool('Highlight').click()
    const at = await target()
    await gesture(at)
    await page.waitForTimeout(600)
    report(
      mode + ' ' + label,
      {
        newTabs: extraTabs(),
        previews: await previews(),
        quotes: creates.slice(before).map(({ quote }) => quote),
      },
      expected,
    )
    if (await previews()) await page.keyboard.press('Escape')
    await closeExtraTabs()
  }
  for (const [label, target, gesture, expected] of [
    ['drag inside a link', linkTarget, dragInside, { newTabs: 0, previews: 0, quotes: [EXTLINK_TEXT] }],
    ['drag inside an image', imageTarget, dragInside, { newTabs: 0, previews: 0, quotes: [] }],
    ['drag inside a link then Escape', linkTarget, dragInsideThenEscape, { newTabs: 0, previews: 0, quotes: [] }],
    ['click a link', linkTarget, clickTarget, { newTabs: mode === 'read' ? 1 : 0, previews: 0, quotes: [] }],
    ['click an image', imageTarget, clickTarget, { newTabs: 0, previews: 1, quotes: [] }],
  ])
    await misclick(label, target, gesture, expected)

  assert.deepEqual(failures, [])
}

export const noteToolEdgesEdit = (options) => noteToolEdges('edit', options)
export const noteToolEdgesRead = (options) => noteToolEdges('read', options)

/** Every note tool, driven by real mouse and keyboard; using them leaves the note body byte for byte the same. */
export default async function noteTools({ page, context, note, api, open, reload, openReading, checkpoint }) {
  assert.ok(openReading, 'note-tools scenario needs the reading-mode Vite server')
  note.content = CONTENT
  const highlights = highlightApi(api, note)
  const points = knowledgeApi(api)

  const tools = page.getByRole('toolbar', { name: 'Note tools' })
  const tool = (name) => tools.getByRole('button', { name, exact: true })
  const TOOL_NAMES = ['Highlight', 'Knowledge', 'Vibe Study']
  const expectNoToolArmed = async (message) => {
    for (const name of TOOL_NAMES) await expect(tool(name), message).toHaveAttribute('aria-pressed', 'false')
  }
  const floating = page.getByRole('toolbar', { name: 'Selection toolbar' })
  const knowledgeDialog = page.getByRole('dialog', { name: 'Add knowledge point' })
  const draft = page.getByRole('textbox', { name: 'Ask about the selection' })
  const quote = page.locator('blockquote')
  const selectionText = () => page.evaluate(() => window.getSelection()?.toString() ?? 'missing')
  const cancelDraft = async () => {
    await quote.locator('..').getByRole('button', { name: 'Cancel', exact: true }).click()
    await draft.waitFor({ state: 'hidden' })
  }
  const storedHighlights = () =>
    page.evaluate(
      async (url) => (await (await fetch(url)).json()).highlights,
      '/api/html_notes/task/' + note.taskId + '/highlights',
    )
  const response = (method, suffix, step) =>
    page
      .waitForResponse((r) => r.request().method() === method && new URL(r.url()).pathname.includes(suffix))
      .catch((error) => {
        throw new Error('No ' + method + ' ' + suffix + ' response while: ' + step + '\n' + error.message)
      })

  await open(page)
  await tools.waitFor()
  for (const name of TOOL_NAMES) await tool(name).waitFor()
  await expectNoToolArmed('No tool is armed when the note opens')
  await checkpoint('note-tools-header')

  // Plain selection: a text selection only offers the floating toolbar.
  await dragText(page, 'Alpha sentence')
  await floating.waitFor()
  assert.equal(highlights.creates.length, 0, 'Selecting text creates no highlight')
  assert.equal(await knowledgeDialog.count(), 0, 'Selecting text opens no knowledge dialog')
  await checkpoint('note-tools-select')
  await page.keyboard.press('Escape')
  await floating.waitFor({ state: 'hidden' })

  // Highlight: pick a colour, drag, and read the stored highlight back after a reload.
  await tool('Highlight').click()
  await expect(tool('Highlight'), 'Highlight is armed before choosing a colour').toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Green highlight', exact: true }).click()
  await expect(
    page.getByRole('button', { name: 'Green highlight', exact: true }),
    'Green highlight is the chosen colour',
  ).toHaveAttribute('aria-pressed', 'true')
  const created = response('POST', '/highlights', 'Highlight drag over Entropy counts in green')
  await dragText(page, 'Entropy counts')
  assert.equal((await created).status(), 201, 'Creating the green highlight returns 201')
  await waitForRanges(page, 'note-highlight-green', ['Entropy counts'])
  await floating.waitFor({ state: 'hidden' })
  await checkpoint('note-tools-highlight')
  await page.keyboard.press('Escape')
  await expectNoToolArmed('One Escape leaves no tool armed after a highlight')

  await reload(page)
  await waitForRanges(page, 'note-highlight-green', ['Entropy counts'])
  await expect
    .poll(
      async () => (await storedHighlights()).map(({ color, quote }) => ({ color, quote })),
      'The green highlight survives reload with its quote',
    )
    .toEqual([{ color: 'green', quote: 'Entropy counts' }])

  // Escape during a drag abandons it and keeps the tool armed.
  await tool('Highlight').click()
  await expect(tool('Highlight'), 'Highlight is armed again after the reload').toHaveAttribute('aria-pressed', 'true')
  await dragText(page, 'sentence stays', { release: false })
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await page.waitForFunction(() => window.getSelection()?.toString() === '')
  await expect(tool('Highlight'), 'Escape during a drag keeps Highlight armed').toHaveAttribute('aria-pressed', 'true')
  assert.equal(highlights.creates.length, 1, 'Escape during a drag creates no highlight')

  // A drag released over the neighbouring panel still applies the tool.
  const median = await textBox(page, '.tiptap', 'splits the data')
  const releasedOutside = response('POST', '/highlights', 'Highlight drag released over the neighbouring panel')
  await drag(page, { x: median.left + 1, y: median.y }, { x: page.viewportSize().width - 200, y: median.y })
  assert.equal((await releasedOutside).status(), 201, 'Releasing the highlight drag over the neighbour returns 201')
  await expect
    .poll(
      () => highlights.creates.at(-1)?.quote,
      'The highlight released over the neighbour stores the dragged passage',
    )
    .toEqual('splits the data in half.')
  await expect.poll(selectionText, 'The highlight drag leaves no browser selection').toEqual('')
  // Dragging past the edge auto-scrolls the note sideways along the long formula.
  const editorScroller = noteScroller(page, '.tiptap')
  await editorScroller.evaluate((element) => (element.scrollLeft = 0))
  await page.waitForFunction((element) => element.scrollLeft === 0, await editorScroller.elementHandle())

  // How far the note scrolled depends on how long the release takes. Held at an offset that hides the end of the line
  // while its column still shows, the same drag covers the same text.
  const lineEnd = await textBox(page, '.tiptap', 'in half.')
  const lineEndHidden = await editorScroller.evaluate((element, lineRight) => {
    element.style.overflow = 'hidden'
    const columnRight = element.querySelector('.tiptap').getBoundingClientRect().right
    return (lineRight + columnRight) / 2 - element.getBoundingClientRect().left
  }, lineEnd.right)
  const releasedScrolled = response('POST', '/highlights', 'Highlight drag released with the line end scrolled away')
  await drag(
    page,
    { x: median.left + 1, y: median.y },
    { x: page.viewportSize().width - 200, y: median.y },
    { release: false },
  )
  await editorScroller.evaluate((element, left) => (element.scrollLeft = left), lineEndHidden)
  await page.mouse.up()
  assert.equal((await releasedScrolled).status(), 201, 'Releasing with the line end scrolled away returns 201')
  assert.equal(highlights.creates.at(-1).quote, 'splits the data in half.')
  await expect
    .poll(() => editorScroller.evaluate((element) => element.scrollLeft), 'The note scrolls back to its text')
    .toBe(0)
  await editorScroller.evaluate((element) => (element.style.overflow = ''))

  // The floating toolbar runs only the action clicked, whichever tool is armed.
  const selectByKeyboard = async () => {
    const alpha = await textBox(page, '.tiptap', 'Alpha')
    await page.mouse.click(alpha.left + 1, alpha.y)
    // ProseMirror writes its own selection back 20ms after gaining focus. A later timer of the same page runs after
    // that one, however busy the page is.
    await page.evaluate(() => new Promise((done) => setTimeout(done, 50)))
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowLeft' : 'Home')
    for (let i = 0; i < 'Alpha'.length; i += 1) await page.keyboard.press('Shift+ArrowRight')
    await floating.waitFor()
    await expect.poll(selectionText, 'The keyboard selects the first word').toEqual('Alpha')
  }
  await selectByKeyboard()
  await floating.getByRole('button', { name: 'Save as knowledge point', exact: true }).click()
  await knowledgeDialog.waitFor()
  await expect(
    knowledgeDialog.getByLabel('Term'),
    'The knowledge dialog prefills the selected word',
  ).toHaveValue('Alpha')
  await knowledgeDialog.getByRole('button', { name: 'Cancel' }).click()
  await knowledgeDialog.waitFor({ state: 'hidden' })
  await selectByKeyboard()
  await floating.getByRole('button', { name: 'Ask Vibe', exact: true }).click()
  await draft.waitFor()
  await expect.poll(() => quote.textContent(), 'Asking Vibe quotes the selected word').toEqual('Alpha')
  await cancelDraft()
  assert.equal(highlights.creates.length, 3, 'Opening the knowledge dialog and asking Vibe create no highlight')

  // Eraser: remove both highlights and confirm the removal survives a reload.
  await expect.poll(selectionText, 'The note selection is cleared before picking the eraser').toEqual('')
  await floating.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: 'Eraser', exact: true }).click()
  await expect(
    page.getByRole('button', { name: 'Eraser', exact: true }),
    'The eraser is armed for the next drags',
  ).toHaveAttribute('aria-pressed', 'true')
  for (const text of ['Entropy counts', 'splits the data']) {
    const target = highlights.stored.find(({ quote }) => quote.includes(text))
    assert.ok(target, 'A highlight covers ' + text)
    await expectHighlightDelete(page, highlights, [target.id], () => dragText(page, text))
  }
  await reload(page)
  await page.locator('.tiptap p').filter({ hasText: ENTROPY }).waitFor()
  await expect
    .poll(storedHighlights, 'The deleted highlights are gone from storage after reload')
    .toEqual([])
  await expect
    .poll(() => highlightRanges(page, 'green'), 'The deleted highlights stay unmarked after reload')
    .toEqual([])

  // Knowledge: drag a term, save it, and find it highlighted again after a reload.
  await tool('Knowledge').click()
  await expect(tool('Knowledge'), 'Knowledge is armed before dragging the term').toHaveAttribute('aria-pressed', 'true')
  await dragText(page, TERM)
  await knowledgeDialog.waitFor()
  await expect(knowledgeDialog.getByLabel('Term'), 'The knowledge dialog prefills the dragged term').toHaveValue(TERM)
  await knowledgeDialog.getByLabel('Definition').fill(DEFINITION)
  await knowledgeDialog.getByRole('button', { name: 'Add', exact: true }).click()
  await knowledgeDialog.waitFor({ state: 'hidden' })
  await expect
    .poll(
      () => points.map(({ term, definition, kind }) => ({ term, definition, kind })),
      'Adding the knowledge point stores its term, definition and kind',
    )
    .toEqual([{ term: TERM, definition: DEFINITION, kind: 'concept' }])
  await reload(page)
  await waitForRanges(page, 'knowledge-term', [TERM])
  await checkpoint('note-tools-knowledge')

  // Vibe Study: box three blocks and quote them whole.
  await tool('Vibe Study').click()
  await expect(tool('Vibe Study'), 'Vibe Study is armed before boxing blocks').toHaveAttribute('aria-pressed', 'true')
  await boxThreeBlocks(page, '.tiptap', { release: false })
  const marquee = page.getByTestId('note-block-marquee')
  await expect(marquee.locator('[data-marquee-block]'), 'The box reaches the three paragraphs under it').toHaveCount(3)
  assert.equal(await selectionText(), '', 'Boxing blocks leaves no browser selection')
  await checkpoint('note-tools-vibe-marquee')
  await page.mouse.up()
  await draft.waitFor()
  await expect
    .poll(() => quote.textContent(), 'Releasing the box quotes the three blocks whole')
    .toEqual(THREE_BLOCKS)
  await checkpoint('note-tools-vibe-draft')

  // Dragging the note's scrollbar scrolls it and leaves the draft and the typed question alone.
  await draft.fill('my half typed question')
  await dragScrollbar(page, noteScroller(page, '.tiptap'))
  assert.equal(await quote.textContent(), THREE_BLOCKS, 'Dragging the note scrollbar keeps the quoted text')
  assert.equal(
    await draft.inputValue(),
    'my half typed question',
    'Dragging the note scrollbar keeps the typed question',
  )

  // Escape and an empty box leave the draft as it is.
  const entropy = await block(page, '.tiptap', ENTROPY)
  await drag(
    page,
    { x: entropy.x + 6, y: entropy.y + 4 },
    { x: entropy.x + 80, y: entropy.y + entropy.height - 4 },
    { release: false },
  )
  await page.keyboard.press('Escape')
  await page.mouse.up()
  const alphaBlock = await block(page, '.tiptap', ALPHA)
  const entropyBlock = await block(page, '.tiptap', ENTROPY)
  const gap = (alphaBlock.y + alphaBlock.height + entropyBlock.y) / 2
  await drag(page, { x: entropyBlock.x + 10, y: gap }, { x: entropyBlock.x + 90, y: gap })
  await marquee.waitFor({ state: 'hidden' })
  assert.equal(await quote.textContent(), THREE_BLOCKS, 'Escape and an empty box keep the quoted text')
  await expect(tool('Vibe Study'), 'Escape and an empty box keep Vibe Study armed').toHaveAttribute(
    'aria-pressed',
    'true',
  )

  // A formula block has no text to quote.
  await page.locator('.tiptap .katex-display').first().click()
  await page.getByRole('alert').filter({ hasText: NO_TEXT }).waitFor()
  assert.equal(await quote.textContent(), THREE_BLOCKS, 'A formula with no text keeps the quoted text')
  await checkpoint('note-tools-notice')
  await tool('Vibe Study').click()
  await expectNoToolArmed('Clicking the active tool returns to plain selection before dismissing the notice')
  await page.getByRole('alert').filter({ hasText: NO_TEXT }).waitFor({ state: 'hidden' })
  await tool('Vibe Study').click()
  await expect(tool('Vibe Study'), 'Vibe Study is armed for the boxes under the notice').toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await quoteUnderNotice(page, '.tiptap')

  // A passage past the quote limit says that only its start is quoted.
  await page
    .locator('.tiptap p')
    .filter({ hasText: 'Longform' })
    .click({ position: { x: 20, y: 8 } })
  await page.getByText(TRUNCATED).waitFor()
  await expect
    .poll(
      () => quote.evaluate((element) => element.textContent.length),
      'The long passage quotes its first 2000 characters',
    )
    .toBe(2000)
  await checkpoint('note-tools-vibe-truncated')

  // The reading view boxes its blocks the same way.
  await openReading(page)
  await tools.waitFor()
  await tool('Vibe Study').click()
  await expect(tool('Vibe Study'), 'Vibe Study is armed in the reading view').toHaveAttribute('aria-pressed', 'true')
  await quoteUnderNotice(page, '.markdown-renderer')
  await boxThreeBlocks(page, '.markdown-renderer')
  await draft.waitFor()
  // The rendered Markdown keeps newline text between blocks, as a dragged selection there does.
  const quotedText = async () => (await quote.textContent()).replace(/\n+/g, '\n')
  await expect.poll(quotedText, 'The reading view quotes the three boxed blocks whole').toEqual(THREE_BLOCKS)

  // A wide table scrolls by its own bar.
  const tableBar = page.locator('.mineru-table-scrollbar')
  await tableBar.scrollIntoViewIfNeeded()
  await dragScrollbar(page, tableBar)
  assert.equal(await quotedText(), THREE_BLOCKS, 'Dragging the table scrollbar keeps the quoted text')

  // A box dragged out of the panel stops at its visible edge.
  const reading = noteScroller(page, '.markdown-renderer')
  const readingTop = (await stableBox(reading)).y
  await reading.evaluate((element) => (element.scrollTop = 0))
  const hiddenAbove = await block(page, '.markdown-renderer', ENTROPY)
  await reading.evaluate((element, by) => (element.scrollTop = by), hiddenAbove.y - readingTop - 4)
  const lowest = await block(page, '.markdown-renderer', MEDIAN)
  await drag(page, { x: lowest.x + 60, y: lowest.y + lowest.height / 2 }, { x: lowest.x + 160, y: readingTop - 30 })
  await page.waitForFunction((alpha) => !document.querySelector('blockquote').textContent.includes(alpha), ALPHA)
  await expect
    .poll(quotedText, 'The box dragged above the panel stops at its visible top edge')
    .toEqual([ENTROPY, MEDIAN].join('\n'))

  // A touch tap on a phone quotes the block, and the sheet it opens stays open.
  const touch = await context.newCDPSession(page)
  await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true })
  await page.setViewportSize({ width: 390, height: 844 })
  for (const [view, root] of [
    [open, '.tiptap'],
    [openReading, '.markdown-renderer'],
  ]) {
    await view(page)
    await tool('Vibe Study').click()
    await expect(tool('Vibe Study'), 'Vibe Study is armed before the touch tap').toHaveAttribute('aria-pressed', 'true')
    const target = await block(page, root, ENTROPY)
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: target.x + 40, y: target.y + target.height / 2 }],
    })
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await draft.waitFor()
    // Outlasts the tap's click and the sheet's slide.
    await page.waitForTimeout(600)
    assert.ok(await draft.isVisible(), 'The sheet stays open after the tap')
    assert.equal((await quote.textContent()).trim(), ENTROPY, 'The tap quotes the tapped block')
    await checkpoint('note-tools-vibe-touch' + (root === '.tiptap' ? '-edit' : '-read'))
  }
  await touch.send('Emulation.setTouchEmulationEnabled', { enabled: false })
  await page.setViewportSize({ width: 1440, height: 900 })

  await page.waitForTimeout(AUTOSAVE_WINDOW)
  assert.equal(note.writes.length, 0, 'No tool writes the note body')
  assert.equal(note.content, CONTENT, 'The tools leave the note body unchanged')

  // Typing carries on where the editor was after a tool or Escape consumes the selection.
  // Last, because these keystrokes do write the note.
  const typed = (text) =>
    page.waitForFunction((text) => document.querySelector('.tiptap').textContent.includes(text), text)
  await open(page)
  await tools.waitFor()
  await dragText(page, 'Alpha sentence')
  await floating.waitFor()
  await page.keyboard.press('Escape')
  await floating.waitFor({ state: 'hidden' })
  await page.keyboard.type('EscTyped')
  await typed('Alpha sentenceEscTyped stays put.')

  await tool('Highlight').click()
  await expect(tool('Highlight'), 'Highlight is armed before the drag that types after it').toHaveAttribute(
    'aria-pressed',
    'true',
  )
  const afterTool = response('POST', '/highlights', 'Highlight drag before typing after the tool')
  await dragText(page, 'Entropy counts')
  await afterTool
  await page.keyboard.type('ToolTyped')
  await typed('Entropy countsToolTyped microstates.')
}
