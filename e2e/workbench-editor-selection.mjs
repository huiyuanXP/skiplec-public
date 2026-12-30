import assert from 'node:assert/strict'
import process from 'node:process'
import { checkMermaidPreview, MERMAID_BLOCKS } from './workbench-mermaid-preview.mjs'
import { expect } from './workbench-wait.mjs'

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'
const PARAS = ['alpha beta gamma delta', 'second paragraph here', '中文词测试句子结束', 'before $x^2$ tail']
const BASE = [
  '# Selection Title',
  ...PARAS,
  '| Col A | Col B |\n| --- | --- |\n| one | two |\n| three | four |',
  '```js\nline one\nline two\n```',
  ...Array.from({ length: 60 }, (_, i) => `Paragraph ${String(i).padStart(2, '0')} with some words to click on.`),
  ...MERMAID_BLOCKS,
]
const CROSS = { text: 'beta gamma delta\nsecond par', dom: 'beta gamma delta\n\nsecond par' }
const REFOCUS = { focused: true, active: 'editor', fromType: 'paragraph', fromOffset: 6 }

const blocks = (page) =>
  page.evaluate(() => {
    const { doc } = document.querySelector('.tiptap').editor.state
    const render = (n) =>
      n.isText ? n.text : n.type.name === 'inlineMath' ? `$${n.attrs.latex}$` : n.content.content.map(render).join('')
    return doc.content.content.filter((n) => n.type.name === 'heading' || n.type.name === 'paragraph').map(render)
  })
const sel = (page) =>
  page.evaluate(() => {
    const dom = document.querySelector('.tiptap')
    const { doc, selection: s } = dom.editor.state
    const { $from } = s
    const active = document.activeElement
    return {
      text: doc.textBetween(s.from, s.to, '\n'),
      dom: window.getSelection()?.toString() ?? '',
      fromType: $from.parent.type.name,
      fromOffset: $from.parentOffset,
      fromText: $from.parent.textContent,
      focused: dom.contains(active),
      active: active === dom ? 'editor' : active?.tagName,
      nodeType: s.node?.type.name,
    }
  })
const waitSel = (page, msg, expected) => expect.poll(() => sel(page), msg).toMatchObject(expected)
const waitBlocks = (page, msg, expected) => expect.poll(() => blocks(page), msg).toEqual(expected)
const reset = (page) =>
  page.evaluate(() => {
    const dom = document.querySelector('.tiptap')
    window.__scroller.scrollTop = 0
    dom.editor.chain().setContent(window.__docSnapshot, { emitUpdate: false }).setTextSelection(1).run()
  })

export const point = async (locator, offset, side = 'center') => {
  await locator.scrollIntoViewIfNeeded()
  const found = await locator.evaluate(
    (el, { offset, side }) => {
      let rest = offset
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.parentElement.closest('.tiptap-math, .katex')) continue
        if (rest >= node.nodeValue.length) {
          rest -= node.nodeValue.length
          continue
        }
        const range = document.createRange()
        range.setStart(node, rest)
        range.setEnd(node, rest + 1)
        const box = range.getBoundingClientRect()
        const x = side === 'left' ? box.left + 1 : side === 'right' ? box.right - 1 : box.left + box.width / 2
        return { x, y: box.top + box.height / 2 }
      }
    },
    { offset, side },
  )
  assert.ok(found, `offset ${offset} is laid out in ${locator}`)
  return found
}
export const clickAt = async (page, locator, offset, side) => {
  const at = await point(locator, offset, side)
  await page.mouse.click(at.x, at.y)
}
export const drag = async (page, from, to) => {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 8 })
  await page.mouse.up()
}
const save = async (page, note, expected, msg) => {
  await page.keyboard.press(`${MOD}+s`)
  await expect.poll(() => note.writes.some((w) => w.status === 200 && w.content.includes(expected)), msg).toBe(true)
}

export default async function editorSelection({ page, context, note, open }) {
  note.content = BASE.join('\n\n')
  await open(page)
  await page.evaluate(() => {
    const dom = document.querySelector('.tiptap')
    let scroller = dom.parentElement
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement
    window.__scroller = scroller
    window.__docSnapshot = dom.editor.getJSON()
  })
  const initial = await blocks(page)
  const changed = (next) => initial.map((value, index) => next[index] ?? value)
  const ps = page.locator('.tiptap p')
  const first = ps.first()
  const rows = page.locator('.tiptap table tr')
  const search = page.getByRole('searchbox', { name: 'Find in note' })
  const focusFind = async () => {
    await page.keyboard.press('Control+f')
    await search.waitFor()
    await search.click()
  }
  const scrollTop = () => page.evaluate(() => window.__scroller.scrollTop)

  // Replacing dragged text round-trips through undo, redo and Markdown save.
  await drag(page, await point(first, 0, 'left'), await point(first, 15, 'right'))
  await waitSel(page, 'Drag right selects text', { text: 'alpha beta gamma', dom: 'alpha beta gamma' })
  await page.keyboard.type('X')
  await waitBlocks(page, 'Typing replaces dragged text', changed({ 1: 'X delta' }))
  await waitSel(page, 'Caret after replacement', { fromType: 'paragraph', fromOffset: 1, focused: true })
  await page.keyboard.press(`${MOD}+z`)
  await waitBlocks(page, 'Undo restores text', initial)
  await waitSel(page, 'Undo restores selection', { text: 'alpha beta gamma' })
  await page.keyboard.press(`Shift+${MOD}+z`)
  await waitBlocks(page, 'Redo restores text', changed({ 1: 'X delta' }))
  await waitSel(page, 'Redo caret after replacement', { text: '', fromType: 'paragraph', fromOffset: 1 })
  await save(page, note, '\n\nX delta\n\nsecond paragraph here', 'Replacement saves as Markdown')

  // Reverse and cross-paragraph drags exercise both selection boundaries.
  await reset(page)
  await drag(page, await point(first, 15, 'right'), await point(first, 0, 'left'))
  await waitSel(page, 'Drag left selects same text', { text: 'alpha beta gamma', dom: 'alpha beta gamma' })
  await reset(page)
  await drag(page, await point(first, 6, 'left'), await point(ps.nth(1), 9, 'right'))
  await waitSel(page, 'Drag across paragraphs', CROSS)

  // Shift extends the anchor so formatting applies only to the selected word.
  await reset(page)
  const end = await point(first, 15, 'right')
  await clickAt(page, first, 0, 'left')
  await page.keyboard.down('Shift')
  await page.mouse.click(end.x, end.y)
  await page.keyboard.up('Shift')
  await waitSel(page, 'Shift+click extends selection', { text: 'alpha beta gamma', dom: 'alpha beta gamma' })
  await reset(page)
  await clickAt(page, first, 6, 'left')
  for (let i = 0; i < 4; i += 1) await page.keyboard.press('Shift+ArrowRight')
  await waitSel(page, 'Shift+Arrow selects beta', { text: 'beta', dom: 'beta' })
  await page.keyboard.press(`${MOD}+b`)
  await expect(first.locator('strong'), 'Bold marks only beta').toHaveText('beta')
  assert.equal(await first.textContent(), 'alpha beta gamma delta', 'Bold keeps surrounding text')
  await save(page, note, '\n\nalpha **beta** gamma delta\n\nsecond paragraph here', 'Bold saves as Markdown')

  // Double-click selects the exact word in either language; triple-click selects the paragraph.
  await reset(page)
  const word = await point(first, 8)
  await page.mouse.dblclick(word.x, word.y)
  await waitSel(page, 'Double-click selects English word', { text: 'beta', dom: 'beta' })
  await reset(page)
  const zhPoint = await point(ps.nth(2), 3)
  await page.mouse.dblclick(zhPoint.x, zhPoint.y)
  await waitSel(page, 'Double-click selects the Chinese word', { text: '测试', dom: '测试' })
  assert.ok((await sel(page)).text.includes('测'), 'Chinese selection contains the clicked character')
  await reset(page)
  const triple = await point(first, 8)
  await page.mouse.click(triple.x, triple.y, { clickCount: 3 })
  await waitSel(page, 'Triple-click selects paragraph', { text: 'alpha beta gamma delta' })
  await page.keyboard.type('T')
  await waitBlocks(page, 'Typing replaces paragraph', changed({ 1: 'T' }))

  // Clicks beside and on a formula distinguish text insertion from node deletion.
  await reset(page)
  await clickAt(page, ps.nth(3), 8, 'left')
  await page.keyboard.type('T')
  await waitBlocks(page, 'Typing beside formula inserts at click', changed({ 4: 'before $x^2$ Ttail' }))
  const withoutFormula = changed({ 4: 'before  tail' })
  for (const [key, expected] of [
    ['Enter', initial.toSpliced(4, 1, 'before $x^2$', 'X tail')],
    ['X', changed({ 4: 'before $x^2$X tail' })],
    ['Delete', withoutFormula],
    ['Backspace', withoutFormula],
  ]) {
    await reset(page)
    await page.locator('.tiptap .tiptap-math .katex-html .base').first().click()
    await waitSel(page, 'Clicking formula selects node', { nodeType: 'inlineMath' })
    await page.keyboard.press(key)
    if (key === 'Enter') await page.keyboard.type('X')
    await waitBlocks(page, `${key} on the selected formula`, expected)
  }

  // Cell edits and drag replacements stay within one cell.
  await reset(page)
  await clickAt(page, rows.nth(1).locator('td').nth(1), 0, 'right')
  await page.keyboard.type('Z')
  await expect(rows.nth(1).locator('td').nth(1), 'Typing edits clicked cell').toHaveText('tZwo')
  assert.equal(await rows.nth(1).locator('td').nth(0).textContent(), 'one', 'Sibling cell stays intact')
  assert.equal(await rows.nth(2).locator('td').nth(1).textContent(), 'four', 'Other row stays intact')
  await reset(page)
  const one = rows.nth(1).locator('td').nth(0)
  await drag(page, await point(one, 0, 'left'), await point(one, 2, 'right'))
  await waitSel(page, 'Cell drag selects text', { text: 'one', fromType: 'paragraph' })
  await page.keyboard.type('R')
  await expect(one, 'Typing replaces dragged cell').toHaveText('R')
  assert.equal(await rows.nth(1).locator('td').nth(1).textContent(), 'two', 'Other cell keeps text')

  // Only visible code accepts a caret when clicking a code block.
  await reset(page)
  const pre = page.locator('.tiptap pre').first()
  await clickAt(page, pre, 12, 'left')
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End')
  await page.keyboard.type('X')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Y')
  await waitSel(page, 'Typing and Enter stay in code block', { fromType: 'codeBlock', focused: true })
  await expect(pre, 'Code block holds edited lines').toHaveText('line one\nline twoX\nY')

  await checkMermaidPreview({ page, context, note, reset, point, drag })

  // Refocusing at the clicked paragraph preserves the scroll position.
  await reset(page)
  await focusFind()
  await waitSel(page, 'Clicking outside blurs editor', { focused: false, active: 'INPUT' })
  await clickAt(page, first, 6, 'left')
  await waitSel(page, 'Clicking paragraph refocuses at click', REFOCUS)
  assert.equal(await search.evaluate((el) => document.activeElement === el), false, 'Outside input loses focus')
  await page.keyboard.type('Q')
  await waitBlocks(page, 'Typing lands at clicked offset', changed({ 1: 'alpha Qbeta gamma delta' }))
  await reset(page)
  await focusFind()
  const middle = ps.filter({ hasText: /^Paragraph 20 / })
  const target = await point(middle, 6, 'left')
  const top = await scrollTop()
  assert.ok(top > 0, 'The middle paragraph requires scrolling')
  await page.mouse.click(target.x, target.y)
  await waitSel(page, 'Scrolled click places caret', { ...REFOCUS, fromText: await middle.textContent() })
  assert.equal(await scrollTop(), top, 'Click keeps scroll position')

  // Dragging to the lower edge keeps extending the selection as new paragraphs scroll into view.
  const bottom = await page.evaluate(() => window.__scroller.getBoundingClientRect().bottom)
  await page.mouse.down()
  await page.mouse.move(target.x, bottom - 1, { steps: 8 })
  const edge = (await sel(page)).dom
  assert.ok(edge.includes('20 with some words'), 'Drag selects from the clicked paragraph')
  // WebKit headless scrolls only while the pointer moves just past the edge, so nudge it each frame.
  let progress = { scroll: await scrollTop(), length: edge.length }
  for (let nudge = 0; nudge < 600; nudge += 1) {
    if (progress.scroll > top && progress.length > edge.length) break
    await page.mouse.move(target.x + (nudge % 2), bottom + 5)
    progress = { scroll: await scrollTop(), length: (await sel(page)).dom.length }
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)))
  }
  assert.ok(progress.scroll > top, 'Edge drag scrolls')
  assert.ok(progress.length > edge.length, 'Selection grows while held')
  await page.mouse.up()

  // WebKit has no CDP IME composition API, so the composition case runs in Chromium only.
  if (context.browser().browserType().name() === 'chromium') {
    const cdp = await context.newCDPSession(page)
    await reset(page)
    await clickAt(page, first, 6, 'left')
    await cdp.send('Input.imeSetComposition', { text: '你', selectionStart: 1, selectionEnd: 1 })
    await cdp.send('Input.imeSetComposition', { text: '你好', selectionStart: 2, selectionEnd: 2 })
    await expect(first, 'Composition extends without duplication').toHaveText('alpha 你好beta gamma delta')
    await cdp.send('Input.insertText', { text: '你好' })
    await waitBlocks(page, 'Committed IME text inserted once', changed({ 1: 'alpha 你好beta gamma delta' }))
  }
}
