import assert from 'node:assert/strict'
import process from 'node:process'
import { clickAt, drag, point } from './workbench-editor-selection.mjs'
import { expect } from './workbench-wait.mjs'

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'
const BEFORE = 'Before diagram'
const TAIL = 'Tail text'
const SOURCE = 'graph LR\nA --> B\n'
const BASE = [
  BEFORE,
  '```mermaid\n' + SOURCE + '```',
  TAIL,
  'Before math',
  'Inline $x^2$ here',
  '$$y^2$$',
  'After math',
].join('\n\n')

export default async function mermaidEditing({ page, context, note, open, reload }) {
  const errors = []
  page.on('pageerror', (error) => errors.push(error))
  const extraSource = 'graph LR\nX --> Y\n'
  note.content = BASE.replace(BEFORE, BEFORE + '\n\n```mermaid\n' + extraSource + '```')
  await open(page)
  const editor = page.locator('.tiptap')
  const preview = editor.getByRole('img', { name: 'Mermaid diagram' })
  const source = editor.locator('.mermaid-block textarea')
  const outline = editor.locator('.ProseMirror-selectednode .mermaid-block')
  const before = editor.getByText(BEFORE, { exact: true })
  const tail = editor.getByText(TAIL, { exact: true })
  const read = () => editor.evaluate((dom) => dom.editor.getJSON().content)
  const selection = () =>
    editor.evaluate((dom) => {
      const { selection } = dom.editor.state
      return {
        node: selection.node?.type.name,
        block: selection.$from.parent.textContent,
        from: selection.$from.parentOffset,
        to: selection.$to.parentOffset,
        diagrams: selection
          .content()
          .content.content.filter((n) => n.type.name === 'mermaidBlock')
          .map((n) => n.attrs.source),
      }
    })
  const check = async (label, expected) => {
    await expect.poll(read, label).toEqual(expected)
    assert.deepEqual(errors, [])
  }
  const undo = async (label, expected = original) => {
    await page.keyboard.press(`${MOD}+z`)
    await check('Undo ' + label, expected)
  }

  await expect(preview, 'The fixture renders two adjacent diagrams').toHaveCount(2)
  const pair = await read()
  expect(pair[1]).toMatchObject({ type: 'mermaidBlock', attrs: { source: extraSource } })
  const original = pair.toSpliced(1, 1)
  const [first, diagram, last, ...math] = original
  expect(diagram).toMatchObject({ type: 'mermaidBlock', attrs: { source: SOURCE } })
  const paragraph = (text) => ({ ...first, content: [{ type: 'text', text }] })
  const deleted = [first, last, ...math]
  // ProseMirror undoes adjacent edits made within 500 ms together.
  const nextUndoGroup = () => page.evaluate(() => new Promise((done) => setTimeout(done, 550)))
  const atBoundary = async (fromBefore) => {
    await expect(preview.first(), 'The diagram is ready before navigation').toBeVisible()
    const offset = fromBefore ? BEFORE.length : 0
    await clickAt(page, fromBefore ? before : tail, 3)
    await page.keyboard.press(
      fromBefore ? (MOD === 'Meta' ? 'Meta+ArrowRight' : 'End') : MOD === 'Meta' ? 'Meta+ArrowLeft' : 'Home',
    )
    await expect.poll(selection, 'Caret at the diagram boundary').toMatchObject({
      block: fromBefore ? BEFORE : TAIL,
      from: offset,
      to: offset,
    })
  }
  const selected = async (label) => {
    await expect.poll(selection, label).toMatchObject({ node: 'mermaidBlock', diagrams: [SOURCE] })
    await expect(outline, label).toHaveCSS('outline-style', 'solid')
  }

  await atBoundary(true)
  await preview.first().click({ modifiers: ['Shift'] })
  await expect.poll(selection, 'Shift-click selects only the first diagram').toMatchObject({
    node: 'mermaidBlock',
    diagrams: [extraSource],
  })
  await page.keyboard.press('Backspace')
  await check('Backspace preserves the adjacent diagram and its source', original)
  await nextUndoGroup()

  for (const [block, offset, from, to] of [
    [before, 6, 6, 0],
    [before, BEFORE.length, BEFORE.length, 0],
    [tail, 4, BEFORE.length, 4],
  ]) {
    const label = `Shift-click from ${block === before ? BEFORE : TAIL} at ${offset}`
    await expect(preview, label).toBeVisible()
    await clickAt(page, block, offset - 1, 'right')
    await preview.click({ modifiers: ['Shift'] })
    await expect.poll(selection, label).toMatchObject({ from, to, diagrams: [SOURCE] })
    await expect(outline, label).toHaveCSS('outline-style', 'solid')
    await page.keyboard.press('Backspace')
    await check(label, [paragraph(BEFORE.slice(0, from)), paragraph(TAIL.slice(to)), ...math])
    await undo(label)
  }

  const dragAcross = async (expectedSource) => {
    await expect(preview, 'The diagram is ready before dragging').toBeVisible()
    await drag(page, await point(before, 5, 'right'), await point(tail, 3, 'right'))
    await expect
      .poll(selection, 'Drag covers the whole diagram')
      .toMatchObject({ from: 6, to: 4, diagrams: [expectedSource] })
  }
  for (const [key, result] of [
    ['X', ['BeforeX text']],
    ['Backspace', ['Before text']],
    ['Enter', ['Before', ' text']],
    [`${MOD}+x`, ['Before text']],
  ]) {
    await dragAcross(SOURCE)
    await page.keyboard.press(key)
    await check('Drag then ' + key, [...result.map(paragraph), ...math])
    await undo('drag then ' + key)
  }

  for (const key of ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft']) {
    const forward = key === 'ArrowDown' || key === 'ArrowRight'
    await atBoundary(forward)
    await page.keyboard.press(key)
    await selected(key)
    await page.keyboard.type('X')
    await check(key + ' then typing', [first, diagram, paragraph('X'), last, ...math])
    await undo(key + ' then typing')
    await selected('Undo restores the diagram selection')
    await page.keyboard.press('Backspace')
    await check(key + ' then Backspace', deleted)
    await undo(key + ' then Backspace')
  }

  // The node view draws an SVG, so the copied text has to come from the source it carries.
  const copied = async () => {
    // The listener is in place before the key press; the text is awaited afterwards.
    const copy = await page.evaluateHandle(() => ({
      text: new Promise((resolve) =>
        document.addEventListener('copy', (event) => resolve(event.clipboardData.getData('text/plain')), {
          once: true,
        }),
      ),
    }))
    await page.keyboard.press(`${MOD}+c`)
    return copy.evaluate(({ text }) => text)
  }
  const fence = '```mermaid\n' + SOURCE + '```'
  await atBoundary(true)
  await page.keyboard.press('ArrowDown')
  await selected('Select the diagram to copy')
  assert.equal(await copied(), fence, 'Copying the selected diagram writes its source')
  await page.keyboard.press(`${MOD}+a`)
  const around = `${BEFORE}\n\n${fence}\n\n${TAIL}\n\n`
  assert.equal((await copied()).slice(0, around.length), around, 'Copying the whole note keeps the diagram in place')
  await check('Copying leaves the note unchanged', original)

  for (const forward of [true, false]) {
    const arrow = forward ? 'Shift+ArrowRight' : 'Shift+ArrowLeft'
    await atBoundary(forward)
    await page.keyboard.press(arrow)
    await expect.poll(selection, arrow).toMatchObject({ diagrams: [SOURCE] })
    await page.keyboard.press('Backspace')
    await check(arrow + ' then Backspace', deleted)
    await undo(arrow)

    const key = forward ? 'Delete' : 'Backspace'
    await atBoundary(forward)
    await page.keyboard.press(key)
    if ((await read()).length === original.length) {
      await check(key + ' preserves the entire diagram', original)
      await selected(key)
      await page.keyboard.press(key)
    }
    await check(key + ' removes only the diagram', deleted)
    await undo(key)
  }

  await expect(preview, 'The restored diagram is ready').toBeVisible()
  await clickAt(page, tail, TAIL.length - 1, 'right')
  await page.keyboard.press('Enter')
  await page.keyboard.type('```mermaid ')
  await expect(source, 'The fence opens the source editor').toBeFocused()
  const withSource = (source) => ({ ...diagram, attrs: { ...diagram.attrs, source } })
  const empty = original.toSpliced(3, 0, withSource(''))
  await check('The new diagram starts empty', empty)
  await nextUndoGroup()
  await page.keyboard.type('graph LR')
  await page.keyboard.press('Enter')
  await page.keyboard.type('A --> B')
  const filled = original.toSpliced(3, 0, withSource(SOURCE.trimEnd()))
  await check('Typing in the source editor', filled)
  await expect(preview.nth(1).locator('svg'), 'The new diagram renders').toBeVisible()
  await undo('typing in the source editor', empty)
  await expect(source).toHaveValue('')
  await page.keyboard.press(`Shift+${MOD}+z`)
  await check('Redo source edits', filled)
  await expect(source).toHaveValue(SOURCE.trimEnd())
  await expect(preview.nth(1).locator('svg'), 'The restored diagram renders').toBeVisible()
  await undo('redo source edits', empty)
  await undo('creating the new diagram')

  const toggle = editor.locator('.mermaid-block-toggle')
  await toggle.click()
  await source.click()
  await page.keyboard.press(`${MOD}+a`)
  const updated = SOURCE.replace('A --> B', 'B --> C')
  await page.keyboard.type(updated)
  const saved = original.with(1, withSource(updated))
  await check('Only the expanded diagram source changes', saved)
  // Reloading during the progress refresh for the saved revision aborts its fetch in WebKit.
  const progress = page.waitForResponse((response) => response.url().endsWith(`/api/progress/notes/${note.taskId}`))
  await page.keyboard.press(`${MOD}+s`)
  await expect
    .poll(() => note.writes.at(-1), 'The saved Markdown matches exactly')
    .toMatchObject({
      status: 200,
      content: BASE.replace(SOURCE, updated),
    })
  await (await progress).finished()
  await reload(page)
  await expect(preview, 'The saved diagram renders').toBeVisible()
  await check('Reload restores the saved source', saved)
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await expect(source).toBeHidden()
  await expect(editor.locator('.mermaid-block:focus-within')).toHaveCount(0)

  await dragAcross(updated)
  await page.keyboard.press(`${MOD}+x`)
  await check('Cut joins surrounding text', [paragraph('Before text'), ...math])
  // Headless WebKit on Linux exposes no clipboard formats to the page, so every paste there is plain text.
  const paste = await page.evaluateHandle(() => ({
    html: new Promise((resolve) =>
      document.addEventListener('paste', (event) => resolve(event.clipboardData.types.includes('text/html')), {
        capture: true,
        once: true,
      }),
    ),
  }))
  await page.keyboard.press(`${MOD}+v`)
  const readable = await paste.evaluate(({ html }) => html)
  assert.ok(readable || context.browser().browserType().name() === 'webkit', 'The clipboard offers HTML')
  if (readable) await check('Paste restores both paragraphs and the exact diagram source', saved)
}
