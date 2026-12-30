import assert from 'node:assert/strict'

async function percent(handle) {
  const value = Number(await handle.getAttribute('aria-valuenow'))
  assert.ok(Number.isFinite(value), 'The divider reports its share in aria-valuenow')
  return value
}

async function centre(locator) {
  const { x, y, width, height } = await locator.boundingBox()
  return { x: x + width / 2, y: y + height / 2 }
}

/** Press inside `target` and move to `point`, leaving the button down so the caller can inspect mid-drag. */
async function holdTo(page, target, point) {
  const start = await centre(target)
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(point.x, point.y, { steps: 10 })
}

export default async function split({ page, open, reload, checkpoint }) {
  await open(page, 'vibe')
  const icon = (panel) => page.locator(`[data-panel-icon="${panel}"]`)
  const slot = (name) => page.locator(`[data-slot="${name}"]`)
  const region = (name) => page.getByRole('region', { name, exact: true })
  const right = slot('right')
  const left = slot('left')
  const splitDivider = right.locator('[data-split-handle]')

  await icon('chat').click({ modifiers: ['Shift'] })
  await region('Vibe Study').waitFor()
  await region('Chat').waitFor()
  await splitDivider.waitFor()
  assert.equal(await percent(splitDivider), 50)
  await checkpoint('split-created')

  const rightBox = await right.boundingBox()
  const grip = await centre(splitDivider)
  await holdTo(page, splitDivider, { x: grip.x, y: rightBox.y + rightBox.height * 0.62 })
  await checkpoint('split-dragging')
  await page.mouse.up()
  await checkpoint('split-dragged')
  const dragged = await percent(splitDivider)
  assert.ok(dragged > 50, 'Dragging the divider down gives the first panel more room')

  await reload(page)
  await page.locator('.tiptap').waitFor()
  await region('Vibe Study').waitFor()
  await region('Chat').waitFor()
  assert.equal(await percent(splitDivider), dragged)
  await checkpoint('split-reloaded')

  await splitDivider.focus()
  assert.ok(await splitDivider.evaluate((element) => element === document.activeElement))
  await checkpoint('split-keyboard')
  await page.keyboard.press('ArrowUp')
  assert.ok((await percent(splitDivider)) < dragged)
  await page.keyboard.press('ArrowDown')
  assert.equal(await percent(splitDivider), dragged)
  const min = Number(await splitDivider.getAttribute('aria-valuemin'))
  const max = Number(await splitDivider.getAttribute('aria-valuemax'))
  await page.keyboard.press('Home')
  assert.equal(await percent(splitDivider), min)
  await page.keyboard.press('End')
  assert.equal(await percent(splitDivider), max)
  await page.keyboard.press('Enter')
  assert.equal(await percent(splitDivider), 50)

  await region('Notes').waitFor()
  const notes = left.locator('[data-panel="notes"]')
  const notesBox = await notes.boundingBox()
  const chatIcon = await centre(icon('chat'))
  await page.mouse.move(chatIcon.x, chatIcon.y)
  await page.mouse.down()
  // The drag sensor wakes after 6px, so leave the icon before heading for the target half.
  await page.mouse.move(chatIcon.x, chatIcon.y + 24, { steps: 3 })
  await page.mouse.move(notesBox.x + notesBox.width / 2, notesBox.y + notesBox.height * 0.8, { steps: 10 })
  await notes.locator('[data-drop-half="second"]').waitFor()
  await checkpoint('split-drop-preview')
  await page.mouse.up()
  await checkpoint('split-dropped')

  const chat = left.locator('[data-panel="chat"]')
  await chat.waitFor()
  await region('Chat').waitFor()
  await left.locator('[data-split-handle]').waitFor()
  const notesAfter = await notes.boundingBox()
  const chatAfter = await chat.boundingBox()
  assert.ok(chatAfter.y >= notesAfter.y + notesAfter.height - 1, 'Chat stacks under Notes in the left slot')
  assert.equal(await right.locator('[data-panel="chat"]').count(), 0)
  assert.equal(await right.locator('[data-split-handle]').count(), 0)
  await region('Vibe Study').waitFor()

  await reload(page)
  await page.locator('.tiptap').waitFor()
  await region('Notes').waitFor()
  await region('Chat').waitFor()
  await region('Vibe Study').waitFor()
  await left.locator('[data-split-handle]').waitFor()
  const chatReloaded = left.locator('[data-panel="chat"]')
  await chatReloaded.waitFor()
  const notesReloaded = left.locator('[data-panel="notes"]')
  const notesReloadedBox = await notesReloaded.boundingBox()
  const chatReloadedBox = await chatReloaded.boundingBox()
  assert.ok(
    chatReloadedBox.y >= notesReloadedBox.y + notesReloadedBox.height - 1,
    'Chat stays below Notes after a reload',
  )
  await checkpoint('split-dropped-reloaded')
}
