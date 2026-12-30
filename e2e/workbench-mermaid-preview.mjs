import assert from 'node:assert/strict'
import process from 'node:process'
import { withDelayedSelectionChange } from './workbench-click-typing.mjs'
import { expect } from './workbench-wait.mjs'

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'
const SOURCE = 'graph LR\nA --> B\n'
const FENCE = '```mermaid\n' + SOURCE + '```'
const BEFORE = 'Before diagram'
const AFTER = 'Tail'
export const MERMAID_BLOCKS = [BEFORE, FENCE, AFTER]

const paragraph = (text) => ['paragraph', text]
const diagram = ['mermaidBlock', SOURCE, 'mermaid']
const tail = (page) =>
  page.evaluate(() => {
    const { doc } = document.querySelector('.tiptap').editor.state
    return doc.content.content.slice(window.__docSnapshot.content.length - 3).map((node) => {
      const block = [node.type.name, node.type.name === 'mermaidBlock' ? node.attrs.source : node.textContent]
      if (node.type.name === 'mermaidBlock') block.push(node.attrs.language)
      return block
    })
  })

export async function checkMermaidPreview({ page, context, note, reset, point, drag }) {
  const chromium = context.browser().browserType().name() === 'chromium'
  const search = page.getByRole('searchbox', { name: 'Find in note' })
  const focusSearch = async () => {
    if ((await search.count()) === 0 || !(await search.isVisible())) await page.keyboard.press('Control+f')
    await search.waitFor()
    await search.click()
  }
  const preview = page.getByRole('img', { name: 'Mermaid diagram' })
  const source = page.locator('.tiptap .mermaid-block textarea')
  const checkBlocks = (label, ...middle) =>
    expect.poll(() => tail(page), label).toEqual([paragraph(BEFORE), ...middle, paragraph(AFTER)])
  const checkSave = async (start, ...middle) => {
    await page.keyboard.press(`${MOD}+s`)
    const savedTail = [BEFORE, ...middle, AFTER].join('\n\n')
    await expect
      .poll(
        () => note.writes.slice(start).some((w) => w.status === 200 && w.content.endsWith(savedTail)),
        'The new Markdown write preserves both neighboring paragraphs',
      )
      .toBe(true)
  }
  const clickThen = async (action, count = 1) => {
    await reset(page)
    await focusSearch()
    await expect(search).toBeFocused()
    await withDelayedSelectionChange(page, async () => {
      await preview.click({ clickCount: count })
      await action?.()
    })
  }

  const beforeDelete = note.writes.length
  await clickThen(() => page.keyboard.press('Backspace'))
  await checkBlocks('Backspace removes only the diagram')
  await checkSave(beforeDelete)
  await page.keyboard.press(`${MOD}+z`)
  await checkBlocks('Undo restores the complete diagram', diagram)

  await clickThen(() => page.keyboard.press('Delete'))
  await checkBlocks('Delete removes only the diagram')

  await clickThen(() => page.keyboard.press('Enter'))
  await checkBlocks('Enter adds a paragraph below the diagram', diagram, paragraph(''))

  const beforeType = note.writes.length
  await clickThen(() => page.keyboard.type('abc'))
  await checkBlocks('Typing creates a separate paragraph', diagram, paragraph('abc'))
  await checkSave(beforeType, FENCE, 'abc')

  const word = await point(page.locator('.tiptap p').last(), 1)
  await page.mouse.dblclick(word.x, word.y)
  await page.keyboard.press(`${MOD}+c`)

  await reset(page)
  const toggle = page.locator('.mermaid-block-toggle')
  const targets = { preview, toggle: toggle.locator('svg') }
  const beforeToggle = note.writes.length
  for (const [clicks, opened] of [
    ['toggle preview toggle', false],
    ['preview toggle', true],
    ['preview toggle toggle', false],
    ['toggle toggle', false],
  ]) {
    for (const key of ['Backspace', 'Enter', `${MOD}+v`]) {
      await focusSearch()
      for (const target of clicks.split(' ')) await targets[target].click()
      await page.keyboard.press(key)
      const label = `${clicks} then ${key}`
      await checkBlocks(label, diagram)
      await expect(toggle, label).toBeFocused()
      const expanded = key === 'Enter' ? !opened : opened
      await expect(toggle, label).toHaveAttribute('aria-pressed', String(expanded))
      if (expanded) await page.keyboard.press('Space')
      await expect(source, label).toBeHidden()
    }
  }
  // Wait past the editor's two-second autosave debounce.
  await page.waitForTimeout(2500)
  assert.equal(note.writes.length, beforeToggle, 'Source toggles trigger no note writes')

  await clickThen(() => page.keyboard.insertText('中文'))
  await checkBlocks('Direct input creates a separate paragraph', diagram, paragraph('中文'))

  await clickThen(() => page.keyboard.press(`${MOD}+v`))
  await checkBlocks('Paste creates a separate paragraph', diagram, paragraph(AFTER))

  const compose = async () => {
    const cdp = await context.newCDPSession(page)
    await cdp.send('Input.imeSetComposition', { text: '你', selectionStart: 1, selectionEnd: 1 })
    await cdp.send('Input.imeSetComposition', { text: '你好', selectionStart: 2, selectionEnd: 2 })
    await cdp.send('Input.insertText', { text: '你好' })
    await cdp.detach()
  }
  if (chromium) {
    await clickThen(compose)
    await checkBlocks('Composition commits once below the diagram', diagram, paragraph('你好'))
  }

  for (const count of [1, 2]) {
    await clickThen(undefined, count)
    await expect(page.locator('.tiptap')).toBeFocused()
    await expect(source).toBeHidden()
    await expect(preview).toBeVisible()
    await expect(page.locator('.ProseMirror-selectednode .mermaid-block')).toHaveCSS('outline-style', 'solid')
    await expect
      .poll(() => page.evaluate(() => document.querySelector('.tiptap').editor.state.selection.node?.type.name))
      .toBe('mermaidBlock')
  }

  await reset(page)
  const before = page.locator('.tiptap p').filter({ hasText: /^Before diagram$/ })
  const beforeEnd = await point(before, BEFORE.length - 1, 'right')
  await page.mouse.click(beforeEnd.x, beforeEnd.y)
  const caretAt = (label, block) =>
    expect
      .poll(
        () =>
          page.evaluate(() => {
            const { selection } = document.querySelector('.tiptap').editor.state
            return {
              empty: selection.empty,
              block: selection.$from.parent.textContent,
              offset: selection.$from.parentOffset,
            }
          }),
        label,
      )
      .toEqual({ empty: true, block, offset: block.length })
  await caretAt('The click places the caret at the paragraph end', BEFORE)
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End')
  await page.keyboard.type('X')
  await caretAt('The line end key keeps typing above the diagram', BEFORE + 'X')
  await page.keyboard.press('Backspace')
  await checkBlocks('Removing the typed character leaves the diagram intact', diagram)
  await caretAt('The caret stays at the paragraph end', BEFORE)
  await page.keyboard.press('ArrowDown')
  await expect
    .poll(() => page.evaluate(() => document.querySelector('.tiptap').editor.state.selection.node?.type.name))
    .toBe('mermaidBlock')
  await expect(page.locator('.ProseMirror-selectednode .mermaid-block')).toHaveCSS('outline-style', 'solid')

  await focusSearch()
  await toggle.click()
  await expect(source).toBeVisible()
  if (chromium) {
    await focusSearch()
    await withDelayedSelectionChange(page, async () => {
      await preview.click()
      await compose()
    })
    await checkBlocks('Composition below the expanded diagram commits once', diagram, paragraph('你好'))
    await page.keyboard.press(`${MOD}+z`)
    await checkBlocks('Undo restores the expanded diagram', diagram)
  }
  await focusSearch()
  await preview.click()
  await expect(page.locator('.ProseMirror-selectednode .mermaid-block')).toBeVisible()
  await source.click()
  await expect
    .poll(() => page.evaluate(() => document.querySelector('.tiptap').editor.state.selection.node?.type.name))
    .toBe('mermaidBlock')
  await source.evaluate((element) => element.setSelectionRange(8, 8))
  await page.keyboard.type('Z')
  await checkBlocks('Typing in the middle of the expanded source keeps the caret', [
    'mermaidBlock',
    'graph LRZ\nA --> B\n',
    'mermaid',
  ])
  await expect.poll(() => source.evaluate((element) => element.selectionStart)).toBe(9)
  await page.keyboard.press(`${MOD}+z`)
  await checkBlocks('Undo inside the expanded source restores the diagram source', diagram)

  await preview.click()
  await source.click()
  await source.evaluate((element) => element.setSelectionRange(8, 8))
  await page.keyboard.press('Shift+ArrowLeft')
  await page.keyboard.press('Shift+ArrowLeft')
  await page.keyboard.type('Q')
  await checkBlocks('Selecting text in the expanded source replaces it', [
    'mermaidBlock',
    'graph Q\nA --> B\n',
    'mermaid',
  ])
  await page.keyboard.press(`${MOD}+z`)
  await checkBlocks('Undo restores the source after replacing a selection', diagram)

  if (chromium) {
    await source.click()
    await source.evaluate((element) => element.setSelectionRange(element.value.length, element.value.length))
    await compose()
    await checkBlocks('Composition in the expanded source commits once', ['mermaidBlock', SOURCE + '你好', 'mermaid'])
    await expect.poll(() => source.inputValue()).toBe(SOURCE + '你好')
    await reset(page)
    await focusSearch()
    await page.waitForTimeout(100)
    if (!(await source.isVisible())) await toggle.click()
    await expect(source).toBeVisible()
  }

  await focusSearch()
  await withDelayedSelectionChange(page, async () => {
    await source.click()
    await source.evaluate((element) => element.setSelectionRange(0, 0))
    await page.keyboard.type('X')
  })
  await checkBlocks('Expanded source accepts edits', ['mermaidBlock', 'X' + SOURCE, 'mermaid'])

  const fallback = page.locator('.mermaid-diagram-fallback')
  await expect(fallback).toBeVisible()
  await focusSearch()
  await drag(page, await point(fallback, 1, 'left'), await point(fallback, 5, 'right'))
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('graph')
  // Headless WebKit only dispatches the copy shortcut for editable text.
  if (chromium) await page.keyboard.press(`${MOD}+c`)
  else await page.evaluate(() => document.execCommand('copy'))
  await focusSearch()
  await page.keyboard.press(`${MOD}+v`)
  await expect(search).toHaveValue('graph')
  await search.fill('')
}
