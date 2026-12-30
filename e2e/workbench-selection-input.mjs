import assert from 'node:assert/strict'
import process from 'node:process'
import { expect } from './workbench-wait.mjs'

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'
const BASE = [
  '## Selection Input',
  '- item one\n- item two',
  '| AA | BB |\n| --- | --- |\n| cc | dd |',
  '## After Table',
  'first cut line',
  'second cut line',
  'before $x^3$ after',
  '$$y^2$$',
  '- in $x^3$ tail',
  'tail paragraph',
].join('\n\n')

const state = (page) =>
  page.evaluate(() => {
    const dom = document.querySelector('.tiptap')
    const { doc, selection } = dom.editor.state
    const text = (node) => {
      if (node.isText) return node.text ?? ''
      if (node.type.name === 'inlineMath') return `$${node.attrs.latex}$`
      if (node.type.name === 'horizontalRule') return '---'
      if (node.type.name === 'image') return '[image]'
      if (node.type.name === 'noteTable') {
        const cells = []
        node.descendants((child) => {
          if (child.type.name === 'noteTableHeader' || child.type.name === 'noteTableCell') {
            cells.push(child.content.content.map((block) => block.textContent).join('/'))
          }
        })
        return `table[${cells.join(',')}]`
      }
      if (node.type.name === 'bulletList' || node.type.name === 'orderedList') {
        return `list[${node.content.content.map(text).join(',')}]`
      }
      if (node.childCount) return node.content.content.map(text).join('')
      return ''
    }
    return {
      blocks: doc.content.content.map((node) => `${node.type.name}:${text(node)}`),
      selection: {
        text: doc.textBetween(selection.from, selection.to, '\n'),
        node: selection.node?.type.name ?? null,
        empty: selection.empty,
      },
    }
  })

const doc = (page) =>
  page.evaluate(() => {
    const { doc } = document.querySelector('.tiptap').editor.state
    return JSON.parse(
      JSON.stringify(doc.toJSON(), (key, value) => (key === 'id' || key === 'data-toc-id' ? undefined : value)),
    )
  })

const point = async (locator, offset, side = 'center') => {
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

const drag = async (page, from, to) => {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 8 })
  await page.mouse.up()
}

const clickFormula = async (page, index) => {
  const math = page.locator('.tiptap .tiptap-math').nth(index)
  await math.scrollIntoViewIfNeeded()
  const base = math.locator('.katex-html .base').first()
  const box = await base.boundingBox()
  assert.ok(box, `formula ${index} is laid out`)
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect
    .poll(
      () => page.evaluate(() => document.querySelector('.tiptap').editor.state.selection.node?.type.name ?? ''),
      'Clicking selects the formula',
    )
    .toBe('inlineMath')
}

const compose = async (context, page, text) => {
  const cdp = await context.newCDPSession(page)
  await cdp.send('Input.imeSetComposition', { text: text[0], selectionStart: 1, selectionEnd: 1 })
  await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
  await cdp.send('Input.insertText', { text })
  await cdp.detach()
}

export default async function selectionInput({ page, context, note, open, reload }) {
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error))
  const assertNoPageErrors = (label) => {
    assert.equal(pageErrors.length, 0, `${label}: ${pageErrors.map(String).join('\n')}`)
  }

  note.content = BASE
  await open(page)
  await expect(page.locator('.tiptap h2').first(), 'The opened note shows its heading').toHaveText('Selection Input')
  const initial = await state(page)
  await page.evaluate(() => {
    const dom = document.querySelector('.tiptap')
    let scroller = dom.parentElement
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement
    }
    window.__scroller = scroller
    window.__docSnapshot = dom.editor.getJSON()
    dom.editor.chain().setTextSelection(1).run()
  })
  const original = await doc(page)
  const reset = async () => {
    await page.evaluate(() => {
      const dom = document.querySelector('.tiptap')
      window.__scroller.scrollTop = 0
      dom.editor
        .chain()
        .command(({ tr }) => {
          tr.setMeta('addToHistory', false)
          return true
        })
        .setContent(window.__docSnapshot, { emitUpdate: false })
        .setTextSelection(1)
        .run()
    })
    await expect
      .poll(() => state(page), 'Reset restores the fixture blocks')
      .toMatchObject({
        blocks: initial.blocks,
      })
  }
  const top = async () => {
    await page.evaluate(() => {
      const dom = document.querySelector('.tiptap')
      window.__scroller.scrollTop = 0
      dom.editor.chain().setTextSelection(1).run()
    })
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  }
  const undoOnce = async (expected, label) => {
    await page.keyboard.press(`${MOD}+z`)
    await expect.poll(() => doc(page), label).toEqual(expected)
    assertNoPageErrors(label)
  }
  const heading = () => page.locator('.tiptap h2').first()
  const items = () => page.locator('.tiptap li')
  const cells = () => page.locator('.tiptap table th, .tiptap table td')
  const paragraphs = () => page.locator('.tiptap p')
  const beforeTable = () => page.locator('.tiptap h2', { hasText: 'After Table' })

  // Heading start -> middle of the first list item.
  const dragHeadingToList = async () => {
    await top()
    await drag(page, await point(heading(), 0, 'left'), await point(items().first(), 3, 'right'))
    await expect
      .poll(async () => (await state(page)).selection.text, 'Drag selects heading through list item')
      .toContain('Selection Input')
  }
  await dragHeadingToList()
  await page.keyboard.press('Enter')
  await expect
    .poll(async () => (await state(page)).blocks.slice(0, 3), 'Enter splits at the heading start')
    .toEqual(['paragraph:', 'heading: one', 'bulletList:list[item two]'])
  await undoOnce(original, 'Enter restores the dragged selection')
  await page.keyboard.type('X')
  await expect
    .poll(async () => (await state(page)).blocks.slice(0, 2), 'Typing replaces the selection at its start')
    .toEqual(['heading:X one', 'bulletList:list[item two]'])
  await undoOnce(original, 'Typing restores the dragged selection')
  await page.keyboard.press('Backspace')
  await expect
    .poll(async () => (await state(page)).blocks.slice(0, 2), 'Backspace keeps the heading')
    .toEqual(['heading: one', 'bulletList:list[item two]'])
  await undoOnce(original, 'Backspace restores the dragged selection')

  // Heading start -> end of the first table cell.
  const dragHeadingToCell = async () => {
    await top()
    await drag(page, await point(heading(), 0, 'left'), await point(cells().first(), 1, 'right'))
    await expect
      .poll(async () => (await state(page)).selection.text, 'Drag selects heading through table cell')
      .toContain('AA')
  }
  await dragHeadingToCell()
  await page.keyboard.press('Enter')
  await expect
    .poll(async () => (await state(page)).blocks.slice(0, 3), 'Enter leaves an empty heading and keeps the table')
    .toEqual(['heading:', 'paragraph:', 'noteTable:table[,BB,cc,dd]'])
  await undoOnce(original, 'Enter restores the table drag')
  await page.keyboard.type('X')
  await expect
    .poll(async () => (await state(page)).blocks.slice(0, 3), 'Typing lands in the empty heading')
    .toEqual(['heading:X', 'noteTable:table[,BB,cc,dd]', 'heading:After Table'])
  await undoOnce(original, 'Typing restores the table drag')
  await page.keyboard.press('Backspace')
  await expect
    .poll(async () => (await state(page)).blocks.slice(0, 3), 'Backspace deletes the selection and keeps the table')
    .toEqual(['heading:', 'noteTable:table[,BB,cc,dd]', 'heading:After Table'])
  await undoOnce(original, 'Backspace restores the table drag')

  // Last table cell -> middle of the heading after the table.
  const dragCellToHeading = async () => {
    await top()
    await drag(page, await point(cells().last(), 0, 'left'), await point(beforeTable(), 2, 'right'))
    await expect
      .poll(async () => (await state(page)).selection.text, 'Drag selects cell through trailing heading')
      .toContain('Aft')
  }
  await dragCellToHeading()
  await page.keyboard.press('Enter')
  await expect
    .poll(async () => (await state(page)).blocks.slice(2, 4), 'Enter splits the empty cell paragraph')
    .toEqual(['noteTable:table[AA,BB,cc,/]', 'heading:er Table'])
  await undoOnce(original, 'Enter restores the reverse table drag')
  await page.keyboard.type('X')
  await expect
    .poll(async () => (await state(page)).blocks.slice(2, 4), 'Typing stays in the trimmed cell')
    .toEqual(['noteTable:table[AA,BB,cc,X]', 'heading:er Table'])
  await undoOnce(original, 'Typing restores the reverse table drag')
  await page.keyboard.press('Backspace')
  await expect
    .poll(async () => (await state(page)).blocks.slice(2, 4), 'Backspace stays in the trimmed cell')
    .toEqual(['noteTable:table[AA,BB,cc,]', 'heading:er Table'])
  await undoOnce(original, 'Backspace restores the reverse table drag')

  // Click-selected formulas survive Enter, typing, direct input and delete.
  const formulaCases = [
    {
      index: 0,
      enter: ['paragraph:before $x^3$', 'paragraph:abc after'],
      type: 'paragraph:before $x^3$X after',
      direct: 'paragraph:before $x^3$Y after',
      deleted: 'paragraph:before  after',
    },
    {
      index: 1,
      enter: ['paragraph:$y^2$', 'paragraph:abc'],
      type: 'paragraph:$y^2$X',
      direct: 'paragraph:$y^2$Y',
      deleted: 'paragraph:',
    },
  ]
  for (const formula of formulaCases) {
    const start = formula.index === 0 ? 6 : 7
    const label = formula.index === 0 ? 'Inline' : 'Display'
    await clickFormula(page, formula.index)
    await page.keyboard.press('Enter')
    await page.keyboard.type('abc')
    await expect
      .poll(
        async () => (await state(page)).blocks.slice(start, start + formula.enter.length),
        'Enter keeps the formula then types',
      )
      .toEqual(formula.enter)
    await undoOnce(original, `${label} formula Enter undo`)
    await page.keyboard.type('X')
    await expect
      .poll(async () => (await state(page)).blocks[start], 'Direct typing lands after the formula')
      .toBe(formula.type)
    await undoOnce(original, `${label} formula typing undo`)
    await page.keyboard.insertText('Y')
    await expect
      .poll(async () => (await state(page)).blocks[start], 'Direct input lands after the formula')
      .toBe(formula.direct)
    await undoOnce(original, `${label} formula input undo`)
    await page.keyboard.press('Backspace')
    await expect
      .poll(async () => (await state(page)).blocks[start], 'Backspace deletes the selected formula')
      .toBe(formula.deleted)
    await undoOnce(original, `${label} formula Backspace undo`)
    await page.keyboard.press('Delete')
    await expect
      .poll(async () => (await state(page)).blocks[start], 'Delete deletes the selected formula')
      .toBe(formula.deleted)
    await undoOnce(original, `${label} formula Delete undo`)
  }

  // Cutting from a search field puts a plain URL on the browser clipboard.
  const href = 'https://example.org'
  const search = page.getByRole('searchbox', { name: 'Find in note' })
  await page.keyboard.press(`${MOD}+f`)
  await search.waitFor()
  await search.fill(href)
  await search.press(`${MOD}+a`)
  await search.press(`${MOD}+x`)
  await expect(search).toHaveValue('')
  await page.keyboard.press('Escape')

  const dragCutLines = async () => {
    await top()
    const first = paragraphs()
      .filter({ hasText: /^first cut line$/ })
      .first()
    const second = paragraphs()
      .filter({ hasText: /^second cut line$/ })
      .first()
    await drag(page, await point(first, 4, 'right'), await point(second, 5, 'right'))
    await expect
      .poll(async () => (await state(page)).selection.text, 'Drag selects across the cut paragraphs')
      .toContain('cut line')
  }
  await dragCutLines()
  await page.keyboard.press(`${MOD}+v`)
  await expect
    .poll(() => page.locator(`.tiptap p a[href="${href}"]`).allTextContents(), 'Paste links both selected fragments')
    .toEqual([' cut line', 'second'])
  assert.deepEqual((await state(page)).blocks, initial.blocks)
  await undoOnce(original, 'Undo removes both links and keeps the original paragraphs')

  await dragCutLines()
  await page.keyboard.press(`${MOD}+x`)
  await expect
    .poll(async () => (await state(page)).blocks.slice(4, 6), 'Cut deletes the cross-block selection')
    .toEqual(['paragraph:first cut line', 'paragraph:before $x^3$ after'])
  await undoOnce(original, 'Cut restores the original paragraphs')
  await page.keyboard.press(`${MOD}+x`)
  const tail = paragraphs()
    .filter({ hasText: /^tail paragraph$/ })
    .first()
  const tailBox = await tail.boundingBox()
  assert.ok(tailBox, 'Tail paragraph is laid out')
  await page.mouse.click(tailBox.x + tailBox.width - 4, tailBox.y + tailBox.height / 2)
  await page.keyboard.press(`${MOD}+v`)
  // Headless WebKit on Linux pastes plain text only: Markdown, which drops the space that starts the cut text.
  const webkit = context.browser().browserType().name() === 'webkit'
  await expect
    .poll(async () => (await state(page)).blocks.slice(-2).join('\n'), 'Paste inserts the cut text at the caret')
    .toMatch(
      webkit
        ? /^paragraph:tail paragraph ?cut line\nparagraph:second$/
        : /^paragraph:tail paragraph cut line\nparagraph:second$/,
    )

  await reset()

  // Chromium IME composition replaces a cross-block selection or follows a selected formula.
  if (context.browser().browserType().name() === 'chromium') {
    await dragHeadingToList()
    await compose(context, page, '你好')
    await expect
      .poll(async () => (await state(page)).blocks.slice(0, 2), 'Composition replaces the dragged selection once')
      .toEqual(['heading:你好 one', 'bulletList:list[item two]'])
    await undoOnce(original, 'Composition undo restores the dragged selection')

    await clickFormula(page, 0)
    await compose(context, page, '你好')
    await expect
      .poll(async () => (await state(page)).blocks[6], 'Composition lands after the selected formula')
      .toBe('paragraph:before $x^3$你好 after')
    await undoOnce(original, 'Composition undo restores the selected formula')
  }

  // Save the formula edit, reload, and compare the Markdown and rendered blocks.
  const expectedMarkdown = BASE.replace('before $x^3$ after', 'before $x^3$X after').replace(
    '- in $x^3$ tail',
    '- in $x^3$\n- abc tail',
  )
  await clickFormula(page, 0)
  await page.keyboard.type('X')
  await expect
    .poll(async () => (await state(page)).blocks[6], 'Typed text sits after the inline formula')
    .toBe('paragraph:before $x^3$X after')
  await clickFormula(page, 2)
  await page.keyboard.press('Enter')
  await page.keyboard.type('abc')
  await expect
    .poll(async () => (await state(page)).blocks[8], 'Enter keeps the formula and types in a new list item')
    .toBe('bulletList:list[in $x^3$,abc tail]')
  const beforeSave = await state(page)
  // Reloading during the progress refresh for the saved revision aborts its fetch in WebKit.
  const progress = page.waitForResponse((response) => response.url().endsWith(`/api/progress/notes/${note.taskId}`))
  await page.keyboard.press(`${MOD}+s`)
  await expect
    .poll(
      () => note.writes.at(-1)?.status === 200 && note.writes.at(-1)?.content === expectedMarkdown,
      'Save writes the edited Markdown',
    )
    .toBe(true)
  await (await progress).finished()
  await reload(page)
  await expect
    .poll(async () => (await state(page)).blocks, 'Reload shows the saved Markdown')
    .toEqual(beforeSave.blocks)
  await page.waitForLoadState('networkidle')
  assertNoPageErrors('selection-input')
}
