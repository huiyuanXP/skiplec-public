import assert from 'node:assert/strict'
import process from 'node:process'
import { expect } from './workbench-wait.mjs'

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'
const LAST = { plain: 'tail', math: '$x^3$' }
const change = (lastMarkdown, lastBlocks) => ({ lastMarkdown, lastBlocks })
const OPS = {
  enter: { keys: ['Enter', 'a', 'b', 'c'], change: (last) => change(last + '\n\nabc', [last, 'abc']) },
  type: { keys: ['a', 'b', 'c'], change: (last) => change(last + 'abc', [last + 'abc']) },
  backspace: {
    keys: ['Backspace'],
    change: (last) => (last === LAST.math ? change(last, [last]) : change(last.slice(0, -1), [last.slice(0, -1)])),
  },
  shortcut: { keys: [`${MOD}+b`, 'a', 'b', 'c'], change: (last) => change(last + '**abc**', [last + 'abc']) },
  paste: { keys: [`${MOD}+v`], change: (last) => change(last + 'before', [last + 'before']) },
  blur: { keys: ['a', 'b', 'c'], change: (last) => change(last + 'abc', [last + 'abc']) },
}

const paragraph = (content) => ({ type: 'paragraph', content })
const HEAD = { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Title' }] }
const BEFORE = paragraph([{ type: 'text', text: 'before' }])
const MATH = paragraph([{ type: 'inlineMath', attrs: { latex: 'x^3', display: 'no', evaluate: 'no' } }])
const DOC = {
  plain: { type: 'doc', content: [HEAD, BEFORE, paragraph([{ type: 'text', text: LAST.plain }])] },
  math: { type: 'doc', content: [HEAD, BEFORE, MATH] },
}

// Read the visible paragraphs and pointer targets from the rendered editor.
const blocks = (page) =>
  page.evaluate(() =>
    [...document.querySelector('.tiptap').children]
      .filter((el) => /^(H[1-6]|P|UL|OL|BLOCKQUOTE|PRE|TABLE)$/.test(el.tagName))
      .map((el) => {
        const clone = el.cloneNode(true)
        for (const math of clone.querySelectorAll('.tiptap-math')) {
          const latex = math.querySelector('.katex annotation')?.textContent ?? ''
          math.replaceWith(document.createTextNode('$' + latex + '$'))
        }
        return clone.textContent
      }),
  )

const boxEnd = async (locator, label) => {
  const box = await locator.boundingBox()
  assert.ok(box, label)
  return { x: box.x + box.width - 4, y: box.y + box.height / 2 }
}
const beforeParagraph = (page) => page.locator('.tiptap p').filter({ hasText: /^beforex?$/ })

// Each case resets the fixture to its paragraphs before clicking the last one.
async function loadCase(page, note, open, variant) {
  const last = LAST[variant]
  if (!note.loaded) {
    note.content = ['## Title', 'before', last].join('\n\n')
    await open(page)
    await expect(page.locator('.tiptap h2'), 'The opened note shows its heading').toHaveText('Title')
    note.loaded = true
  }

  await page.evaluate((doc) => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.setContent(doc, { emitUpdate: false })
    editor.commands.setTextSelection(1)
  }, DOC[variant])
  assert.deepEqual(await blocks(page), ['Title', 'before', last], 'Resetting shows only the fixture paragraphs')
  return last
}

async function copyBefore(page) {
  const box = await beforeParagraph(page).boundingBox()
  assert.ok(box, 'The before paragraph is laid out for copying')
  await page.mouse.dblclick(box.x + 16, box.y + box.height / 2)
  assert.equal(await page.evaluate(() => window.getSelection()?.toString()), 'before', 'Double click selects before')
  await page.keyboard.press(`${MOD}+c`)
}

async function typeInBefore(page, last) {
  const point = await boxEnd(beforeParagraph(page), 'The before paragraph is laid out')
  await page.mouse.click(point.x, point.y)
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End')
  await page.keyboard.type('x')
  await expect
    .poll(() => blocks(page), 'Typing in before changes only that paragraph')
    .toEqual(['Title', 'beforex', last])

  const caretText = () =>
    page.evaluate(() => document.querySelector('.tiptap').editor.view.state.selection.$from.parent.textContent)
  await expect.poll(caretText, 'The editor state caret is in the before paragraph before the trigger').toBe('beforex')
}

async function keysSequential(page, keys) {
  for (const key of keys) await page.keyboard.press(key)
}

const keyParts = (combo) => {
  const p = combo.split('+')
  return { mods: p.slice(0, -1), key: p.at(-1) }
}

const keydowns = (keys) =>
  keys.flatMap((combo) => {
    const { mods, key } = keyParts(combo)
    return [...mods, key].map((name) => 'keydown:' + name)
  })

const keyCommands = (page, keys) =>
  keys.flatMap((combo) => {
    const { mods, key } = keyParts(combo)
    return [
      ...mods.map((mod) => page.keyboard.down(mod)),
      page.keyboard.down(key),
      page.keyboard.up(key),
      ...mods.reverse().map((mod) => page.keyboard.up(mod)),
    ]
  })

// Install per-case input listeners and abort them when the case finishes.
async function clickBusy(page, keys, duration) {
  const listeners = await page.evaluateHandle((ms) => {
    const controller = new AbortController()
    const options = { capture: true, signal: controller.signal }
    const log = []
    for (const type of ['mousedown', 'mouseup', 'keydown']) {
      window.addEventListener(type, (event) => log.push(type === 'keydown' ? type + ':' + event.key : type), options)
    }

    const busy = (event) => {
      if (event.button !== 0) return
      log.push('busy-start')
      const start = performance.now()
      // Keep the main thread busy so queued input beats selectionchange.
      while (performance.now() - start < ms) continue
      log.push('busy-end')
    }
    window.addEventListener('mousedown', busy, { ...options, once: true })
    return { controller, log }
  }, duration)

  try {
    await Promise.all([page.mouse.down(), page.mouse.up(), ...keyCommands(page, keys)])
    return await listeners.evaluate(({ log }) => log)
  } finally {
    await listeners.evaluate(({ controller }) => controller.abort())
    await listeners.dispose()
  }
}

// Keep the first edit ahead of the browser's selection notification.
export async function withDelayedSelectionChange(page, action) {
  const release = await page.evaluateHandle(() => {
    const stop = (event) => event.stopImmediatePropagation()
    window.addEventListener('selectionchange', stop, true)
    return () => {
      window.removeEventListener('selectionchange', stop, true)
      document.dispatchEvent(new Event('selectionchange'))
    }
  })
  try {
    await action()
  } finally {
    await release.evaluate((resume) => resume())
    await release.dispose()
  }
}

// Run one click-then-keys case and assert its state and single autosave write.
async function runCase(page, note, open, testCase) {
  const { op, trigger, variant, pre, busy } = testCase
  const action = OPS[op]
  const last = await loadCase(page, note, open, variant)

  if (op === 'paste') await copyBefore(page)
  if (pre === 'before') await typeInBefore(page, last)
  const before = pre === 'before' ? 'beforex' : 'before'
  if (op === 'blur') {
    await page.keyboard.press('Control+f')
    const find = page.getByRole('searchbox', { name: 'Find in note' })
    await find.click()
    const focused = await page.evaluate(() => document.querySelector('.tiptap').contains(document.activeElement))
    assert.ok(!focused, `${op} ${variant}: clicking outside removes focus from the editor`)
  }

  const point = await boxEnd(page.locator('.tiptap p').last(), 'The last paragraph is laid out')
  const changed = action.change(last)
  const label = `${op} ${variant}${busy ? ' ' + busy + 'ms' : ''}`
  const expectedMarkdown = ['## Title', before, changed.lastMarkdown].join('\n\n')
  const expectedBlocks = ['Title', before, ...changed.lastBlocks]
  const writesBefore = note.writes.length

  // Let ProseMirror's pending 20 ms flush finish before the click so it cannot mask a stale selection.
  await page.evaluate(() => new Promise((done) => setTimeout(done, 50)))
  const save = page.waitForResponse(
    (response) => response.request().method() === 'PUT' && response.url().endsWith('/note'),
  )
  save.catch(() => undefined)

  if (trigger === 'busy') {
    await page.mouse.move(point.x, point.y)
    const log = await clickBusy(page, action.keys, busy)
    assert.deepEqual(log.slice(0, 3), ['mousedown', 'busy-start', 'busy-end'], `${label}: the press blocks the page`)
    const afterBusy = log.slice(3) // WebKit can deliver the first key before the queued mouseup.
    const expectedKeys = keydowns(action.keys)
    const keys = afterBusy.filter((entry) => entry.startsWith('keydown'))
    assert.deepEqual(keys, expectedKeys, `${label}: every key arrives after the busy press in order`)
    assert.equal(afterBusy.filter((entry) => entry === 'mouseup').length, 1, `${label}: the mouse releases once`)
    assert.equal(afterBusy.length, expectedKeys.length + 1, `${label}: no other input interrupts the keys`)
  } else {
    await withDelayedSelectionChange(page, async () => {
      await page.mouse.click(point.x, point.y)
      await keysSequential(page, action.keys)
    })
  }

  if (variant === 'math' && op === 'backspace') {
    const paragraph = page.locator('.tiptap p').last()
    await expect(paragraph, 'Backspace expands the formula to its source').toHaveText(LAST.math)
    await expect(paragraph.locator('.tiptap-math'), 'The formula node disappears').toHaveCount(0)
  }

  const response = await save
  assert.equal(response.status(), 200, `${label}: the autosave PUT succeeds`)
  await page.locator('button[aria-description^="Saved ·"]').waitFor()
  await expect
    .poll(() => blocks(page), `${label}: the editor puts the change at the clicked paragraph`)
    .toEqual(expectedBlocks)
  assert.equal(note.writes.length, writesBefore + 1, `${label}: the autosave writes once`)
  assert.equal(note.writes.at(-1).content, expectedMarkdown, `${label}: saved Markdown matches the clicked paragraph`)
}

const cases = [
  // Hold selectionchange through the first keys; the operations alternate between both paragraph endings.
  ...Object.keys(OPS).map((op, index) => ({
    op,
    variant: index % 2 === 0 ? 'math' : 'plain',
    trigger: 'late',
    pre: index % 2 === 0 ? 'fresh' : 'before',
  })),

  // Queue real mouse and keyboard events while the main thread is stalled.
  { op: 'type', variant: 'math', trigger: 'busy', pre: 'fresh', busy: 100 },
  { op: 'enter', variant: 'plain', trigger: 'busy', pre: 'before', busy: 100 },
]

export default async function clickTyping({ page, note, open }) {
  for (const testCase of cases) await runCase(page, note, open, testCase)
}
