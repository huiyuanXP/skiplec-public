import assert from 'node:assert/strict'

export default async function toolbar({ page, note, open, checkpoint }) {
  note.content = '# Smoke toolbar\n\nThe median of 1, 3, 20 is 3.\n'
  await open(page)
  await page.locator('.tiptap').waitFor()
  const noteTools = page.getByRole('toolbar', { name: 'Note tools' })
  await noteTools.waitFor()
  const knowledgeTool = noteTools.getByRole('button', { name: 'Knowledge' })
  const pressedTools = () => noteTools.locator('button[aria-pressed="true"]').count()
  assert.equal(await pressedTools(), 0)
  await knowledgeTool.click()
  assert.equal(await knowledgeTool.getAttribute('aria-pressed'), 'true')
  assert.equal(await noteTools.getByRole('button', { name: 'Highlight', exact: true }).getAttribute('aria-pressed'), 'false')
  await checkpoint('toolbar-note-mode')

  const paragraph = page.locator('.tiptap p').filter({ hasText: 'median' }).first()
  const box = await paragraph.boundingBox()
  assert.ok(box, 'The note paragraph is laid out')
  await page.mouse.move(box.x + 4, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + Math.min(box.width - 4, 110), box.y + box.height / 2, { steps: 8 })
  await page.mouse.up()
  const dialog = page.getByRole('dialog', { name: 'Add knowledge point' })
  await dialog.waitFor()
  assert.ok((await dialog.getByLabel('Term').inputValue()).length > 0, 'The selected text becomes the term')
  await checkpoint('toolbar-note-applied')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.keyboard.press('Escape')
  await page.waitForFunction(
    () => document.querySelectorAll('[aria-label="Note tools"] button[data-reading-action][aria-pressed="true"]').length === 0,
  )
}
