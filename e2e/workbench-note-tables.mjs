import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { expectHighlightDelete, highlightApi } from './workbench-highlight.mjs'
import { noteScroller, textBox } from './workbench-note-tools.mjs'
import { expect } from './workbench-wait.mjs'

const SPAN_TABLE = `<table><thead><tr><th>HA</th><th>HB</th><th>HC</th></tr></thead><tbody>
<tr><td rowspan="2">SPANA group</td><td>R1B text</td><td>R1C text</td></tr>
<tr><td>R2B text</td><td>R2C text</td></tr>
<tr><td>R3A text</td><td>R3B text</td><td rowspan="2">SPANC side</td></tr>
<tr><td>R4A text</td><td>R4B text</td></tr>
<tr><td colspan="2">WIDEA both</td><td>R5C text</td></tr></tbody></table>`
const PARAGRAPH = 'Intro above the table.'
const SPAN_NOTE = [PARAGRAPH, SPAN_TABLE, ...Array(32).fill('Paragraph after the table.')].join('\n\n')
const CELLS = {
  HA: 'HA', HB: 'HB', HC: 'HC', SPANA: 'SPANA group', R1B: 'R1B text', R1C: 'R1C text', R2B: 'R2B text', R2C: 'R2C text',
  R3A: 'R3A text', R3B: 'R3B text', SPANC: 'SPANC side', R4A: 'R4A text', R4B: 'R4B text', WIDEA: 'WIDEA both', R5C: 'R5C text',
}
const SPAN_COUNT = Object.keys(CELLS).length
const WIDE_HEADER = Array.from({ length: 14 }, (_, index) => `header_${String(index + 1).padStart(2, '0')}`)
const WIDE_CELLS = Array.from({ length: 14 }, (_, index) => `cell_${String(index + 1).padStart(2, '0')}`)
const WIDE_TABLE = [WIDE_HEADER, WIDE_HEADER.map(() => '---'), WIDE_CELLS].map((row) => '| ' + row.join(' | ') + ' |').join('\n')
const LEAD = 'Lead paragraph before the wide table.'
const TRAIL = 'Trail paragraph after the wide table.'
const WIDE_NOTE = [LEAD, WIDE_TABLE, TRAIL].join('\n\n')
const PLAIN_NOTE = [LEAD, TRAIL].join('\n\n')

const shotsDir = process.env.NOTE_TABLES_SHOTS
/** A key state screenshot; written only when NOTE_TABLES_SHOTS names a directory. */
async function shot(page, mode, state) {
  if (!shotsDir) return
  await mkdir(shotsDir, { recursive: true })
  await page.screenshot({ path: path.join(shotsDir, `${mode}-${state}.png`) })
}

const stripSpace = (text) => text.replace(/\s+/g, '')

async function paintedSegments(page, name = 'note-tool-selection') {
  return page.evaluate((name) => Array.from(CSS.highlights.get(name) ?? [], (range) => range.toString()), name)
}

async function waitForPainted(page, name, expected, step) {
  await page
    .waitForFunction(
      ({ name, expected }) => {
        const entry = CSS.highlights.get(name)
        const actual = entry ? Array.from(entry, (range) => range.toString().replace(/\s+/g, '')) : []
        const wanted = expected.map((text) => text.replace(/\s+/g, '')).sort()
        return JSON.stringify([...actual].sort()) === JSON.stringify(wanted) && actual.length === expected.length
      },
      { name, expected },
      { timeout: 12_000 },
    )
    .catch((error) => {
      throw new Error(`Waiting for painted ${name} (${step})\n${error.message}`)
    })
}

const noteBar = (page) => page.getByRole('toolbar', { name: 'Note tools' }).locator('..')

async function isToolActive(page, name) {
  return page.evaluate((name) => {
    const toolbar = Array.from(document.querySelectorAll('[role="toolbar"]')).find((element) => element.getAttribute('aria-label') === 'Note tools')
    if (!toolbar) return false
    return Array.from(toolbar.querySelectorAll('button')).some(
      (button) =>
        button.getAttribute('aria-label') === name && (button.getAttribute('aria-pressed') === 'true' || button.getAttribute('aria-checked') === 'true'),
    )
  }, name)
}

async function activateTool(page, name) {
  if (await isToolActive(page, name)) return
  const bar = noteBar(page)
  const direct = bar.getByRole('button', { name, exact: true })
  if (await direct.isVisible().catch(() => false)) await direct.click()
  else {
    await bar.getByRole('button', { name: 'More tools', exact: true }).click()
    await bar.getByRole('menuitemradio', { name, exact: true }).click()
  }
  await expect.poll(() => isToolActive(page, name), `${name} is armed`).toBe(true)
}

async function activateEraser(page) {
  await activateTool(page, 'Highlight')
  const bar = noteBar(page)
  const eraser = bar.getByRole('button', { name: 'Eraser', exact: true })
  if (await eraser.isVisible().catch(() => false)) await eraser.click()
  else {
    await bar.getByRole('button', { name: 'More tools', exact: true }).click()
    await bar.getByRole('menuitemradio', { name: 'Eraser', exact: true }).click()
  }
  await expect(eraser, 'The eraser is armed').toHaveAttribute('aria-pressed', 'true')
}

async function chooseHighlightColor(page, name) {
  const color = noteBar(page).getByRole('button', { name, exact: true })
  if (!((await color.getAttribute('aria-pressed').catch(() => null)) ?? '').includes('true')) await color.click()
  await expect(color, `${name} is chosen`).toHaveAttribute('aria-pressed', 'true')
}

async function tableEdges(page, root) {
  return page.evaluate((root) => {
    const table = document.querySelector(`${root} table`)
    if (!table) throw new Error('No table under ' + root)
    const box = table.getBoundingClientRect()
    // In the blank beside the note body, clear of the table and its cells.
    return { left: box.left - 12, right: box.right + 12, top: box.top, bottom: box.bottom }
  }, root)
}

async function cellText(page, root, token) {
  return textBox(page, root, CELLS[token] ?? token)
}

async function tableGutters(page, root, rowToken) {
  const y = (await cellText(page, root, rowToken)).y
  const edges = await tableEdges(page, root)
  return { left: { x: edges.left, y }, right: { x: edges.right, y } }
}

async function scrollSpanAbovePanel(page, root, token) {
  const span = await cellText(page, root, token)
  const view = await noteScroller(page, root).evaluate((panel, bottom) => {
    const top = panel.getBoundingClientRect().top + panel.clientTop
    panel.scrollTop += Math.ceil(bottom - top) + 2
    return { top, bottom: top + panel.clientHeight }
  }, span.bottom)
  assert.ok((await cellText(page, root, token)).bottom < view.top, `${token} text is above the panel`)
  return view
}

/** Gestures over the spanning table, each with the ordered passages its ranges cover. */
function spanGestures(page, root) {
  const gutters = (row) => async () => {
    const { left, right } = await tableGutters(page, root, row)
    return { from: left, to: right }
  }
  const rowHeight = async (row) => (await cellText(page, root, row)).y
  const fromAbove = async () => {
    const start = await textBox(page, root, 'above')
    const end = await cellText(page, root, 'SPANA')
    return { from: { x: start.left + 1, y: start.y }, to: { x: end.right - 1, y: await rowHeight('R2B') } }
  }
  return [
    { name: 'row2-gutters', cells: ['SPANA', 'R2B', 'R2C'], quotes: ['SPANA group', 'R2B text\nR2C text'], build: gutters('R2B') },
    { name: 'row4-gutters', cells: ['R4A', 'R4B', 'SPANC'], quotes: ['SPANC side\nR4A text\nR4B text'], build: gutters('R4A') },
    { name: 'row5-gutters', cells: ['WIDEA', 'R5C'], quotes: ['WIDEA both\nR5C text'], build: gutters('R5C') },
    { name: 'from-paragraph-to-row2-spana', cells: ['HA', 'HB', 'HC', 'SPANA', 'R1B', 'R1C'], quotes: ['above the table.\n\n\nHA\nHB\nHC\nSPANA group\nR1B text\nR1C text'], build: fromAbove },
  ]
}

function seedCells(store, cells) {
  const ids = new Map()
  for (const [key, quote] of Object.entries(cells)) {
    const id = `seeded-${key.replace(/\s+/g, '-')}`
    store.stored.push({ id, color: 'yellow', quote, start: 0, prefix: '', suffix: '', group_id: null, created_at: '2026-12-19T00:00:00Z' })
    ids.set(key, id)
  }
  return ids
}

function cellKeysOfQuotes(quotes, cells) {
  const flat = stripSpace(quotes.join(''))
  return Object.keys(cells).filter((key) => flat.includes(stripSpace(cells[key])))
}

/** Chrome scrolls a box sideways while a selection drag is within 20px of its edge. */
const EDGE_SCROLL_BELT = 20

async function dragDown(page, from, to, { steps = 8, via } = {}) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  if (via) await page.mouse.move(via.x, via.y)
  if (to) await page.mouse.move(to.x, to.y, { steps })
}

/** The next highlight POST. A step that throws before awaiting it reports its own error. */
const highlightsPost = (page) => {
  const posted = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/highlights'))
  posted.catch(() => undefined)
  return posted
}

async function readSpanning(page, context, mode) {
  const { note, openReading: view, reloadReading: refresh, checkpoint, store } = context
  const root = '.markdown-renderer'
  const loadSpan = async ({ seed = false, legacy } = {}) => {
    note.content = SPAN_NOTE
    store.stored.splice(0, store.stored.length)
    const ids = seed ? seedCells(store, CELLS) : null
    if (legacy) store.stored.push(legacy)
    await view(page)
    await page.locator(root + ' table').waitFor()
    await page.waitForFunction(({ root, text }) => document.querySelector(root)?.textContent?.includes(text), { root, text: Object.values(CELLS).at(-1) })
    if (seed) await waitForPainted(page, 'note-highlight-yellow', Object.values(CELLS), 'seeded cells')
    return ids
  }
  const gestures = spanGestures(page, root)
  const grouped = gestures[0]

  const checkHighlight = async (gesture) => {
    // Highlight: one drag, one POST, the painted ranges before release, and what a refresh paints.
    await loadSpan()
    await activateTool(page, 'Highlight')
    await chooseHighlightColor(page, 'Yellow highlight')
    const points = await gesture.build()
    const beforeCreates = store.creates.length
    await dragDown(page, points.from, points.to)
    await waitForPainted(page, 'note-tool-selection', gesture.quotes, `${gesture.name} drag paint`)
    const painted = await paintedSegments(page)
    assert.deepEqual(painted.map(stripSpace), gesture.quotes.map(stripSpace), `${gesture.name} painted range`)
    await shot(page, mode, `span-highlight-dragging-${gesture.name}`)
    const posted = highlightsPost(page)
    await page.mouse.up()
    const response = await posted
    assert.equal(response.status(), 201, `${gesture.name} POST status`)
    assert.equal(store.creates.length - beforeCreates, 1, `${gesture.name} sends one POST`)
    const body = store.creates.at(-1)
    assert.equal(body.color, 'yellow', `${gesture.name} color`)
    const requested = [body.quote, ...(body.more ?? []).map((item) => item.quote)]
    assert.deepEqual(requested, gesture.quotes, `${gesture.name} request quotes`)
    assert.deepEqual((await response.json()).replaced_ids, [], `${gesture.name} replaced none`)
    await waitForPainted(page, 'note-highlight-yellow', gesture.quotes, `${gesture.name} created paint`)
    await shot(page, mode, `span-highlight-created-${gesture.name}`)
    await refresh(page)
    await page.locator(root + ' table').waitFor()
    await waitForPainted(page, 'note-highlight-yellow', gesture.quotes, `${gesture.name} refreshed paint`)
    assert.deepEqual(store.stored.map((item) => item.quote), gesture.quotes, `${gesture.name} stored quotes`)
    if (gesture.quotes.length > 1) assert.ok(store.stored.every((item) => item.group_id === store.stored[0].group_id && item.group_id))
    else assert.equal(store.stored[0].group_id, null)
    await shot(page, mode, `span-highlight-refreshed-${gesture.name}`)
    await checkpoint(`span-highlight-${gesture.name}`)
  }
  const checkEraser = async (gesture) => {
    const ids = await loadSpan({ seed: true })
    await activateEraser(page)
    const eraserPoints = await gesture.build()
    await dragDown(page, eraserPoints.from, eraserPoints.to)
    await waitForPainted(page, 'note-tool-selection', gesture.quotes, `${gesture.name} eraser paint`)
    const erasedPaint = await paintedSegments(page)
    assert.deepEqual(erasedPaint.map(stripSpace), gesture.quotes.map(stripSpace), `${gesture.name} eraser painted range`)
    await shot(page, mode, `span-eraser-dragging-${gesture.name}`)
    const touched = cellKeysOfQuotes(gesture.quotes, CELLS)
    assert.deepEqual([...touched].sort(), [...gesture.cells].sort(), `${gesture.name} gesture cells`)
    await expectHighlightDelete(page, store, touched.map((key) => ids.get(key)), () => page.mouse.up())
    const remainingKeys = Object.keys(CELLS).filter((key) => !touched.includes(key))
    const remainingQuotes = remainingKeys.map((key) => CELLS[key])
    await waitForPainted(page, 'note-highlight-yellow', remainingQuotes, `${gesture.name} remaining paint`)
    await shot(page, mode, `span-eraser-created-${gesture.name}`)
    await refresh(page)
    await page.locator(root + ' table').waitFor()
    await waitForPainted(page, 'note-highlight-yellow', remainingQuotes, `${gesture.name} eraser refreshed paint`)
    assert.deepEqual(store.stored.map((item) => item.id).sort(), remainingKeys.map((key) => ids.get(key)).sort(), `${gesture.name} remaining ids`)
    await shot(page, mode, `span-eraser-refreshed-${gesture.name}`)
    await checkpoint(`span-eraser-${gesture.name}`)
  }
  for (const gesture of gestures) await checkHighlight(gesture)
  await checkEraser(grouped)
  // Recolor and remove one segment of a grouped highlight from its popover.
  store.stored.splice(0, store.stored.length)
  await loadSpan()
  await activateTool(page, 'Highlight')
  await chooseHighlightColor(page, 'Yellow highlight')
  const groupedPoints = await grouped.build()
  const groupedCreate = highlightsPost(page)
  await dragDown(page, groupedPoints.from, groupedPoints.to)
  await waitForPainted(page, 'note-tool-selection', grouped.quotes, 'grouped drag paint')
  await page.mouse.up()
  assert.equal((await groupedCreate).status(), 201)
  await waitForPainted(page, 'note-highlight-yellow', grouped.quotes, 'grouped created paint')
  await refresh(page)
  await waitForPainted(page, 'note-highlight-yellow', grouped.quotes, 'grouped refreshed paint')
  const groupId = store.stored[0].group_id
  assert.ok(groupId, 'the grouped highlight shares a group_id')
  const segment = await cellText(page, root, 'R2B')
  await page.mouse.click(segment.left + 1, segment.y)
  const popover = page.getByRole('dialog', { name: 'Note highlight' })
  await popover.waitFor()
  await expect(popover.getByRole('button', { name: 'Yellow highlight', exact: true }), 'popover starts yellow').toHaveAttribute('aria-pressed', 'true')
  await shot(page, mode, 'span-highlight-popover')
  const recolor = page.waitForResponse(
    (response) => response.request().method() === 'PATCH' && new URL(response.url()).pathname.includes('/highlights/') && !new URL(response.url()).pathname.endsWith('/anchors'),
  )
  const beforePatches = store.patches.filter((patch) => patch.body?.color).length
  await popover.getByRole('button', { name: 'Purple highlight', exact: true }).click()
  assert.equal((await recolor).status(), 200)
  assert.equal(store.patches.filter((patch) => patch.body?.color).length - beforePatches, 1, 'one recolor PATCH')
  await waitForPainted(page, 'note-highlight-purple', grouped.quotes, 'grouped recolored paint')
  await page.waitForFunction(() => !CSS.highlights.has('note-highlight-yellow'))
  assert.ok(store.stored.every((item) => item.color === 'purple' && item.group_id === groupId))
  await shot(page, mode, 'span-highlight-recolored')
  await page.keyboard.press('Escape')
  await popover.waitFor({ state: 'hidden' })
  await refresh(page)
  await waitForPainted(page, 'note-highlight-purple', grouped.quotes, 'grouped recolored refreshed paint')
  await shot(page, mode, 'span-highlight-recolored-refreshed')
  const firstSegment = await cellText(page, root, 'SPANA')
  await page.mouse.click(firstSegment.left + 1, firstSegment.y)
  const deletePopover = page.getByRole('dialog', { name: 'Note highlight' })
  await deletePopover.waitFor()
  await expectHighlightDelete(page, store, [store.stored[0].id], () =>
    deletePopover.getByRole('button', { name: 'Remove highlight', exact: true }).click(),
  )
  await page.waitForFunction(() => !CSS.highlights.has('note-highlight-purple'))
  await expect.poll(() => store.stored.length, 'grouped delete clears every segment').toBe(0)
  await shot(page, mode, 'span-highlight-deleted')
  await refresh(page)
  await page.waitForFunction(() => !CSS.highlights.has('note-highlight-yellow') && !CSS.highlights.has('note-highlight-purple'))
  assert.equal(store.stored.length, 0)
  await shot(page, mode, 'span-highlight-deleted-refreshed')
  // Escape during a drag cancels that gesture, sends nothing and keeps the tool armed.
  await loadSpan()
  await activateTool(page, 'Highlight')
  await chooseHighlightColor(page, 'Yellow highlight')
  const escapePoints = await grouped.build()
  const beforeEscape = store.creates.length
  await dragDown(page, escapePoints.from, escapePoints.to)
  await waitForPainted(page, 'note-tool-selection', grouped.quotes, 'Escape paint')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !CSS.highlights.has('note-tool-selection'))
  await page.mouse.up()
  await page.evaluate(() => new Promise((done) => setTimeout(done, 120)))
  assert.equal(store.creates.length, beforeEscape, 'Escape sends no POST')
  assert.deepEqual(await paintedSegments(page), [], 'Escape leaves no painted range')
  await expect(noteBar(page).getByRole('button', { name: 'Highlight', exact: true }), 'Escape keeps Highlight armed').toHaveAttribute('aria-pressed', 'true')
  await shot(page, mode, 'esc-highlight')
  // Knowledge quotes the same cells, joining the passages the drag covers.
  store.stored.splice(0, store.stored.length)
  await loadSpan()
  await activateTool(page, 'Knowledge')
  const beforeKnowledgeCreates = store.creates.length
  const knowledgePoints = await grouped.build()
  await dragDown(page, knowledgePoints.from, knowledgePoints.to)
  await waitForPainted(page, 'note-tool-selection', grouped.quotes, 'Knowledge drag paint')
  await page.mouse.up()
  const knowledgeDialog = page.getByRole('dialog', { name: 'Add knowledge point' })
  await knowledgeDialog.waitFor()
  const term = await knowledgeDialog.getByLabel('Term').inputValue()
  assert.equal(term, 'SPANA group R2B text R2C text', 'Knowledge term is the dragged row')
  assert.ok(!term.includes('R1B') && !term.includes('R1C'), 'Knowledge term omits the row above')
  await shot(page, mode, 'knowledge-dialog')
  await knowledgeDialog.getByRole('button', { name: 'Cancel' }).click()
  await knowledgeDialog.waitFor({ state: 'hidden' })
  assert.equal(store.creates.length, beforeKnowledgeCreates, 'Knowledge creates no highlight')

  // A legacy stored highlight without group_id still paints.
  await loadSpan({ legacy: { id: 'legacy-highlight', color: 'green', quote: 'R2C text', start: 0, prefix: '', suffix: '', created_at: '2026-12-19T00:00:00Z' } })
  await waitForPainted(page, 'note-highlight-green', ['R2C text'], 'legacy highlight paint')
  assert.ok(!Object.hasOwn(store.stored[0], 'group_id'), 'the legacy entry has no group_id')
  await shot(page, mode, 'legacy-highlight')

  // The note remembers the last row in view across reloads. Run the scrolled gesture last.
  await checkHighlight({
    ...grouped,
    name: `${grouped.name}-scrolled`,
    build: async () => {
      const { top, bottom } = await scrollSpanAbovePanel(page, root, 'SPANA')
      const points = await grouped.build()
      assert.ok(points.from.y > top && points.from.y < bottom, `${grouped.name} is in view`)
      return points
    },
  })
}

async function wideGeometry(page, root, boxSelector) {
  return page.evaluate(({ root, boxSelector }) => {
    const noteRoot = document.querySelector(root)
    if (!noteRoot) throw new Error('No note root ' + root)
    const scroller = noteRoot.closest('div.overflow-auto')
    const box = document.querySelector(boxSelector)
    if (!box) throw new Error('No table box ' + boxSelector)
    const paragraphs = Array.from(noteRoot.querySelectorAll('p'))
    const widthOf = (text) => paragraphs.find((element) => element.textContent === text)?.getBoundingClientRect().width ?? null
    const boxRect = box.getBoundingClientRect()
    const boxLeft = boxRect.left + box.clientLeft
    const boxTop = boxRect.top + box.clientTop
    return {
      noteScrollWidth: scroller.scrollWidth, noteClientWidth: scroller.clientWidth, noteScrollLeft: scroller.scrollLeft,
      boxScrollWidth: box.scrollWidth, boxClientWidth: box.clientWidth, boxScrollLeft: box.scrollLeft,
      boxLeft, boxRight: boxLeft + box.clientWidth, boxTop, boxBottom: boxTop + box.clientHeight,
      leadWidth: widthOf('Lead paragraph before the wide table.'), trailWidth: widthOf('Trail paragraph after the wide table.'),
    }
  }, { root, boxSelector })
}

async function visibleRowCells(page, root, boxSelector, rowToken) {
  return page.evaluate(
    ({ root, boxSelector, text }) => {
      const noteRoot = document.querySelector(root)
      const box = document.querySelector(boxSelector)
      const boxRect = box.getBoundingClientRect()
      const clipLeft = boxRect.left + box.clientLeft
      const clipRight = clipLeft + box.clientWidth
      const walker = document.createTreeWalker(noteRoot, NodeFilter.SHOW_TEXT)
      let node = null
      for (let current = walker.nextNode(); current && !node; current = walker.nextNode()) if (current.data.includes(text)) node = current
      if (!node) throw new Error('No table text ' + text)
      const row = node.parentElement.closest('tr')
      return Array.from(row.querySelectorAll('td, th')).map((cell) => {
        const content = cell.textContent.trim()
        const rect = cell.getBoundingClientRect()
        const textNode = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT).nextNode()
        const data = textNode.data
        const glyph = document.createRange()
        glyph.selectNodeContents(textNode)
        const textRect = glyph.getBoundingClientRect()
        const charRects = Array.from(data, (_, index) => {
          const range = document.createRange()
          range.setStart(textNode, index)
          range.setEnd(textNode, index + 1)
          const char = range.getBoundingClientRect()
          return { left: char.left, right: char.right }
        })
        const charIndexes = (accept) => charRects.map((char, index) => (accept(char) ? index : -1)).filter((index) => index >= 0)
        const visibleIndexes = charIndexes((char) => char.right > clipLeft && char.left < clipRight)
        const fullyIndexes = charIndexes((char) => char.left >= clipLeft - 0.5 && char.right <= clipRight + 0.5)
        return {
          text: content, data, left: rect.left, right: rect.right, textLeft: textRect.left, textRight: textRect.right,
          fullyVisible: rect.left >= clipLeft - 0.5 && rect.right <= clipRight + 0.5, visible: visibleIndexes.length > 0,
          firstVisible: visibleIndexes[0] ?? -1, lastVisible: visibleIndexes.at(-1) ?? -1,
          firstFully: fullyIndexes[0] ?? -1, lastFully: fullyIndexes.at(-1) ?? -1,
        }
      })
    },
    { root, boxSelector, text: rowToken },
  )
}

function cellFullyShown(cell, clipLeft, clipRight) {
  return cell.firstFully === 0 && cell.lastFully === cell.data.length - 1 && cell.textLeft >= clipLeft - 0.5 && cell.textRight <= clipRight + 0.5
}

function assertVisibleQuote(cells, { from, to }, flatQuote, clip, step) {
  assert.ok(from < to, `${step}: the quote spans several cells`)
  for (const cell of cells) {
    if (!cell.visible) assert.ok(!flatQuote.includes(stripSpace(cell.text)), `${step}: hidden cell ${cell.text} is not quoted`)
  }
  const first = cells[from]
  const last = cells[to]
  const starts = []
  if (cellFullyShown(first, clip.boxLeft, clip.boxRight)) starts.push(first.data)
  else for (let index = Math.max(first.firstVisible, 0); index <= Math.max(first.firstFully, first.firstVisible); index += 1) starts.push(first.data.slice(index))
  const ends = []
  if (cellFullyShown(last, clip.boxLeft, clip.boxRight)) ends.push(last.data)
  else for (let length = Math.max(last.lastFully + 1, last.firstVisible + 1, 1); length <= last.lastVisible + 1; length += 1) ends.push(last.data.slice(0, length))
  const middle = cells.slice(from + 1, to).map((cell) => {
    assert.ok(cellFullyShown(cell, clip.boxLeft, clip.boxRight), `${step}: cell ${cell.text} in the quoted span is fully visible`)
    return cell.data
  })
  const wanted = starts.flatMap((start) => ends.map((end) => start + middle.join('') + end))
  assert.ok(wanted.includes(flatQuote), `${step}: quoted text is the visible slice ${JSON.stringify(wanted)}`)
}

async function dragAdjacentVisible(page, root, boxSelector, rowToken) {
  const cells = await visibleRowCells(page, root, boxSelector, rowToken)
  const pair = cells.filter((cell) => cell.fullyVisible).slice(0, 2)
  assert.equal(pair.length, 2, 'two adjacent cells are fully visible in the table box')
  assert.equal(cells.indexOf(pair[1]), cells.indexOf(pair[0]) + 1, 'the visible cells are adjacent')
  const y = (await textBox(page, root, pair[0].text)).y
  return {
    from: { x: pair[0].textLeft + 1, y },
    to: { x: pair[1].textRight - 1, y },
    quotes: [`${pair[0].text}\n${pair[1].text}`],
    cells: [pair[0].text, pair[1].text],
  }
}

async function wheelTable(page, boxSelector) {
  const box = page.locator(boxSelector)
  const metrics = await box.evaluate((element) => {
    element.scrollLeft = 0
    const rect = element.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })
  await page.mouse.move(metrics.x, metrics.y)
  await page.mouse.wheel(300, 0)
  await page.waitForFunction((selector) => document.querySelector(selector).scrollLeft > 0, boxSelector)
  return box.evaluate((element) => element.scrollLeft)
}

async function scrollTableToMiddle(page, boxSelector) {
  await page.locator(boxSelector).evaluate((element) => {
    element.scrollLeft = Math.round((element.scrollWidth - element.clientWidth) / 2)
  })
  await page.waitForFunction((selector) => {
    const element = document.querySelector(selector)
    return element.scrollLeft > 0 && element.scrollLeft < element.scrollWidth - element.clientWidth
  }, boxSelector)
  return page.locator(boxSelector).evaluate((element) => element.scrollLeft)
}

async function waitForWideBox(page, boxSelector) {
  await page.waitForFunction((boxSelector) => {
    const box = document.querySelector(boxSelector)
    return !!box && box.scrollWidth > box.clientWidth + 1
  }, boxSelector)
}

async function prepareWide(page, { store, refresh, boxSelector }, middle = false) {
  store.stored.splice(0, store.stored.length)
  await refresh(page)
  await waitForWideBox(page, boxSelector)
  await activateTool(page, 'Highlight')
  await chooseHighlightColor(page, 'Yellow highlight')
  if (middle) await scrollTableToMiddle(page, boxSelector)
}

async function assertDragMatchesRequest(page, points, step, { store, during } = {}) {
  const before = store.creates.length
  const posted = highlightsPost(page)
  await dragDown(page, points.from, points.to, { via: points.via })
  await page.waitForFunction(() => {
    const entry = CSS.highlights.get('note-tool-selection')
    return !!entry && Array.from(entry).length > 0
  })
  const painted = await paintedSegments(page)
  if (points.quotes) assert.deepEqual(painted.map(stripSpace), points.quotes.map(stripSpace), `${step} painted range`)
  if (during) await during(painted)
  await page.mouse.up()
  const response = await posted
  assert.equal(response.status(), 201, `${step} POST status`)
  assert.equal(store.creates.length - before, 1, `${step} sends one POST`)
  const body = store.creates.at(-1)
  const quotes = [body.quote, ...(body.more ?? []).map((item) => item.quote)]
  assert.deepEqual(painted.map(stripSpace), quotes.map(stripSpace), `${step} painted range equals request`)
  if (points.quotes) assert.deepEqual(quotes, points.quotes, `${step} request quotes`)
  return { painted, body, quotes }
}

async function armPointerUp(page) {
  await page.evaluate(() => {
    window.__noteTablesPointerUp = null
    document.addEventListener('pointerup', () => {
      const entry = CSS.highlights.get('note-tool-selection')
      window.__noteTablesPointerUp = entry ? Array.from(entry, (range) => range.toString()) : []
    }, { capture: true, once: true })
  })
}

async function takePointerUp(page) {
  return page.evaluate(() => {
    const painted = window.__noteTablesPointerUp
    delete window.__noteTablesPointerUp
    return painted
  })
}

async function wideTable(page, context, { mode, root, boxSelector, view, refresh }) {
  const { note, checkpoint, store } = context
  const tag = mode === 'edit' ? 'edit wide' : 'wide'
  const who = mode === 'edit' ? 'editing ' : ''

  note.content = PLAIN_NOTE
  store.stored.splice(0, store.stored.length)
  await view(page)
  await page.locator(root).waitFor()
  await page.waitForFunction((root) => document.querySelector(root)?.textContent?.includes('Trail paragraph after the wide table.'), root)
  const plain = await page.evaluate((root) => {
    const paragraphs = Array.from(document.querySelector(root).querySelectorAll('p'))
    const width = (text) => paragraphs.find((element) => element.textContent === text).getBoundingClientRect().width
    return { lead: width('Lead paragraph before the wide table.'), trail: width('Trail paragraph after the wide table.') }
  }, root)

  note.content = WIDE_NOTE
  await view(page)
  await page.waitForFunction(
    ({ root, boxSelector }) => {
      const noteRoot = document.querySelector(root)
      const box = document.querySelector(boxSelector)
      if (!noteRoot || !box) return false
      const scroller = noteRoot.closest('div.overflow-auto')
      return noteRoot.textContent.includes('Trail paragraph after the wide table.') && box.scrollWidth > box.clientWidth + 1 && scroller.scrollWidth <= scroller.clientWidth
    },
    { root, boxSelector },
  )
  const metrics = await wideGeometry(page, root, boxSelector)
  assert.equal(metrics.leadWidth, plain.lead, `the ${who}paragraph before the table keeps its width`)
  assert.equal(metrics.trailWidth, plain.trail, `the ${who}paragraph after the table keeps its width`)
  assert.ok(metrics.boxScrollWidth > metrics.boxClientWidth, `the ${who}table scrolls inside its own box`)
  assert.ok(metrics.noteScrollWidth <= metrics.noteClientWidth, `the ${who}note scroller does not scroll sideways`)
  await checkpoint(`wide-${mode}-layout`)
  await shot(page, mode, 'wide-layout')
  const wheeled = await wheelTable(page, boxSelector)
  assert.ok(wheeled > 0, `the wheel scrolls the ${who}table box sideways`)
  assert.equal(await noteScroller(page, root).evaluate((element) => element.scrollLeft), 0, `the ${who}note stays at 0 after the wheel`)
  await shot(page, mode, 'wide-wheel-scrolled')
  await checkpoint(`wide-${mode}-wheel`)
  if (mode === 'read') {
    // Reading: Tab moves focus onto the table box and ArrowRight scrolls it.
    await page.locator(boxSelector).evaluate((element) => (element.scrollLeft = 0))
    await page.evaluate(() => document.activeElement?.blur?.())
    let focused = false
    for (let step = 0; step < 120; step += 1) {
      await page.keyboard.press('Tab')
      focused = await page.evaluate((selector) => document.activeElement === document.querySelector(selector), boxSelector)
      if (focused) break
    }
    assert.ok(focused, 'Tab reaches the scrollable table box')
    const before = await page.locator(boxSelector).evaluate((element) => element.scrollLeft)
    await page.keyboard.press('ArrowRight')
    await page.waitForFunction(({ selector, before }) => document.querySelector(selector).scrollLeft > before, { selector: boxSelector, before })
    await shot(page, mode, 'wide-keyboard-scrolled')
    await checkpoint(`wide-${mode}-keyboard`)
  } else {
    // Move the caret into the last column and type: the cell holding the caret is visible in the box.
    store.stored.splice(0, store.stored.length)
    await refresh(page)
    await waitForWideBox(page, boxSelector)
    await page.locator(boxSelector).evaluate((element) => (element.scrollLeft = 0))
    const lastCellText = WIDE_CELLS.at(-1)
    const boxInfo = await page.locator(boxSelector).evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })
    await page.mouse.move(boxInfo.x, boxInfo.y)
    for (let step = 0; step < 40; step += 1) {
      const atEnd = await page.locator(boxSelector).evaluate((element) => element.scrollLeft >= element.scrollWidth - element.clientWidth - 1)
      if (atEnd) break
      await page.mouse.wheel(300, 0)
    }
    await page.waitForFunction((selector) => {
      const element = document.querySelector(selector)
      return element.scrollLeft >= element.scrollWidth - element.clientWidth - 1
    }, boxSelector)
    const last = await textBox(page, root, lastCellText)
    await page.mouse.click(last.right - 1, last.y)
    await page.waitForFunction(() => document.activeElement?.classList.contains('tiptap') || !!document.activeElement?.closest('.tiptap'))
    const caretInLast = await page.evaluate(() => window.getSelection?.()?.anchorNode?.parentElement?.closest('td, th')?.textContent ?? '')
    assert.ok(caretInLast.includes(lastCellText), 'the click places the caret in the last cell')
    await page.locator(boxSelector).evaluate((element) => (element.scrollLeft = 0))
    await page.waitForFunction(
      ({ selector, text }) => {
        const element = document.querySelector(selector)
        const cell = Array.from(element.querySelectorAll('td, th')).find((item) => item.textContent.includes(text))
        if (!cell) return false
        const clip = element.getBoundingClientRect()
        return cell.getBoundingClientRect().left >= clip.left + element.clientLeft + element.clientWidth
      },
      { selector: boxSelector, text: lastCellText },
    )
    await page.keyboard.type('Zed')
    await page.waitForFunction(({ root, text }) => document.querySelector(root)?.textContent?.includes(text), { root, text: lastCellText + 'Zed' })
    const lastGlyph = await textBox(page, root, lastCellText + 'Zed')
    const clip = await page.locator(boxSelector).evaluate((element) => {
      const left = element.getBoundingClientRect().left + element.clientLeft
      return { left, right: left + element.clientWidth }
    })
    assert.ok(lastGlyph.left >= clip.left - 0.5 && lastGlyph.right <= clip.right + 0.5, `typing in the last column leaves its cell visible: ${JSON.stringify({ lastGlyph, clip })}`)
    await shot(page, mode, 'wide-caret-cell-visible')
    await checkpoint(`wide-${mode}-keyboard`)
  }

  // Scroll to the middle and drag between two adjacent cells.
  await prepareWide(page, { store, refresh, boxSelector }, true)
  const adjacent = await dragAdjacentVisible(page, root, boxSelector, WIDE_CELLS[0])
  const adjacentResult = await assertDragMatchesRequest(page, adjacent, `${tag} adjacent cells`, { store })
  assert.equal(adjacentResult.quotes.length, 1, `${tag} adjacent cells are one range`)
  await shot(page, mode, 'wide-adjacent-dragged')
  await refresh(page)
  await waitForPainted(page, 'note-highlight-yellow', adjacentResult.quotes, `${tag} adjacent cells refreshed`)
  assert.ok(store.stored.every((item) => item.quote === adjacentResult.quotes[0]))

  // A drag from the blank beside the box that stops on a middle cell leaves the scroll alone.
  {
    await prepareWide(page, { store, refresh, boxSelector }, true)
    const clip = await wideGeometry(page, root, boxSelector)
    const cells = await visibleRowCells(page, root, boxSelector, WIDE_CELLS[0])
    const firstVisible = cells.findIndex((cell) => cell.visible)
    const fullyVisible = cells.filter((cell) => cellFullyShown(cell, clip.boxLeft, clip.boxRight))
    assert.ok(fullyVisible.length >= 2, `${tag} has visible cells in the middle of the box`)
    const target = fullyVisible[Math.floor(fullyVisible.length / 2)]
    const targetIndex = cells.indexOf(target)
    const slice = { from: firstVisible, to: targetIndex }
    const y = (await textBox(page, root, target.text)).y
    // The pointer crosses the edge belt in one move, so column widths never decide whether it rests there.
    const inside = EDGE_SCROLL_BELT + 5
    const points = { from: { x: clip.boxLeft - 12, y }, via: { x: clip.boxLeft + inside, y }, to: { x: target.textRight - 1, y } }
    const step = `${tag} blank to middle cell`
    const box = page.locator(boxSelector)
    const scrollAt = await box.evaluate((element) => element.scrollLeft)
    const result = await assertDragMatchesRequest(page, points, step, {
      store,
      during: async () => assert.equal(await box.evaluate((element) => element.scrollLeft), scrollAt, `${step} keeps the scroll while dragging`),
    })
    assert.equal(await box.evaluate((element) => element.scrollLeft), scrollAt, `${step} leaves the scroll unchanged`)
    assert.equal(result.quotes.length, 1, `${step} is one range`)
    assertVisibleQuote(cells, slice, stripSpace(result.quotes.join('')), clip, step)
    await shot(page, mode, 'wide-middle-dragged')
    await refresh(page)
    await waitForPainted(page, 'note-highlight-yellow', result.quotes, `${step} refreshed`)
    assert.deepEqual(store.stored.map((item) => item.quote), result.quotes, `${step} stored quotes`)
  }

  // A blank to blank drag auto-scrolls the box; the release paint matches the posted quote.
  {
    await prepareWide(page, { store, refresh, boxSelector }, true)
    const clip = await wideGeometry(page, root, boxSelector)
    const y = (await textBox(page, root, WIDE_CELLS[0])).y
    const points = { from: { x: clip.boxLeft - 12, y }, to: { x: clip.boxRight + 12, y } }
    const step = `${tag} blank to blank`
    const box = page.locator(boxSelector)
    const scrollAt = await box.evaluate((element) => element.scrollLeft)
    const beforeCreates = store.creates.length
    const posted = highlightsPost(page)
    await armPointerUp(page)
    await dragDown(page, points.from, points.to)
    await page.waitForFunction(
      (boxSelector) => {
        const element = document.querySelector(boxSelector)
        return element.scrollLeft >= element.scrollWidth - element.clientWidth - 1
      },
      boxSelector,
    )
    await page.waitForFunction(() => {
      const entry = CSS.highlights.get('note-tool-selection')
      return !!entry && Array.from(entry).some((range) => range.toString().trim())
    })
    const scrolled = await box.evaluate((element) => element.scrollLeft)
    assert.ok(scrolled > scrollAt, `${step} auto-scrolls the table box`)
    await page.mouse.up()
    const captured = await takePointerUp(page)
    const response = await posted
    assert.equal(response.status(), 201, `${step} POST status`)
    assert.equal(store.creates.length - beforeCreates, 1, `${step} sends one POST`)
    const body = store.creates.at(-1)
    const quotes = [body.quote, ...(body.more ?? []).map((item) => item.quote)]
    assert.ok(Array.isArray(captured) && captured.length > 0, `${step} records the paint at pointerup`)
    assert.deepEqual(captured.map(stripSpace), quotes.map(stripSpace), `${step} release paint equals request`)
    assert.equal(quotes.length, 1, `${step} visible row slice is one range`)
    await shot(page, mode, 'wide-gutters-dragged')
    await refresh(page)
    await waitForPainted(page, 'note-highlight-yellow', quotes, `${step} refreshed`)
    assert.deepEqual(store.stored.map((item) => item.quote), quotes, `${step} stored quotes`)
  }

  // On a phone-width page the box still scrolls on its own and takes a drag.
  await page.setViewportSize({ width: 390, height: 844 })
  await prepareWide(page, { store, refresh: view, boxSelector })
  assert.ok((await wheelTable(page, boxSelector)) > 0, `${tag} narrow wheel scrolls the table box`)
  assert.equal(await noteScroller(page, root).evaluate((element) => element.scrollLeft), 0, `${tag} narrow note stays at 0 after the wheel`)
  await shot(page, mode, 'wide-narrow-scrolled')
  await scrollTableToMiddle(page, boxSelector)
  const narrow = await dragAdjacentVisible(page, root, boxSelector, WIDE_CELLS[0])
  await assertDragMatchesRequest(page, narrow, `${tag} narrow adjacent cells`, { store })
  await waitForPainted(page, 'note-highlight-yellow', narrow.quotes, `${tag} narrow drag paint`)
  await shot(page, mode, 'wide-narrow-dragged')
}

async function noteTables(context) {
  const { mode, page, note, api } = context
  assert.ok((mode === 'read' && context.openReading) || (mode === 'edit' && context.open), `note-tables-${mode} scenario needs its view`)
  const store = highlightApi(api, note)
  const shared = { ...context, store }
  if (mode === 'read') await readSpanning(page, shared, mode)
  const wide = mode === 'read'
    ? { mode, root: '.markdown-renderer', boxSelector: '.markdown-renderer .mineru-table-scroll-main', view: context.openReading, refresh: context.reloadReading }
    : { mode, root: '.tiptap', boxSelector: '.note-table-scroll', view: context.open, refresh: context.reload }
  await wideTable(page, shared, wide)
}

export const noteTablesRead = (context) => noteTables({ ...context, mode: 'read' })
export const noteTablesEdit = (context) => noteTables({ ...context, mode: 'edit' })
