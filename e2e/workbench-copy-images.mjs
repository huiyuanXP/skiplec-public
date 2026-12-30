import assert from 'node:assert/strict'
import process from 'node:process'
import { expect, stableBox } from './workbench-wait.mjs'

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="100"><rect width="240" height="100"/></svg>'
const DIAGRAM = '```mermaid\ngraph TD\nA-->B\n```'
const CODE = '```\nrun()\n```'
const LIST = '- Apple pie\n- Banana split'
const FIRST_SUMMARY = 'Lecture overview'
const BROKEN_SUMMARY = 'Exercise diagram'
const BEFORE = 'Before the figure.'
const AFTER = 'After the figure.'
const BROKEN = '![Broken](slides_img/broken.png "Broken title")'
const CONTENT = [
  '![First](slides_img/first.png)',
  BEFORE,
  BROKEN,
  AFTER,
  '![Pending](slides_img/pending.png "Loading")',
  'Formula $x^2$ and <span data-citation="" data-hash="abc" data-page="2" data-label="p.2"></span> cited.',
  ...Array.from({ length: 6 }, (_, i) => [
    ...Array.from({ length: 12 }, (_, j) => `Section ${i}, paragraph ${j} separates the illustrations.`),
    `![Figure ${i}](slides_img/figure_${i}.png "Title ${i}")`,
  ]).flat(),
  DIAGRAM,
  CODE,
  LIST,
  '| Row | Count |\n| --- | --- |\n| Alpha | 111 |\n| Beta | 222 |',
  '- item\n\n  ![In list](slides_img/list.png)',
  'Tail',
  '![Last](slides_img/last.png)',
].join('\n\n')

const images = (text) => text.match(/!\[[^\]]*\]\([^)]*\)/g) ?? []

async function clipboardText(page, action, label) {
  await page.evaluate(() => navigator.clipboard.writeText('EMPTY'))
  await action()
  let text
  await expect
    .poll(async () => {
      text = await page.evaluate(() => navigator.clipboard.readText())
      return text
    }, label)
    .not.toBe('EMPTY')
  return text
}

async function textBox(locator) {
  await stableBox(locator)
  return locator.evaluate((element) => {
    const range = document.createRange()
    range.selectNodeContents(element)
    const { left, right, top, height } = range.getBoundingClientRect()
    return { left, right, y: top + height / 2 }
  })
}

async function dragText(page, root, toolbar, from, to) {
  const before = root.getByText(from, { exact: true })
  const after = root.getByText(to, { exact: true })
  await before.click()
  await expect(toolbar, 'A single click clears the previous selection').toBeHidden()
  // The click may scroll its target to the window edge to reach past the toolbar.
  await before.evaluate((element) => element.scrollIntoView({ block: 'center' }))
  const start = await textBox(before)
  const end = await textBox(after)
  await page.mouse.move(start.left + 1, start.y)
  await page.mouse.down()
  await page.mouse.move(end.right - 1, end.y, { steps: 12 })
  await page.mouse.up()
  await expect(toolbar, `Dragging from "${from}" to "${to}" opens the selection toolbar`).toBeVisible()
}

export default async function copyImages({ page, context, note, api, open, openReading, baseURL, readingBaseURL }) {
  for (const origin of [baseURL, readingBaseURL]) {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
  }
  note.content = CONTENT
  const base = `/api/html_notes/task/${note.taskId}/file/`
  const onClipboard = (text, origin = '') => text.replaceAll('](slides_img/', `](${origin}${base}slides_img/`)
  const checkCopy = (text, label, origin) => {
    assert.deepEqual(images(text), images(onClipboard(CONTENT, origin)), label + ' keeps every image in order')
    assert.ok(text.includes('$x^2$'), label + ' keeps the formula')
    assert.ok(text.includes(DIAGRAM), label + ' keeps the Mermaid source, copied tail: ' + text.slice(-280))
    assert.ok(text.includes(CODE), label + ' keeps the plain code fence free of styling classes')
    assert.doesNotMatch(text, /Failed to load image/, label + ' omits the failure hint')
  }

  let release
  const pending = new Promise((resolve) => {
    release = resolve
  })
  let requested = false
  api(async ({ path }) => {
    if (path === base + 'slides_img/all_pages.json') {
      return { json: { first: { brief_summary: FIRST_SUMMARY }, broken: { brief_summary: BROKEN_SUMMARY } } }
    }
    if (!path.startsWith(base + 'slides_img/') || !path.endsWith('.png')) return
    if (path.endsWith('/broken.png')) return { status: 404, body: '' }
    if (path.endsWith('/pending.png')) {
      requested = true
      await pending
    }
    return { contentType: 'image/svg+xml', body: SVG }
  })

  const editor = page.locator('.tiptap')
  const toolbar = page.getByRole('toolbar', { name: 'Selection toolbar' })
  const selectAll = async () => {
    await editor.getByText(BEFORE, { exact: true }).click()
    await page.keyboard.press('ControlOrMeta+a')
  }
  const copy = () => page.keyboard.press('ControlOrMeta+c')
  try {
    await open(page, 'chat')
    await expect(editor.getByRole('alert'), 'The 404 image failed').toContainText('Failed to load image')
    await expect(editor.getByRole('img', { name: 'Mermaid diagram' }), 'Editor renders the diagram').toBeVisible()
    await expect.poll(() => requested, 'The pending image is loading').toBe(true)
    await selectAll()
    const copied = await clipboardText(page, copy, 'Editor copy')
    await expect(editor.locator('[data-image-alt="Figure 3"]'), 'Offscreen image is a placeholder').toBeAttached()
    await expect(editor.locator('img[alt="Figure 3"]'), 'Offscreen image has yet to render').toHaveCount(0)
    checkCopy(copied, 'Editor copy')
    assert.ok(copied.includes('p.2'), 'Editor copy keeps the citation')
    assert.ok(copied.includes(`[Image: ${FIRST_SUMMARY}]`), 'Editor copy includes the first slide summary')

    await dragText(page, editor, toolbar, BEFORE, AFTER)
    const partial = await clipboardText(
      page,
      () => toolbar.getByRole('button', { name: 'Copy', exact: true }).click(),
      'Toolbar copy',
    )
    assert.deepEqual(images(partial), [onClipboard(BROKEN)], 'Toolbar copies exactly the selected image')
    assert.ok(partial.includes(`[Image: ${BROKEN_SUMMARY}]`), 'Toolbar copy includes the selected image summary')
    await editor.getByText('Tail', { exact: true }).click()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End')
    await page.keyboard.press('Enter')
    await page.keyboard.press('ControlOrMeta+v')
    await expect
      .poll(() => images(note.content), 'Toolbar paste saves the new image with its relative path and title')
      .toEqual([...images(CONTENT), BROKEN])
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(() => images(note.content), 'Undo saves the original images').toEqual(images(CONTENT))

    await dragText(page, editor, toolbar, BEFORE, AFTER)
    const chat = page.getByRole('region', { name: 'Chat' })
    const quote = chat.locator('[data-quoted-context-popup]')
    await expect(quote, 'The selection opens the quote popup').toBeVisible()
    await expect(quote, 'Chat quote spans the image').toContainText(/Before the figure\.[\s\S]*After the figure\./)
    await expect(quote.locator('img[alt="Broken"]'), 'Chat keeps the image address').toHaveAttribute(
      'src',
      base + 'slides_img/broken.png',
    )
    await toolbar.getByRole('button', { name: 'Add to Chat' }).click()
    const contextText = chat.getByRole('textbox', { name: 'Context added' })
    await expect
      .poll(() => contextText.inputValue(), 'Added Chat quote includes the selected image summary')
      .toContain(`[Image: ${BROKEN_SUMMARY}]`)
    await expect(quote, 'Adding to Chat closes the quote popup').toBeHidden()

    await selectAll()
    const cut = await clipboardText(page, () => page.keyboard.press('ControlOrMeta+x'), 'Editor cut')
    assert.equal(cut, copied, 'Cut and copy write identical Markdown')
    await expect.poll(() => note.writes.at(-1), 'Cut saves the empty note').toMatchObject({ status: 200, content: '' })
    const writes = note.writes.length
    await page.keyboard.press('ControlOrMeta+v')
    await expect.poll(() => note.writes[writes]?.status, 'Paste saves the note').toBe(200)
    assert.deepEqual(images(note.content), images(CONTENT), 'Paste restores relative image paths in order')
  } finally {
    release()
  }

  await openReading(page)
  const body = page.locator('.markdown-renderer:not([data-note-overlay] *)')
  await expect(body.getByRole('alert'), 'Reading view shows the failed image').toContainText('Failed to load image')
  await expect(body.getByRole('img', { name: 'Mermaid diagram' }), 'Reading view renders the diagram').toBeVisible()
  await body.evaluate((element) => {
    const range = document.createRange()
    range.selectNodeContents(element)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
  })
  checkCopy(await clipboardText(page, copy, 'Reading copy'), 'Reading copy', readingBaseURL)

  await dragText(page, body, toolbar, 'Apple pie', 'Banana split')
  assert.equal(
    await clipboardText(page, copy, 'Reading list copy'),
    LIST,
    'List items keep their markers and line break',
  )
  await dragText(page, body, toolbar, 'Alpha', '222')
  assert.equal(
    await clipboardText(page, copy, 'Reading table copy'),
    '| Alpha | 111 |\n| --- | --- |\n| Beta | 222 |',
    'Table cells and rows stay separated',
  )
  await dragText(page, body, toolbar, '111', '222')
  assert.equal(
    await clipboardText(page, copy, 'Reading table copy from the second column'),
    '|  | 111 |\n| --- | --- |\n| Beta | 222 |',
    'A blank first cell keeps the selected values in the second column',
  )
}
