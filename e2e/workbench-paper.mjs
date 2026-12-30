import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { expect, showPanel, stableBox } from './workbench-wait.mjs'
import {
  FORMULA_BLOCK,
  FORMULA_TEXT,
  LIST_BLOCK,
  PAPER_TASK,
  PAPER_TEXT,
  SPLIT_BLOCKS,
  TABLE_BLOCK,
  TABLE_SOURCE,
  paperFixture,
  retranslationOf,
  translationOf,
} from './workbench-paper-fixture.mjs'

const CELL = 'p1-table1:cell:0:0'

function gate() {
  let release
  const promise = new Promise((resolve) => {
    release = resolve
  })
  return { promise, release }
}

async function until(check, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.fail(message)
}

export function readPaperHeaderControls(statusbar) {
  return statusbar.evaluate((bar) =>
    Array.from(bar.querySelectorAll('button'))
      .filter((button) => !button.closest('[data-measure]') && button.getClientRects().length > 0)
      .map((button) => {
        const box = button.getBoundingClientRect()
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
        return {
          name: button.getAttribute('aria-label') ?? button.textContent,
          left: box.left,
          right: box.right,
          // A disabled control takes no click; its place on screen still counts.
          hit: button.disabled || button.contains(hit),
        }
      }),
  )
}

export default async function paper({ page, api, navigate, checkpoint }) {
  const fixture = paperFixture(api)
  // Every open and reload waits for the paper itself and retries after a host network change.
  const rendered = '.markdown-renderer [data-mineru-block-id="p1-b1"]'
  const openPaper = (target) => navigate(target, () => target.goto('/paper-reader?paper=' + PAPER_TASK), rendered)
  const reloadPaper = () => navigate(page, () => page.reload(), rendered)
  const requested = () => fixture.requests.flatMap((request) => request.ids)

  await openPaper(page)
  const block = (id, target = page) => target.locator(`.markdown-renderer [data-mineru-block-id="${id}"]`)
  const label = (id) => block(id).locator('> .mineru-translate-label')
  const spinner = (id) => block(id).getByRole('status', { name: 'Translating block' })
  const translation = (id) => block(id).locator('.immersive-translate-target-inner')
  const opacity = (locator) => locator.evaluate((element) => getComputedStyle(element).opacity)
  const center = async (locator) => {
    const box = await locator.boundingBox()
    assert.ok(box, 'The element is laid out')
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, box }
  }
  const park = () => page.mouse.move(5, 880)
  const tools = page.getByRole('toolbar', { name: 'Paper tools' })
  const tool = (name) => tools.getByRole('button', { name, exact: true })
  const statusbar = page.getByTestId('paper-reader-markdown-statusbar')
  const translateTool = () => statusbar.getByRole('button', { name: 'Translate', exact: true })
  const translationMenu = () => page.getByRole('menu', { name: 'Translation menu' })
  const openTranslationMenu = async () => {
    if ((await translationMenu().count()) === 0) {
      await statusbar.getByRole('button', { name: 'Translation menu', exact: true }).click()
    }
    await translationMenu().waitFor()
    return translationMenu()
  }
  const translationAction = async (name) => {
    const menu = await openTranslationMenu()
    await menu.getByRole('menuitem', { name, exact: true }).click()
    await translationMenu().waitFor({ state: 'hidden' })
  }
  const translationActionExists = async (name) => {
    const menu = await openTranslationMenu()
    const count = await menu.getByRole('menuitem', { name, exact: true }).count()
    await page.keyboard.press('Escape')
    await translationMenu().waitFor({ state: 'hidden' })
    return count > 0
  }
  const translationActionText = async (name) => {
    const menu = await openTranslationMenu()
    const text = await menu.getByRole('menuitem', { name, exact: true }).innerText()
    await page.keyboard.press('Escape')
    await translationMenu().waitFor({ state: 'hidden' })
    return text
  }
  const translationMenuLabels = async () => {
    const menu = await openTranslationMenu()
    const labels = await menu
      .locator('[role^="menuitem"]')
      .evaluateAll((items) => items.map((item) => (item.getAttribute('aria-label') ?? item.textContent ?? '').trim()))
    await page.keyboard.press('Escape')
    await translationMenu().waitFor({ state: 'hidden' })
    return labels
  }
  const height = async (id) => (await center(block(id))).box.height
  const group = page.getByTestId('paper-contextual-group')
  await until(async () => {
    try {
      return (await statusbar.count()) > 0
    } catch {
      return false
    }
  }, 'Paper title row is mounted')

  // Click-to-translate is the tool a paper opens with.
  await label('p1-b1').waitFor({ state: 'attached' })
  for (const name of ['Highlight', 'Annotate', 'Add to Chat']) await tool(name).waitFor()
  assert.equal(await tool('Select').count(), 0, 'The paper tools no longer include Select')
  await translateTool().waitFor()
  assert.equal(await translateTool().getAttribute('aria-pressed'), 'true')
  const plainHeights = [await height('p1-b1'), await height('p1-b2')]

  // The label shows on hover, stays clickable on the way to it, and names its action under the pointer.
  assert.equal(await opacity(label('p1-b2')), '0')
  const second = await center(block('p1-b2'))
  await page.mouse.move(second.x, second.y)
  await until(async () => (await opacity(label('p1-b2'))) === '1', 'Hovering a paragraph shows its label')
  assert.equal(await label('p1-b2').innerText(), 'Translatable')
  const target = await center(label('p1-b2'))
  await page.mouse.move(target.x, target.y, { steps: 12 }) // diagonal approach
  assert.equal(await label('p1-b2').innerText(), 'Click to translate')
  await checkpoint('click-1-before')

  // Pressing on the text hides labels, so a drag into the next paragraph selects content only.
  const first = await center(block('p1-b1'))
  await page.mouse.move(first.box.x + 40, first.y)
  await page.mouse.down()
  await page.mouse.move(second.box.x + 200, second.y, { steps: 12 })
  await page.mouse.up()
  const selected = await page.evaluate(() => window.getSelection().toString())
  assert.ok(selected.includes('Glycolysis'), 'The drag reaches the second paragraph: ' + selected)
  assert.ok(!/Translatable|Click to translate/.test(selected), 'The selection holds no label text: ' + selected)
  await page.getByTestId('reading-selection-toolbar').waitFor()
  assert.deepEqual(requested(), [], 'A drag in Translate mode sends nothing')
  await page.evaluate(() => window.getSelection().removeAllRanges())
  await park()

  // Moving up from one list item onto the start of the previous one reaches its text, not a label.
  const below = await center(block('p1-b4'))
  await page.mouse.move(below.x, below.y)
  await until(async () => (await opacity(label('p1-b4'))) === '1', 'The lower list item shows its label')
  const firstWord = await block('p1-b3').evaluate((element) => {
    const item = element.querySelector('li') ?? element
    const text = document.createTreeWalker(item, NodeFilter.SHOW_TEXT).nextNode()
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 3)
    const rect = range.getBoundingClientRect()
    return { x: rect.left + 1, y: rect.top + rect.height / 2, bottom: rect.bottom }
  })
  assert.ok((await center(label('p1-b4'))).box.y >= firstWord.bottom - 1, 'The label rests below the previous text')
  await page.mouse.move(firstWord.x, firstWord.y, { steps: 8 })
  await page.mouse.down()
  await page.mouse.move(firstWord.x + 220, firstWord.y, { steps: 8 })
  await page.mouse.up()
  const fromStart = await page.evaluate(() => window.getSelection().toString())
  assert.ok(fromStart.startsWith('The mitochondrion'), 'The drag starts at the first word: ' + fromStart)
  assert.deepEqual(requested(), [])
  await page.evaluate(() => window.getSelection().removeAllRanges())
  await park()

  // A slow answer: the spinner is there before it arrives and repeated clicks send nothing more.
  const slow = gate()
  fixture.hold = slow.promise
  await block('p1-b1').click()
  await spinner('p1-b1').waitFor()
  for (let click = 0; click < 4; click += 1) await block('p1-b1').click()
  await label('p1-b1').click({ force: true }) // aria-disabled: a reader can still click it
  await until(async () => (await label('p1-b1').innerText()) === 'Translating…', 'The label reports progress')
  await checkpoint('click-2-pending')
  assert.deepEqual(requested(), ['p1-b1'])
  assert.equal(await spinner('p1-b1').count(), 1)
  fixture.hold = null
  slow.release()
  await translation('p1-b1').getByText(translationOf('p1-b1')).waitFor()
  await spinner('p1-b1').waitFor({ state: 'detached' })
  assert.equal(await label('p1-b1').count(), 0, 'A translated paragraph has no label')
  await park()
  await checkpoint('click-3-done')

  // Retranslate appears on hover and on keyboard focus only.
  const retranslate = page.getByRole('button', { name: 'Retranslate block p1-b1' })
  await until(async () => (await opacity(retranslate)) === '0', 'Retranslate rests hidden')
  await checkpoint('retranslate-rest')
  await block('p1-b1').hover()
  await until(async () => (await opacity(retranslate)) === '1', 'Hover shows retranslate')
  await checkpoint('retranslate-hover')
  await park()
  fixture.failNext = { status: 502, detail: 'upstream busy' }
  // Tabbing away and back gives the control real keyboard focus.
  await retranslate.focus()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await until(async () => (await opacity(retranslate)) === '1', 'Focus shows retranslate')
  await checkpoint('retranslate-focus')
  await page.keyboard.press('Enter')
  await page.getByRole('alert').filter({ hasText: 'upstream busy' }).waitFor()
  await retranslate.evaluate((element) => element.blur())
  assert.equal(await retranslate.getAttribute('data-failed'), 'true')
  await until(async () => (await opacity(retranslate)) === '1', 'A failed block keeps retranslate on screen')
  await translation('p1-b1').getByText(translationOf('p1-b1')).waitFor()
  await checkpoint('retranslate-failed')
  await retranslate.click()
  await translation('p1-b1').getByText(retranslationOf('p1-b1')).waitFor()

  // Label click, straight approach.
  const list = await center(block('p1-b3'))
  await page.mouse.move(list.x, list.y)
  await until(async () => (await opacity(label('p1-b3'))) === '1', 'The list item shows its label')
  const listLabel = await center(label('p1-b3'))
  await page.mouse.move(listLabel.x, listLabel.y, { steps: 6 })
  await page.mouse.click(listLabel.x, listLabel.y)
  await translation('p1-b3').getByText(translationOf('p1-b3')).waitFor()
  assert.deepEqual(fixture.requests.at(-1), { kind: 'generate', ids: ['p1-b3'] })
  await checkpoint('list-item-translated')

  // A list that is one block: one label, one spinner and one translation after all of its items.
  const whole = block(LIST_BLOCK)
  await whole.hover()
  await until(async () => (await whole.locator('.mineru-translate-label').count()) === 1, 'One label for the list')
  const listed = gate()
  fixture.hold = listed.promise
  await whole.locator('li').first().click()
  await whole.getByRole('status', { name: 'Translating block' }).waitFor()
  assert.equal(await whole.getByRole('status').count(), 1)
  await checkpoint('list-block-pending')
  fixture.hold = null
  listed.release()
  await whole.getByText(translationOf(LIST_BLOCK)).waitFor()
  assert.equal(await page.getByText(translationOf(LIST_BLOCK)).count(), 1)
  assert.deepEqual(fixture.requests.at(-1), { kind: 'generate', ids: [LIST_BLOCK] })
  await park()
  await checkpoint('list-block-translated')

  // Two list blocks: each block holds its two items under one block id with its own label and translation.
  const [splitA, splitB] = SPLIT_BLOCKS
  for (const id of [splitB, splitA]) {
    assert.equal(await block(id).count(), 1, 'The list block carries its block id once')
    assert.equal(await block(id).locator('li').count(), 2, 'Both items of the list sit inside the block')
    await block(id).hover()
    await until(async () => (await opacity(label(id))) === '1', 'The list block shows its label')
    await label(id).click()
    await page.getByText(translationOf(id)).waitFor()
    assert.deepEqual(fixture.requests.at(-1), { kind: 'generate', ids: [id] })
  }
  const gap = await block(splitA).evaluate((item) => {
    const range = document.createRange()
    range.selectNodeContents(item.querySelector('.immersive-translate-target-inner'))
    const items = [...item.querySelectorAll('li p')]
    const content = items.at(-1) ?? item.querySelector('li')
    return range.getBoundingClientRect().top - content.getBoundingClientRect().bottom
  })
  assert.ok(gap < 24, 'The translation follows its item without an empty line: ' + gap)
  await park()
  await checkpoint('split-list-translated')

  // Keyboard: Tab reaches the label and Enter translates; a failure leaves a way to retry.
  fixture.failNext = { status: 502, detail: 'upstream busy' }
  await retranslate.focus()
  for (let step = 0; step < 30; step += 1) {
    await page.keyboard.press('Tab')
    if (await label('p1-b2').evaluate((element) => element === document.activeElement)) break
  }
  assert.equal(await opacity(label('p1-b2')), '1', 'Tab reaches the label and shows it')
  await page.keyboard.press('Enter')
  const retry = block('p1-b2').getByRole('button', { name: 'Translation failed, click to retry' })
  await retry.waitFor()
  await page.getByRole('alert').filter({ hasText: 'upstream busy' }).waitFor()
  assert.equal(await label('p1-b2').count(), 1, 'The label is clickable again')
  await checkpoint('translation-failed')
  await retry.click()
  await translation('p1-b2').getByText(translationOf('p1-b2')).waitFor()
  await retry.waitFor({ state: 'detached' })

  // Touch: a tap translates, and retranslate is reachable without hover. The emulation stays on its own tab.
  const touch = await page.context().newPage()
  const cdp = await page.context().newCDPSession(touch)
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true })
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'hover', value: 'none' }] })
  await openPaper(touch)
  const touchBlock = (id) => touch.locator(`.markdown-renderer [data-mineru-block-id="${id}"]`)
  await touchBlock('p1-b4').locator('> .mineru-translate-label').waitFor({ state: 'attached' })
  const touchRetranslate = touch.getByRole('button', { name: 'Retranslate block p1-b1' })
  await until(async () => (await opacity(touchRetranslate)) === '1', 'Touch screens keep retranslate visible')
  await checkpoint('retranslate-touch', touch)
  await touchBlock('p1-b4').scrollIntoViewIfNeeded()
  const tapped = await center(touchBlock('p1-b4'))
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tapped.x, y: tapped.y }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await touchBlock('p1-b4').getByText(translationOf('p1-b4')).waitFor()
  await touch.close()
  await page.bringToFront()

  // A dragged half sentence is highlighted as it is, and the highlight stays through hide and show.
  await tool('Highlight').click()
  const words = await block('p1-b2').evaluate((element) => {
    const range = document.createRange()
    range.setStart(element.firstChild, 0)
    range.setEnd(element.firstChild, 20)
    const rect = range.getBoundingClientRect()
    return { left: rect.left, right: rect.right, y: rect.top + rect.height / 2 }
  })
  await page.mouse.move(words.left + 1, words.y)
  await page.mouse.down()
  await page.mouse.move(words.right - 1, words.y, { steps: 10 })
  await page.mouse.up()
  await until(() => fixture.workspace.annotations.length > 0, 'The highlight is saved')
  assert.deepEqual(
    fixture.workspace.annotations.map((annotation) => annotation.selectedText),
    [PAPER_TEXT['p1-b2'].slice(0, 20)],
  )
  const highlighted = () =>
    page.evaluate(() => [...(CSS.highlights.get('paper-reader-highlight-yellow') ?? [])].map(String))
  assert.deepEqual(await highlighted(), [PAPER_TEXT['p1-b2'].slice(0, 20)])

  const sent = fixture.requests.length
  await translationAction('Hide translation')
  await translation('p1-b1').waitFor({ state: 'hidden' })
  assert.deepEqual(await highlighted(), [PAPER_TEXT['p1-b2'].slice(0, 20)])
  assert.deepEqual([await height('p1-b1'), await height('p1-b2')], plainHeights, 'Hidden translations take no space')
  await checkpoint('translation-hidden')

  // While translations are hidden, highlighting a paragraph paints its original only.
  const source = PAPER_TEXT['p1-b1']
  const kept = PAPER_TEXT['p1-b2'].slice(0, 20)
  const marked = async () => (await highlighted()).sort().join('|')
  const expectMarked = (texts, message) => until(async () => (await marked()) === [...texts].sort().join('|'), message)
  await block('p1-b1').click()
  await expectMarked([source, kept], 'The hidden paragraph is highlighted')
  await translationAction('Show translation')
  await translation('p1-b1').waitFor({ state: 'visible' })
  assert.equal(await marked(), [source, kept].sort().join('|'), 'The translation stays unpainted')
  await checkpoint('highlight-after-hidden')

  // A highlight on the translation survives erasing the paragraph while that translation is hidden.
  const characters = await translation('p1-b1').evaluate((element) => {
    const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 2)
    const rect = range.getBoundingClientRect()
    return { left: rect.left, right: rect.right, y: rect.top + rect.height / 2 }
  })
  await page.mouse.move(characters.left + 1, characters.y)
  await page.mouse.down()
  await page.mouse.move(characters.right - 1, characters.y, { steps: 6 })
  await page.mouse.up()
  const translated = retranslationOf('p1-b1').slice(0, 2)
  await expectMarked([source, kept, translated], 'The translated characters are highlighted')
  await page.evaluate(() => window.getSelection().removeAllRanges())
  await translationAction('Hide translation')
  await page.getByRole('button', { name: 'Eraser' }).click()
  await block('p1-b1').click()
  await expectMarked([kept, translated], 'Erasing the original keeps the hidden highlight')
  await translationAction('Show translation')
  await translation('p1-b1').waitFor({ state: 'visible' })
  assert.equal(await marked(), [kept, translated].sort().join('|'))
  await block('p1-b1').click({ position: { x: 30, y: 10 } })
  await expectMarked([kept], 'Erasing with translations shown clears the whole paragraph')
  assert.equal(fixture.requests.length, sent, 'Hiding and showing translations calls no model')

  // An untranslated table: the table action shows progress in its cells, then their translations.
  await page.keyboard.press('Escape')
  await expect(translateTool()).toHaveAttribute('aria-pressed', 'false')
  await expect(tools.locator('button[aria-pressed="true"]')).toHaveCount(0)
  await page.locator('.markdown-renderer table td').first().click()
  const cells = gate()
  fixture.hold = cells.promise
  await group.getByRole('button', { name: 'Translate table' }).click()
  const table = page.locator('.markdown-renderer table')
  await table.getByRole('status', { name: 'Translating block' }).first().waitFor()
  await checkpoint('table-pending')
  fixture.hold = null
  cells.release()
  await table.getByText(translationOf(CELL)).waitFor()
  await table.getByRole('status').first().waitFor({ state: 'detached' })
  await translateTool().click()
  await expect(translateTool()).toHaveAttribute('aria-pressed', 'true')

  // Full text: stop halfway, continue with the missing blocks only.
  const rest = gate()
  fixture.translations = {}
  fixture.requests.length = 0
  fixture.hold = (ids) => (ids[0] === 'p1-b1' ? undefined : rest.promise)
  // The first and final saves both contain one annotation. Wait for the two erases in order.
  await expect
    .poll(
      () => fixture.saveRequests.map(({ workspace }) => workspace.annotations.map((item) => item.selectedText).sort()),
      'Each highlight and erase reaches the server before reload',
    )
    .toEqual([[kept], [kept, source].sort(), [kept, source, translated].sort(), [kept, translated].sort(), [kept]])
  assert.equal(new Set(fixture.saveRequests.map(({ groupId }) => groupId)).size, 5)
  assert.ok(fixture.saveRequests.every(({ status, groupId }) => status === 200 && groupId))
  await reloadPaper()
  await label('p1-b1').waitFor({ state: 'attached' })
  await translationAction('Full-text translation')
  await translation('p1-b1').getByText(translationOf('p1-b1')).waitFor()
  await until(() => translationActionExists('Stop translation'), 'Stop translation is offered while running')
  await checkpoint('full-text-running')
  await translationAction('Stop translation')
  await until(() => translationActionExists('Continue translation'), 'Continue translation appears after stopping')
  // Two digits: with one, the 320px header below has room for the remaining controls.
  assert.match(await translationActionText('Continue translation'), /Continue translation\s+1\/10/)
  await checkpoint('full-text-continue')
  // On the narrowest phone every header control stays on screen and takes its own click; font size lives in More actions.
  const fontSize = statusbar.getByRole('button', { name: 'Font size', exact: true })
  await page.setViewportSize({ width: 320, height: 900 })
  await statusbar.getByRole('button', { name: 'Open panels' }).waitFor()
  await statusbar.getByRole('button', { name: 'More actions' }).waitFor()
  // The header measures itself again after the resize; read it once two reads in a row agree.
  let controls
  await until(async () => {
    const previous = JSON.stringify(controls)
    controls = await readPaperHeaderControls(statusbar)
    return JSON.stringify(controls) === previous && (await fontSize.count()) === 0
  }, 'At 320px font size is folded into More actions')
  const names = controls.map((control) => control.name)
  for (const name of ['Open panels', 'Open Chat', 'Translate', 'Translation menu', 'More actions']) {
    assert.ok(names.includes(name), `320px shows ${name}: ${names.join()}`)
  }
  const blocked = controls.filter((control) => !control.hit || control.left < 0 || control.right > 320)
  assert.deepEqual(blocked, [], 'At 320px every header control takes its own click')
  await checkpoint('header-320')
  // The narrowest header keeps font size and width in its menu.
  await statusbar.getByRole('button', { name: 'More actions' }).click()
  for (const name of ['Increase font size', 'Decrease font size']) await page.getByRole('menuitem', { name }).waitFor()
  await page.getByRole('menuitemradio', { name: 'Use full-width markdown layout' }).waitFor()
  await checkpoint('header-320-menu')
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 1440, height: 900 })
  fixture.hold = null
  rest.release()
  await page.waitForTimeout(300)
  // The stopped calls never reached the reader; the saved store holds the finished block only.
  fixture.translations = { 'p1-b1': translationOf('p1-b1') }
  fixture.requests.length = 0
  await translationAction('Continue translation')
  await until(async () => !(await translationActionExists('Continue translation')), 'Continue translation leaves the menu')
  await until(async () => {
    const labels = await translationMenuLabels()
    return (
      labels.filter((name) => name === 'Hide translation').length === 1 &&
      !labels.includes('Full-text translation')
    )
  }, 'Finished full text shows one Hide translation and no Full-text translation in the translation menu')
  assert.ok(!requested().includes('p1-b1'), 'Continue leaves the translated block alone')
  assert.ok(requested().includes('p1-b2') && requested().includes(CELL), requested().join())
  await checkpoint('full-text-done')

  // Figure group.
  await page.locator('.markdown-renderer figure img, .markdown-renderer img').first().click()
  const preview = page.getByRole('dialog', { name: 'Image preview' })
  await preview.waitFor()
  await preview.getByRole('button', { name: 'Close image preview' }).click()
  await group.waitFor()
  assert.equal(await group.getAttribute('data-contextual-kind'), 'figure')
  await checkpoint('contextual-figure')
  await group.getByRole('button', { name: 'Zoom in' }).click()
  await preview.waitFor()
  await preview.getByRole('button', { name: 'Close image preview' }).click()
  await group.getByRole('button', { name: 'Add to board' }).click()
  await until(() => fixture.workspace.board.length === 1, 'The figure is on the board')
  // Pinning rebuilds the rendered blocks; the highlight and the selected outline follow them.
  assert.deepEqual(await highlighted(), [PAPER_TEXT['p1-b2'].slice(0, 20)])
  await until(
    async () => (await page.locator('.markdown-renderer .reading-contextual-selected').count()) === 1,
    'The pinned figure keeps its selected outline',
  )
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await group.getByRole('button', { name: 'Copy image' }).click()
  await until(
    () => page.evaluate(async () => (await navigator.clipboard.read())[0]?.types.includes('image/png')),
    'The figure is on the clipboard',
  )
  assert.equal(await page.getByRole('alert').count(), 0, 'Copying the figure raises no error')
  await group.getByRole('button', { name: 'Explain this image' }).click()
  await page.getByText('Figure 1: Energy pathway').last().waitFor()

  // Table group.
  await page.locator('.markdown-renderer table td').first().click()
  await until(async () => (await group.getAttribute('data-contextual-kind')) === 'table', 'The table group shows')
  await checkpoint('contextual-table')
  const download = page.waitForEvent('download')
  await group.getByRole('button', { name: 'Export CSV' }).click()
  const csv = await readFile(await (await download).path(), 'utf8')
  assert.ok(csv.includes('Pathway stage') && csv.includes('Glycolysis in the cytoplasm'), csv)
  await group.getByRole('button', { name: 'Explain' }).click()
  // The cells are translated by now, so the table action has nothing left to send.
  fixture.requests.length = 0
  await group.getByRole('button', { name: 'Translate table' }).click()
  assert.deepEqual(requested(), [])

  // Character boundaries in a paragraph's original text or in its translation.
  const boundary = (id, offset, translated = false) =>
    block(id).evaluate(
      (element, [at, inTranslation]) => {
        const host = inTranslation ? element.querySelector('.immersive-translate-target-inner') : element
        const text = document.createTreeWalker(host, NodeFilter.SHOW_TEXT).nextNode()
        const range = document.createRange()
        range.setStart(text, Math.max(at - 1, 0))
        range.setEnd(text, Math.max(at, 1))
        const rect = range.getBoundingClientRect()
        return { x: at === 0 ? rect.left + 1 : rect.right - 1, y: rect.top + rect.height / 2 }
      },
      [offset, translated],
    )
  const drag = async (from, to) => {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 10 })
    await page.mouse.up()
  }
  const noteBox = page.getByRole('textbox', { name: 'Selection note' })
  const popover = page.getByTestId('paper-reader-selection-note-popover')
  const saveNote = async (text, button = 'Save') => {
    await noteBox.fill(text)
    await popover.getByRole('button', { name: button }).click()
    await noteBox.waitFor({ state: 'detached' })
  }
  const records = () =>
    fixture.workspace.annotations.map(({ selectedText, noteText, color }) => ({ selectedText, noteText, color }))
  const reload = async (workspace, translations) => {
    fixture.workspace = workspace
    fixture.translations = translations
    fixture.version += 1
    await reloadPaper()
    await block('p1-b1').waitFor()
  }
  const plain = { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } }

  // A rejected passage shows its reason beside it while the other passages finish; retrying it succeeds.
  await reload(plain, {})
  fixture.requests.length = 0
  fixture.generateFailures = { 'p1-b3': 'Translation model refused to translate' }
  await translationAction('Full-text translation')
  const rejected = block('p1-b3')
  await rejected.getByRole('button', { name: 'Translation failed, click to retry' }).waitFor()
  await rejected.getByText(/Translation model refused to translate|模型拒绝翻译/).waitFor()
  await until(() => translationActionExists('Continue translation'), 'Continue translation is offered after a partial failure')
  await page.getByRole('alert').filter({ hasText: /Some passages could not be translated|段未能翻译/ }).waitFor()
  const translatedOthers = requested().filter((id) => id !== 'p1-b3')
  assert.ok(translatedOthers.length > 1, 'The other passages were sent: ' + translatedOthers.join())
  for (const id of translatedOthers) {
    assert.equal(fixture.translations[id], translationOf(id), `The other passage ${id} is translated`)
  }
  await checkpoint('partial-failure')
  delete fixture.generateFailures['p1-b3']
  await rejected.getByRole('button', { name: 'Translation failed, click to retry' }).click()
  await translation('p1-b3').getByText(translationOf('p1-b3')).waitFor()
  await rejected.getByRole('button', { name: 'Translation failed, click to retry' }).waitFor({ state: 'detached' })

  // A note on a dragged passage survives a highlight across paragraphs, and a longer drag from the same
  // start opens a new note.
  await reload(plain, { 'p1-b1': translationOf('p1-b1'), 'p1-b2': translationOf('p1-b2') })
  await translation('p1-b2').waitFor({ state: 'visible' })
  const source1 = PAPER_TEXT['p1-b1']
  const shortQuote = source1 + translationOf('p1-b1').slice(0, 2)
  const dragInto = async (offset) => drag(await boundary('p1-b1', 0), await boundary('p1-b1', offset, true))
  await tool('Annotate').click()
  await dragInto(2)
  await saveNote('short note')
  await translationAction('Hide translation')
  await tool('Highlight').click()
  await drag(await boundary('p1-b1', 0), await boundary('p1-b2', 10))
  await until(() => records().length === 3, 'The highlight is split around the hidden translation')
  assert.deepEqual(records()[0], { selectedText: shortQuote, noteText: 'short note', color: undefined })
  await translationAction('Show translation')
  await translation('p1-b1').waitFor({ state: 'visible' })
  await reloadPaper()
  await translation('p1-b1').waitFor({ state: 'visible' })
  await tool('Annotate').click()
  await dragInto(5)
  assert.equal(await noteBox.inputValue(), '', 'A longer passage starts a new note')
  await popover.getByRole('button', { name: 'Close selection note' }).click()
  await dragInto(2)
  assert.equal(await noteBox.inputValue(), 'short note')
  await checkpoint('dragged-notes')

  await reload({ ...plain, notes: { 'p1-b2': 'Seed' } }, {})
  await paperUndo({ page, fixture, checkpoint, block, tool, boundary, drag, openPaper, reloadPaper })

  await anchoredHighlights({
    ...{ page, fixture, checkpoint, block, tool },
    ...{ drag, saveNote, reloadPaper, reload: (translations) => reload(plain, translations) },
  })
}

async function paperUndo({ page, fixture, checkpoint, block, tool, boundary, drag, openPaper, reloadPaper }) {
  const paper = fixture.papers[PAPER_TASK]
  const shortcut = process.platform === 'darwin' ? 'Meta+z' : 'Control+z'
  const toast = page.locator('[aria-live="polite"]')
  const button = (name) => toast.getByRole('button', { name, exact: true })
  const clickUndo = () => button('Undo').click()
  const note = block('p1-b2').getByRole('textbox', { name: 'Edit block note' })
  const mark = (id, target = page) => block(id, target).click({ position: { x: 30, y: 10 } })
  const highlight = async () => {
    await tool('Highlight').click()
    await expect(tool('Highlight')).toHaveAttribute('aria-pressed', 'true')
  }
  const first = PAPER_TEXT['p1-b1']
  const second = PAPER_TEXT['p1-b2']
  const pair = [first, second]
  const check = async (label, yellow, { green = [], pending = false, target = page } = {}) => {
    const expected = [...yellow.map((text) => ['yellow', text]), ...green.map((text) => ['green', text])].sort()
    const painted = () =>
      target.evaluate(() => {
        const result = []
        for (const [name, ranges] of CSS.highlights) {
          if (!name.startsWith('paper-reader-highlight-')) continue
          for (const range of ranges) result.push([name.slice('paper-reader-highlight-'.length), String(range)])
        }
        return result.sort()
      })
    await expect.poll(painted, label + ' painted ranges').toEqual(expected)
    if (!pending) {
      await expect
        .poll(
          () => paper.workspace.annotations.map(({ color, selectedText }) => [color, selectedText]).sort(),
          label + ' stored highlights',
        )
        .toEqual(expected)
    }
    await checkpoint('paper-undo-' + label, target)
  }
  const undo = async (action, { status = 200, undone = true, edit } = {}) => {
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/lens-workspace/undo')),
      action(),
    ])
    assert.equal(response.status(), status)
    const groupId = (edit ?? fixture.saveRequests.at(-1)).groupId
    assert.ok(groupId)
    assert.deepEqual(response.request().postDataJSON(), { undo_group_id: groupId, paper_created_at: paper.createdAt })
    if (status === 200) assert.equal((await response.json()).undone, undone)
  }

  await expect(note).toHaveValue('Seed')
  await highlight()
  await mark('p1-b1')
  await button('Undo').waitFor()
  await check('01-added', [first])
  await undo(clickUndo)
  await check('02-toast', [])

  // Keep the debounce pending even while a recording captures the newly painted range.
  const start = Date.now()
  await page.clock.install({ time: start })
  await page.clock.pauseAt(start + 5000)
  const saves = fixture.saveRequests.length
  await mark('p1-b2')
  await check('03-pending', [second], { pending: true })
  assert.equal(fixture.saveRequests.length, saves)
  await undo(() => page.keyboard.press(shortcut))
  await page.clock.resume()
  assert.equal(fixture.saveRequests.length, saves + 1)
  assert.equal(fixture.saveRequests.at(-1).workspace.annotations[0].selectedText, second)
  await check('04-shortcut', [])

  await mark('p1-b1')
  await mark('p1-b2')
  await check('06-pair', pair)
  const original = structuredClone(paper.workspace.annotations)
  const count = fixture.saveRequests.length
  const eraser = page.getByTestId('highlight-eraser')
  await eraser.click()
  await expect(eraser).toHaveAttribute('aria-pressed', 'true')
  await stableBox(block('p1-b2'))
  await drag(await boundary('p1-b1', 0), await boundary('p1-b2', second.length))
  await toast.getByText('Highlight removed', { exact: true }).waitFor()
  await check('07-erased', [])
  await undo(clickUndo)
  await check('08-restored', pair)
  assert.equal(fixture.saveRequests.length, count + 1, 'A single drag erases both highlights in one save')
  assert.deepEqual(paper.workspace.annotations, original, 'Both original ids and positions return')

  await page.getByRole('button', { name: 'Yellow highlight', exact: true }).click()
  await expect(eraser).toHaveAttribute('aria-pressed', 'false')
  const fourth = PAPER_TEXT['p1-b4']
  await mark('p1-b4')
  await check('10-before-note', [...pair, fourth])
  const edit = fixture.saveRequests.at(-1)
  await note.click()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End')
  // One keystroke is a single native undo unit even when the browser splits a typing sequence.
  await page.keyboard.press('s')
  await expect(note).toHaveValue('Seeds')
  await checkpoint('paper-undo-11-typing')
  await page.keyboard.press(shortcut)
  await expect(note).toHaveValue('Seed')
  await expect(note).toBeFocused()
  await check('12-native-undo', [...pair, fourth])
  await page.keyboard.type(' retained')
  await expect(note).toHaveValue('Seed retained')
  await checkpoint('paper-undo-13-note')
  await undo(clickUndo, { edit })
  await expect(note).toHaveValue('Seed retained')
  assert.equal(paper.workspace.notes['p1-b2'], 'Seed retained')
  await check('14-note-kept', pair)

  await mark('p1-b4')
  await check('15-before-conflict', [...pair, fourth])
  const local = fixture.saveRequests.at(-1)
  const originalFourth = local.workspace.annotations.find((item) => item.selectedText === fourth)
  const other = await page.context().newPage()
  await openPaper(other)
  await check('15-other-tab', [...pair, fourth], { target: other })
  await other
    .getByRole('toolbar', { name: 'Paper tools' })
    .getByRole('button', { name: 'Highlight', exact: true })
    .click()
  await other.getByRole('button', { name: 'Green highlight', exact: true }).click()
  await mark('p1-b4', other)
  await check('15-redrawn', pair, { green: [fourth], target: other })
  const redrawn = paper.workspace.annotations.find((item) => item.selectedText === fourth)
  assert.notEqual(redrawn.id, originalFourth.id)
  assert.deepEqual(redrawn.anchor, originalFourth.anchor)
  const newer = paper.version
  await other.close()
  await page.bringToFront()
  await undo(() => page.keyboard.press(shortcut), { edit: local, undone: false })
  await toast.getByText('Newer highlight changes kept', { exact: true }).waitFor()
  assert.equal(paper.version, newer)
  await check('16-conflict', pair, { green: [fourth] })

  await mark('p1-b3')
  const third = PAPER_TEXT['p1-b3']
  await check('17-before-failure', [...pair, third], { green: [fourth] })
  const failedEdit = fixture.saveRequests.at(-1)
  const version = paper.version
  paper.undoStatus = 503
  await undo(clickUndo, { status: 503 })
  await button('Retry').waitFor()
  assert.equal(paper.version, version)
  await check('18-retry', [...pair, third], { green: [fourth] })
  paper.undoStatus = null
  await undo(() => button('Retry').click(), { edit: failedEdit })
  await button('Retry').waitFor({ state: 'detached' })
  assert.equal(paper.version, version + 1)
  await check('19-retried', pair, { green: [fourth] })
  await reloadPaper()
  await expect(note).toHaveValue('Seed retained')
  await check('20-reloaded', pair, { green: [fourth] })

  // A workspace near 2 MB refuses a highlight before sending it.
  const nearLimit = Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [index === 1 ? 'p1-b2' : `n${index}`, 'a'.repeat(19_987)]),
  )
  paper.workspace = { notes: nearLimit, annotations: [], board: [], handoff: { tags: [], remarks: '' } }
  paper.version += 1
  await reloadPaper()
  await expect(note).toHaveValue('a'.repeat(19_987))
  await highlight()
  const beforeRefusal = fixture.saveRequests.length
  await mark('p1-b1')
  const sizeAlert = page
    .getByRole('alert')
    .filter({ hasText: "This paper's notes and highlights are over the size limit." })
  await sizeAlert.waitFor()
  assert.equal(await toast.getByText('Highlight added').count(), 0, 'No highlight is announced')
  assert.equal(fixture.saveRequests.length, beforeRefusal, 'No PUT is sent for a refused highlight')
  await checkpoint('paper-undo-21-size-limit')
}

/** Highlights keep their words through reloads, and say so when a new parse result moved them. */
async function anchoredHighlights({
  page,
  fixture,
  checkpoint,
  block,
  tool,
  drag,
  saveNote,
  reload,
  reloadPaper,
}) {
  const compact = (text) => text.replace(/\s+/g, '')
  /** Every painted range: its text apart from translations and controls, and its first rectangle in the paper. */
  const painted = () =>
    page.evaluate(() => {
      const origin = document.querySelector('.markdown-renderer').getBoundingClientRect()
      return [...(CSS.highlights.get('paper-reader-highlight-yellow') ?? [])].map((range) => {
        const content = range.cloneContents()
        content
          .querySelectorAll('[data-mineru-translation-id], [data-mineru-transient], button')
          .forEach((element) => element.remove())
        // KaTeX renders a formula twice; its annotation holds the TeX once.
        content
          .querySelectorAll('.katex')
          .forEach((formula) => formula.replaceWith(formula.querySelector('annotation').textContent))
        const [rect] = range.getClientRects()
        return {
          text: content.textContent.replace(/\s+/g, ''),
          rect: [rect.left - origin.left, rect.top - origin.top, rect.width, rect.height],
        }
      })
    })
  const expectPainted = async (texts, message) => {
    const expected = texts.map(compact).sort()
    let actual
    await until(async () => {
      actual = (await painted()).map(({ text }) => text).sort()
      return JSON.stringify(actual) === JSON.stringify(expected)
    }, message).catch((error) => {
      error.message += ': ' + JSON.stringify({ actual, expected })
      throw error
    })
  }
  const rectOf = async (text) => (await painted()).find((highlight) => highlight.text === compact(text)).rect
  const expectRect = async (text, expected, message) => {
    let actual
    await until(async () => {
      actual = await rectOf(text)
      return actual.every((value, index) => Math.abs(value - expected[index]) <= 1)
    }, message).catch((error) => {
      error.message += ': ' + JSON.stringify({ actual, expected })
      throw error
    })
  }
  /** The saved anchor of the passage from `start` to `end`, each given as [block id, block source, offset]. */
  const anchorOf = (start, end) => ({
    start: { blockId: start[0], part: 'source', offset: start[2], text: start[1].slice(start[2], start[2] + 24) },
    end: { blockId: end[0], part: 'source', offset: end[2], text: end[1].slice(Math.max(end[2] - 24, 0), end[2]) },
  })
  /** The left or right edge of a word that one rendered text node outside formulas holds. */
  const wordEdge = (locator, word, side) =>
    locator.evaluate(
      (element, [wanted, edge]) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
        while (walker.nextNode()) {
          const text = walker.currentNode
          const at = text.data.indexOf(wanted)
          if (at < 0 || text.parentElement.closest('.katex')) continue
          const range = document.createRange()
          range.setStart(text, at)
          range.setEnd(text, at + wanted.length)
          const rect = range.getBoundingClientRect()
          return { x: edge === 'start' ? rect.left + 1 : rect.right - 1, y: rect.top + rect.height / 2 }
        }
        throw new Error('Not rendered: ' + wanted)
      },
      [word, side],
    )
  const saved = () => fixture.workspace.annotations

  // A drag from the middle of one paragraph to the middle of the next is saved by block and character.
  await reload({})
  const [source1, source2] = [PAPER_TEXT['p1-b1'], PAPER_TEXT['p1-b2']]
  const from = source1.indexOf('releases')
  const to = source2.indexOf(' before')
  const across = source1.slice(from) + source2.slice(0, to)
  const dragAcross = async () => {
    await block('p1-b2').scrollIntoViewIfNeeded()
    await drag(await wordEdge(block('p1-b1'), 'releases', 'start'), await wordEdge(block('p1-b2'), 'cytoplasm', 'end'))
  }
  await tool('Highlight').click()
  await dragAcross()
  await until(() => saved().length === 1, 'The highlight across paragraphs is saved')
  const acrossAnchor = anchorOf(['p1-b1', source1, from], ['p1-b2', source2, to])
  assert.deepEqual(saved()[0].anchor, acrossAnchor)
  await expectPainted([across], 'The dragged words are painted')
  const placed = await rectOf(across)
  await checkpoint('anchor-1-highlighted')

  // A reload paints the same words in the same place.
  await reloadPaper()
  await expectPainted([across], 'The reload keeps the highlighted words')
  await expectRect(across, placed, 'The reload keeps the highlight in place')
  await checkpoint('anchor-2-reloaded')

  // The same passage takes a note on the same record.
  await tool('Annotate').click()
  await dragAcross()
  await saveNote('Across paragraphs')
  await until(() => saved().some(({ noteText }) => noteText === 'Across paragraphs'), 'The note is saved')
  assert.deepEqual(
    saved().map(({ noteText, color }) => [noteText, color]),
    [['Across paragraphs', 'yellow']],
  )
  assert.deepEqual(saved()[0].anchor, acrossAnchor, 'The note leaves the saved position alone')

  // A table cell, and a passage running through a formula.
  await tool('Highlight').click()
  const cell = page.locator('.markdown-renderer table td').first()
  await cell.scrollIntoViewIfNeeded()
  await drag(await wordEdge(cell, 'cytoplasm', 'start'), await wordEdge(cell, 'cytoplasm', 'end'))
  await until(() => saved().length === 2, 'The table highlight is saved')
  const cellAt = TABLE_SOURCE.indexOf('cytoplasm')
  assert.deepEqual(
    saved()[1].anchor,
    anchorOf([TABLE_BLOCK, TABLE_SOURCE, cellAt], [TABLE_BLOCK, TABLE_SOURCE, cellAt + 'cytoplasm'.length]),
  )
  await block(FORMULA_BLOCK).scrollIntoViewIfNeeded()
  await drag(
    await wordEdge(block(FORMULA_BLOCK), 'yields', 'start'),
    await wordEdge(block(FORMULA_BLOCK), 'molecules', 'end'),
  )
  await until(() => saved().length === 3, 'The formula highlight is saved')
  const formulaFrom = FORMULA_TEXT.indexOf('yields')
  const formulaTo = FORMULA_TEXT.indexOf('molecules') + 'molecules'.length
  const formula = FORMULA_TEXT.slice(formulaFrom, formulaTo)
  assert.deepEqual(
    saved()[2].anchor,
    anchorOf([FORMULA_BLOCK, FORMULA_TEXT, formulaFrom], [FORMULA_BLOCK, FORMULA_TEXT, formulaTo]),
  )
  await expectPainted([across, 'cytoplasm', formula], 'The table and formula passages are painted')
  await checkpoint('anchor-5-formula')

  // A parse result with other words at the anchor: the annotation is listed as lost, unpainted, and can be deleted.
  fixture.reparsed = { 'p1-b1': source1.replace('releases', 'frees') }
  // The tab caches the parse result, so the reload stands for a new session.
  await page.evaluate(() => window.sessionStorage.clear())
  await reloadPaper()
  await expectPainted(['cytoplasm', formula], 'Only the passages with unchanged text are painted')
  const notes = await showPanel(page, 'Notes')
  const entries = notes.getByTestId('paper-reader-selection-annotation')
  const lost = entries.filter({ hasText: 'Position lost' })
  const entry = entries.filter({ hasText: 'Across paragraphs' })
  await until(async () => (await lost.count()) === 1, 'The annotation on the changed paragraph is marked')
  assert.equal(await entries.count(), 3, 'Lost annotations stay in the list')
  await entry.getByText('Position lost', { exact: true }).waitFor()
  const quote = await entry.innerText()
  for (const words of [source1.slice(from), source2.slice(0, to)]) assert.ok(quote.includes(words), quote)
  await entry.scrollIntoViewIfNeeded()
  await checkpoint('anchor-8-position-lost')
  assert.equal(saved().length, 3, 'A lost position leaves the saved annotations alone')
  await entry.getByRole('button', { name: /^Delete annotation/ }).click()
  await entry.waitFor({ state: 'detached' })
  await until(() => saved().length === 2, 'The deletion is saved')
  assert.ok(!saved().some(({ noteText }) => noteText === 'Across paragraphs'))
  await checkpoint('anchor-9-deleted')

  // Uploading another parse result says beforehand that annotations stay with the existing paper.
  const files = await showPanel(page, 'Files')
  await files.getByRole('button', { name: 'Upload PDF', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Upload paper' })
  await dialog.waitFor()
  const destination = dialog.getByText('If you upload only a PDF, it will be sent to MinerU for parsing.')
  assert.ok(await destination.isVisible())
  assert.equal(await dialog.getByRole('note').count(), 0)
  await dialog.getByText('Already have a parse result?').click()
  await dialog
    .getByLabel('MinerU JSON file')
    .setInputFiles({ name: 'smoke.json', mimeType: 'application/json', buffer: Buffer.from('{}') })
  assert.ok(await destination.isHidden())
  assert.ok(await dialog.getByText('The parse result will be imported directly from the JSON file.').isVisible())
  const notice = await dialog.getByRole('note').innerText()
  assert.match(notice, /creates a new paper/)
  assert.match(notice, /not carried over/)
  await checkpoint('anchor-10-upload-notice')
}
