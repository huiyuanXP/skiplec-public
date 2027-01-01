import assert from 'node:assert/strict'
import { workbenchResponse } from './workbench-fixture.mjs'
import { expect } from './workbench-wait.mjs'

const term = 'AnchorQA362'
const id = '00000000-0000-4000-8000-000000000362'
const LAST = 4
const definition = 'AnchorQA362 is a recurring term used to check which occurrence a card follows.'
const explanationTail = 'That completes the long explanation.'
const explanationText = [
  ...Array.from(
    { length: 24 },
    (_, index) =>
      `Paragraph ${index + 1} of the long explanation discusses how a repeated term keeps its own rectangle and how the card follows the rectangle the reader chose while staying inside the viewport.`,
  ),
  explanationTail,
].join('\n\n')
const explanation = {
  id: '00000000-0000-4000-8000-000000000363',
  text: explanationText,
  summary: explanationText.split('\n\n')[0],
  created_at: '2026-01-01T00:00:00Z',
  stale: false,
  has_previous: false,
}
const point = {
  id,
  term,
  kind: 'concept',
  definition,
  aliases: [],
  definition_source: 'user',
  source_url: null,
  source_task_id: null,
  course_id: null,
  version: 'v1',
  mastery: 70,
  mastery_level: 'partial',
  mastery_source: 'computed',
  needs_attention: true,
  review_step: 0,
  next_review_at: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
}
// The middle paragraph holds two mentions on one line, over half a line apart.
const middle = `${term} then ordinary filler words stretch the line before ${term} ends.`
const filler = (label, count) =>
  Array.from(
    { length: count },
    (_, index) =>
      `${label} filler ${index + 1} repeats ordinary prose so the next mention of the term sits several screens away from the previous one.`,
  )
const wideColumns = Array.from({ length: 12 }, (_, index) => `column_${index + 1}_${'widecell'.repeat(4)}`)
const wideCells = wideColumns.map((_, index) =>
  index === wideColumns.length - 1 ? term : `cell_${index + 1}_${'longtoken'.repeat(4)}`,
)
const wideTable = [wideColumns, wideColumns.map(() => '---'), wideCells]
  .map((row) => '| ' + row.join(' | ') + ' |')
  .join('\n')
// The tail keeps the last paragraph taller than the scroll container so its mention can sit near the top.
const closingTail = Array.from(
  { length: 48 },
  (_, index) =>
    `closing detail ${index + 1} keeps this final paragraph tall enough to scroll the term near the top of the viewport.`,
).join(' ')
const noteContent = (title) =>
  [
    `# ${title}`,
    `The opening paragraph names ${term} before the long note body begins.`,
    ...filler('First gap', 36),
    middle,
    ...filler('Second gap', 36),
    wideTable,
    ...filler('Third gap', 36),
    `The final paragraph mentions ${term} before its long closing prose. ${closingTail}`,
  ].join('\n\n')

function occurrenceRanges(text) {
  const ranges = []
  let from = 0
  while (from <= text.length) {
    const start = text.indexOf(term, from)
    if (start < 0) break
    ranges.push({ start, end: start + term.length })
    from = start + term.length
  }
  return ranges
}

function occurrencesApi(note) {
  let stored = null
  const explanationPosts = []
  const handle = async ({ path, method, request }) => {
    if (method === 'POST' && path === `/api/knowledge/notes/${note.taskId}/suggestions`) {
      return { json: { state: 'idle', job_id: null } }
    }
    if (method === 'POST' && path === '/api/knowledge/match') {
      const { text } = request.postDataJSON()
      const occurrences = occurrenceRanges(text)
      assert.equal(occurrences.length, 5, 'The note holds five occurrences of the term')
      return {
        json: {
          point_count: 1,
          suggestion_count: 0,
          matches: [
            {
              point: { id, term, kind: point.kind, mastery: point.mastery, needs_attention: point.needs_attention },
              occurrences,
            },
          ],
          suggestions: [],
        },
      }
    }
    if (method === 'GET' && path === `/api/knowledge/points/${id}`) {
      return {
        json: {
          ...point,
          source_task_id: note.taskId,
          answers: [],
          answers_truncated: false,
          explanation: stored,
          explanation_unavailable: false,
          explaining: false,
          changes: [],
        },
      }
    }
    if (method === 'POST' && path === `/api/knowledge/points/${id}/explanation`) {
      explanationPosts.push(request.postDataJSON())
      stored = explanation
      return { json: stored }
    }
  }
  return { handle, explanationPosts }
}

const termCard = (page) => page.getByRole('dialog', { name: term, exact: true })
const button = (root, name) => root.getByRole('button', { name, exact: true })
const noteScroller = (page) =>
  page.locator('.tiptap').locator('xpath=ancestor::div[contains(@class, "overflow-auto")][1]')

async function waitForOccurrences(page) {
  await page.waitForFunction(
    ({ term }) => {
      const ranges = Array.from(CSS.highlights.get('knowledge-term') ?? [])
      return (
        ranges.length === 5 &&
        ranges.every((range) => range.toString() === term && range.getBoundingClientRect().width > 0)
      )
    },
    { term },
    { timeout: 12_000 },
  )
}

async function occurrenceRect(page, index) {
  const rect = await page.evaluate((index) => {
    const range = Array.from(CSS.highlights.get('knowledge-term') ?? [])[index]
    if (!range) return null
    const box = range.getBoundingClientRect()
    return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height }
  }, index)
  assert.ok(rect, `Occurrence ${index + 1} is highlighted`)
  return rect
}

async function center(page, index) {
  const rect = await occurrenceRect(page, index)
  return { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 }
}

/** Sets the scroller's scrollTop and resolves once its scroll event fired and the next frame rendered. */
function setScrollTop(element, top) {
  return new Promise((resolve) => {
    const before = element.scrollTop
    const done = () => requestAnimationFrame(() => resolve())
    element.addEventListener('scroll', done, { once: true })
    element.scrollTop = top
    if (element.scrollTop === before) {
      element.removeEventListener('scroll', done)
      resolve()
    }
  })
}

/** Scrolls the note so the occurrence's middle sits at `fraction` of the scroller height. */
async function scrollOccurrence(page, index, fraction) {
  const scroller = noteScroller(page)
  const view = await scroller.evaluate((element) => {
    const box = element.getBoundingClientRect()
    return { top: box.top, height: element.clientHeight, scrollTop: element.scrollTop }
  })
  const target = view.top + view.height * fraction
  const rect = await occurrenceRect(page, index)
  const delta = (rect.top + rect.bottom) / 2 - target
  await scroller.evaluate(setScrollTop, view.scrollTop + delta)
  await page.waitForFunction(
    ({ index, target }) => {
      const range = Array.from(CSS.highlights.get('knowledge-term') ?? [])[index]
      if (!range) return false
      const box = range.getBoundingClientRect()
      return Math.abs((box.top + box.bottom) / 2 - target) <= 2
    },
    { index, target },
  )
}

async function scrollToTop(page) {
  await noteScroller(page).evaluate(setScrollTop, 0)
  await page.waitForFunction(() => {
    const range = Array.from(CSS.highlights.get('knowledge-term') ?? [])[0]
    const root = document.querySelector('.tiptap')
    let scroller = root
    while (scroller && !scroller.className.includes('overflow-auto')) scroller = scroller.parentElement
    return Boolean(range && scroller && scroller.scrollTop === 0 && range.getBoundingClientRect().width > 0)
  })
}

async function besideSnapshot(page, index) {
  return page.evaluate(
    ({ term, index }) => {
      const range = Array.from(CSS.highlights.get('knowledge-term') ?? [])[index]
      if (!range) return { problems: [`occurrence ${index + 1} is not highlighted`] }
      const rangeBox = range.getBoundingClientRect()
      const card = Array.from(document.querySelectorAll('[role="dialog"][aria-labelledby]')).find((element) => {
        const label = document.getElementById(element.getAttribute('aria-labelledby'))
        return label?.textContent?.trim() === term
      })
      if (!card) return { problems: ['the term card is not open'] }
      const cardBox = card.getBoundingClientRect()
      const viewport = { width: window.innerWidth, height: window.innerHeight }
      const word = { left: rangeBox.left, top: rangeBox.top, right: rangeBox.right, bottom: rangeBox.bottom }
      const box = { left: cardBox.left, top: cardBox.top, right: cardBox.right, bottom: cardBox.bottom }
      const problems = []
      if (box.left < -0.5 || box.top < -0.5 || box.right > viewport.width + 0.5 || box.bottom > viewport.height + 0.5) {
        problems.push('the card is outside the viewport')
      }
      const below = Math.abs(box.top - (word.bottom + 8))
      const above = Math.abs(box.bottom - (word.top - 8))
      if (below > 2 && above > 2) {
        problems.push(
          `vertical gap is not 8px: card ${box.top.toFixed(1)}..${box.bottom.toFixed(1)}, ` +
            `word ${word.top.toFixed(1)}..${word.bottom.toFixed(1)}`,
        )
      }
      const overlaps = box.left < word.right && box.right > word.left
      const clamped = box.left <= 14 || box.right >= viewport.width - 14
      if (!overlaps && !clamped) {
        problems.push(
          `horizontal position neither overlaps the word nor clamps to the viewport edge: ` +
            `card ${box.left.toFixed(1)}..${box.right.toFixed(1)}, word ${word.left.toFixed(1)}..${word.right.toFixed(1)}`,
        )
      }
      return { problems, viewport, word, card: box, index, height: cardBox.height }
    },
    { term, index },
  )
}

async function assertBeside(page, card, index, via) {
  try {
    await card.waitFor({ state: 'visible' })
  } catch {
    const snapshot = await besideSnapshot(page, index)
    throw new Error(`the term card did not open for ${via}: ${JSON.stringify(snapshot)}`)
  }
  await expect
    .poll(
      async () => {
        const snapshot = await besideSnapshot(page, index)
        return snapshot.problems.length ? JSON.stringify(snapshot) : 'ok'
      },
      `card beside occurrence ${index + 1} (${via})`,
    )
    .toBe('ok')
}

async function cardHidden(page, via) {
  try {
    await termCard(page).waitFor({ state: 'hidden' })
  } catch {
    const box = await termCard(page).boundingBox().catch(() => null)
    throw new Error(`the term card stays open after ${via}: ${JSON.stringify(box)}`)
  }
}

async function visibilitySnapshot(page, index) {
  return page.evaluate((index) => {
    const range = Array.from(CSS.highlights.get('knowledge-term') ?? [])[index]
    if (!range) return { problems: [`occurrence ${index + 1} is not highlighted`] }
    const box = range.getBoundingClientRect()
    let clip = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
    for (let element = range.startContainer.parentElement; element; element = element.parentElement) {
      const style = getComputedStyle(element)
      if (/(auto|scroll|hidden|clip)/.test(style.overflowX + ' ' + style.overflowY)) {
        const rect = element.getBoundingClientRect()
        clip = {
          left: Math.max(clip.left, rect.left),
          top: Math.max(clip.top, rect.top),
          right: Math.min(clip.right, rect.right),
          bottom: Math.min(clip.bottom, rect.bottom),
        }
      }
    }
    const word = { left: box.left, top: box.top, right: box.right, bottom: box.bottom }
    const problems = []
    if (word.left < clip.left - 1 || word.right > clip.right + 1) problems.push('horizontally clipped')
    if (word.top < clip.top - 1 || word.bottom > clip.bottom + 1) problems.push('vertically clipped')
    return { problems, word, clip, index }
  }, index)
}

async function assertVisible(page, index) {
  await expect
    .poll(
      async () => {
        const snapshot = await visibilitySnapshot(page, index)
        return snapshot.problems.length ? JSON.stringify(snapshot) : 'ok'
      },
      `occurrence ${index + 1} visible inside the scroll container`,
    )
    .toBe('ok')
}

async function textCenter(page, text) {
  const center = await page.evaluate((text) => {
    const root = document.querySelector('.tiptap')
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.data.indexOf(text)
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(node, at)
      range.setEnd(node, at + text.length)
      const box = range.getBoundingClientRect()
      return { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 }
    }
    return null
  }, text)
  assert.ok(center, 'Text is in the note: ' + text)
  return center
}

const at = (point) => `(${point.x.toFixed(1)}, ${point.y.toFixed(1)})`

async function closeCard(page) {
  const card = termCard(page)
  if (await card.isVisible()) await page.keyboard.press('Escape')
  try {
    await card.waitFor({ state: 'hidden', timeout: 2000 })
  } catch {
    const box = await card.boundingBox().catch(() => null)
    throw new Error(`the term card stays open: ${JSON.stringify(box)}`)
  }
}

async function hoverLast({ page, checkpoint }) {
  await closeCard(page)
  await scrollOccurrence(page, LAST, 0.45)
  const point = await center(page, LAST)
  await page.mouse.move(point.x, point.y)
  await assertBeside(page, termCard(page), LAST, `hover at ${at(point)}`)
  await checkpoint('knowledge-occurrences-hover-last')
  await page.mouse.move(1, 1)
  await cardHidden(page, 'leaving the last occurrence')
}

async function hoverMiddlePair({ page, checkpoint }) {
  await closeCard(page)
  await scrollOccurrence(page, 1, 0.45)
  const first = await center(page, 1)
  await page.mouse.move(first.x, first.y)
  await assertBeside(page, termCard(page), 1, `hover at ${at(first)}`)
  // Move directly onto the second mention without crossing another highlighted term.
  const second = await center(page, 2)
  await page.mouse.move(second.x, second.y)
  await assertBeside(page, termCard(page), 2, `hover at ${at(second)}`)
  await checkpoint('knowledge-occurrences-hover-middle')
  await page.mouse.move(1, 1)
  await cardHidden(page, 'leaving the middle pair')
}

async function clickExplainAndScroll({ page, checkpoint }, fixture) {
  await closeCard(page)
  await scrollOccurrence(page, LAST, 0.45)
  const point = await center(page, LAST)
  await page.mouse.click(point.x, point.y)
  const card = termCard(page)
  await assertBeside(page, card, LAST, `click at ${at(point)}`)
  const before = await card.boundingBox()
  assert.ok(before, 'The card is laid out before opening the explanation')
  await button(card, 'Explain in detail').click()
  await card.getByText(explanationTail).waitFor()
  assert.equal(fixture.explanationPosts.length, 1)
  await expect
    .poll(async () => (await card.boundingBox())?.height ?? 0, 'the explanation makes the card taller')
    .toBeGreaterThan(before.height)
  await assertBeside(page, card, LAST, 'opened explanation')
  await checkpoint('knowledge-occurrences-explanation')
  // The anchored card follows the occurrence near either end of the viewport.
  await scrollOccurrence(page, LAST, 0.88)
  await assertBeside(page, card, LAST, 'scrolled to 0.88')
  await scrollOccurrence(page, LAST, 0.12)
  await assertBeside(page, card, LAST, 'scrolled to 0.12')
  await page.keyboard.press('Escape')
  await cardHidden(page, 'Escape')
}

async function keyboardWalk({ page, checkpoint }) {
  await closeCard(page)
  await scrollToTop(page)
  const card = termCard(page)
  // A click before the first term puts the caret at the document start so Alt+K walks from the top.
  const start = await textCenter(page, 'The opening paragraph names')
  await page.mouse.click(start.x, start.y)
  await page.mouse.move(1, 1)
  const failures = []
  for (let index = 0; index < 5; index++) {
    try {
      await page.keyboard.press('Alt+k')
      await assertBeside(page, card, index, 'Alt+K')
      await assertVisible(page, index)
    } catch (error) {
      failures.push(`occurrence ${index + 1}: ${error.message}`)
    }
  }
  await checkpoint('knowledge-occurrences-keyboard')
  await closeCard(page)
  assert.deepEqual(failures, [], `${failures.length} Alt+K occurrence checks failed:\n${failures.join('\n\n')}`)
}

async function escapeRestoresCaret({ page, checkpoint }) {
  await closeCard(page)
  await scrollOccurrence(page, 1, 0.45)
  const point = await textCenter(page, 'ordinary filler words')
  await page.mouse.click(point.x, point.y)
  const before = await page.evaluate(() => {
    const selection = document.getSelection()
    const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null
    window.__knowledgeCaretBefore = range
    return range && { collapsed: range.collapsed, offset: range.startOffset }
  })
  assert.ok(before?.collapsed, `the editor has a collapsed caret at ${at(point)} before opening: ` + JSON.stringify(before))
  await page.keyboard.press('Alt+k')
  const card = termCard(page)
  try {
    await card.waitFor({ state: 'visible' })
  } catch {
    throw new Error(`Alt+K opened no card for the caret at ${at(point)}`)
  }
  assert.ok(await card.evaluate((element) => element.contains(document.activeElement)), 'Alt+K focuses the card')
  await page.keyboard.press('Escape')
  await cardHidden(page, 'Escape')
  const restored = await page.evaluate(() => {
    const selection = document.getSelection()
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null
    const previous = window.__knowledgeCaretBefore
    return {
      focused: document.activeElement?.classList.contains('tiptap') ?? false,
      same:
        Boolean(range && previous) &&
        range.startContainer === previous.startContainer &&
        range.startOffset === previous.startOffset,
      collapsed: range?.collapsed ?? false,
      offset: range?.startOffset ?? null,
    }
  })
  assert.equal(restored.focused, true, 'Esc returns focus to the editor')
  assert.equal(restored.same, true, 'Esc restores the caret from before opening: ' + JSON.stringify(restored))
  assert.equal(restored.collapsed, true)
  await checkpoint('knowledge-occurrences-escape')
}

async function touchLast({ context, baseURL, note, open, checkpoint }, handle) {
  const touch = await context.browser().newContext({
    baseURL,
    hasTouch: true,
    viewport: { width: 390, height: 844 },
    locale: 'en-US',
    serviceWorkers: 'block',
  })
  touch.setDefaultTimeout(12_000)
  const errors = []
  try {
    await touch.route('**/*', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const path = url.pathname
      const method = request.method()
      try {
        assert.equal(url.origin, baseURL)
        if (!path.startsWith('/api/')) return await route.continue()
        const input = { path, method, request, url }
        const response = (await handle(input)) ?? workbenchResponse(note, input)
        assert.ok(response, 'Unexpected touch request: ' + method + ' ' + path)
        await route.fulfill(response)
      } catch (error) {
        errors.push(error)
        await route.abort()
      }
    })
    const page = await touch.newPage()
    await open(page)
    await waitForOccurrences(page)
    await scrollOccurrence(page, LAST, 0.35)
    const point = await center(page, LAST)
    await page.touchscreen.tap(point.x, point.y)
    const card = termCard(page)
    await assertBeside(page, card, LAST, `tap at ${at(point)}`)
    await checkpoint('knowledge-occurrences-touch-390', page)
    if (errors.length) throw errors[0]
  } finally {
    await touch.close()
  }
}

export default async function knowledgeOccurrences(scenario) {
  const { page, note, api, open } = scenario
  const fixture = occurrencesApi(note)
  api(fixture.handle)
  note.content = noteContent(note.title)
  await open(page)
  await waitForOccurrences(page)
  const failures = []
  // Every area runs even after an earlier one fails so a single run reports every placement result.
  const step = async (label, run) => {
    try {
      await run()
    } catch (error) {
      failures.push(`${label}: ${error.message}`)
      await closeCard(page).catch((closeError) => failures.push(`${label}: ${closeError.message}`))
    }
  }
  await step('1. hover on the last occurrence', () => hoverLast(scenario))
  await step('2. hover across the two middle occurrences', () => hoverMiddlePair(scenario))
  await step('3. click and explain the last occurrence', () => clickExplainAndScroll(scenario, fixture))
  await step('4. Alt+K walks every occurrence', () => keyboardWalk(scenario))
  await step('5. Esc restores the editing caret', () => escapeRestoresCaret(scenario))
  await step('6. touch the last occurrence at 390px', () => touchLast(scenario, fixture.handle))
  assert.deepEqual(failures, [], `${failures.length} occurrence checks failed:\n${failures.join('\n\n')}`)
}
