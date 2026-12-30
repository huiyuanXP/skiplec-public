import assert from 'node:assert/strict'
import { chatTurns } from './workbench-chat-turns.mjs'

const original = 'Heat flows slowly.'
const rewritten = 'Heat flows spontaneously.'
const anchor = 'Thermal equilibrium.'
const tail = 'Further reading.'
const question = 'Show an example.'
const answer = 'Ice melts in water [12:30].'

const paragraph = (tab, text) => tab.locator('.tiptap').getByText(text, { exact: true })
const button = (root, name) => root.getByRole('button', { name, exact: true })

async function selectInParagraph(tab, text) {
  const { left, right, y } = await paragraph(tab, text).evaluate((element) => {
    const range = document.createRange()
    range.selectNodeContents(element)
    const rect = range.getBoundingClientRect()
    return { left: rect.left, right: rect.right, y: rect.top + rect.height / 2 }
  })
  await tab.mouse.move(left + 1, y)
  await tab.mouse.down()
  await tab.mouse.move(right - 1, y, { steps: 6 })
  await tab.mouse.up()
  const selected = await tab.evaluate(() => window.getSelection().toString().trim())
  assert.equal(selected, text)
}

async function saveAfter(tab, edit) {
  const [response] = await Promise.all([
    tab.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/note')),
    edit(),
  ])
  assert.equal(response.status(), 200)
  // The save button carries its status line as the hint, so the scenario can read the same text.
  await tab.locator('button[aria-description^="Saved ·"]').waitFor()
}

async function append(tab, text, suffix) {
  await paragraph(tab, text).click()
  await tab.keyboard.press('End')
  await saveAfter(tab, () => tab.keyboard.insertText(suffix))
  await paragraph(tab, text + suffix).waitFor()
}

export default async function chat({ page, context, open, reload, api, note, checkpoint }) {
  const initial = [`# ${note.title}`, original, anchor, tail].join('\n\n')
  note.content = initial
  const { submissions } = chatTurns(api, (turn) => {
    const { user_message: message, rewrite_of, create } = turn.body
    if (submissions.length === 1) assert.equal(create.note_id, note.taskId)
    if (message.content === question) return turn.reply('Ice melts in water *frames-[12:30]*.')
    assert.match(message.content, /Rewrite the selected paragraph/)
    assert.equal(message.quoted_text, rewrite_of)
    if (rewrite_of === original) return turn.reply(rewritten)
    assert.equal(rewrite_of, anchor)
    turn.reply('Thermal balance.')
  })
  await open(page, 'chat')

  const stored = (version, content) => {
    assert.equal(note.version, version)
    assert.equal(note.content, content)
  }
  const dialog = page.getByRole('dialog', { name: 'Review suggested edit' })
  const review = button(page, 'Apply as edit').last()
  const accept = button(dialog, 'Accept')
  const rewrite = button(page, 'Rewrite selected paragraph')
  await selectInParagraph(page, original)
  await rewrite.click()
  await review.click()
  assert.equal(await dialog.locator('del').innerText(), 'slowly')
  assert.equal(await dialog.locator('ins').innerText(), 'spontaneously')
  await checkpoint('chat-review')
  await button(dialog, 'Reject').click()
  await dialog.waitFor({ state: 'hidden' })
  await paragraph(page, original).waitFor()
  stored(1, initial)
  assert.equal(note.writes.length, 0)

  await review.click()
  await accept.click()
  await page.getByText('Edit applied and saved.', { exact: true }).waitFor()
  await paragraph(page, rewritten).waitFor()
  const edited = initial.replace(original, rewritten)
  stored(2, edited)

  await selectInParagraph(page, anchor)
  await rewrite.click()
  await page.getByText('Thermal balance.', { exact: true }).waitFor()
  const suffix = ' See examples.'
  await append(page, anchor, suffix)
  const manual = edited.replace(anchor, anchor + suffix)
  stored(3, manual)
  await review.click()
  assert.equal(await dialog.locator('del').innerText(), 'equilibrium')
  assert.equal(await dialog.locator('ins').innerText(), 'balance')
  await accept.click()
  await dialog.getByRole('alert').filter({ hasText: 'This paragraph changed' }).waitFor()
  assert.ok(await accept.isDisabled())
  await button(dialog, 'Close').click()
  await paragraph(page, anchor + suffix).waitFor()
  stored(3, manual)

  await page.getByPlaceholder('Ask anything...').fill(question)
  await button(page, 'Send message').click()
  const insert = button(page, 'Insert into note').last()
  await page.getByText('Ice melts in water').waitFor()
  await selectInParagraph(page, anchor + suffix)
  await insert.click()
  const success = page.getByText('Inserted into the note and saved.', { exact: true })
  await success.waitFor()
  const block = `<details data-chat-insert open>\n<summary>From Chat</summary>\n\n${answer}\n\n</details>`
  const inserted = manual.replace(tail, `${block}\n\n${tail}`)
  stored(4, inserted)
  const details = page.locator('.tiptap details[data-chat-insert]')
  await details.getByText(answer, { exact: true }).waitFor()
  await saveAfter(page, () => details.locator('summary').click())
  const folded = inserted.replace('data-chat-insert open', 'data-chat-insert')
  stored(5, folded)
  await reload(page)
  await details.locator('summary').filter({ hasText: 'From Chat' }).waitFor()
  assert.equal(await details.getAttribute('open'), null)
  assert.equal(await details.locator('p').textContent(), answer)
  await checkpoint('chat-folded')

  const other = await context.newPage()
  await open(other, 'chat')
  const extra = ' Added in another tab.'
  await append(other, tail, extra)
  const server = folded + extra
  stored(6, server)
  await checkpoint('chat-server', other)
  await page.bringToFront()
  await selectInParagraph(page, rewritten)
  await insert.click()
  await page.getByText('The note has a version conflict.', { exact: false }).waitFor()
  await page.getByText('Your copy is based on version 5, and the saved version is now 6. Choose which one to keep.').waitFor()
  stored(6, server)
  const retry = folded.replace(rewritten, `${rewritten}\n\n${block}`)
  assert.deepEqual(note.writes.at(-1), { version: 5, content: retry, status: 409 })
  await checkpoint('chat-conflict')
  await button(page, 'Load the saved version').click()
  await paragraph(page, tail + extra).waitFor()
  assert.equal(await details.count(), 1)
  await paragraph(page, rewritten).click()
  await insert.click()
  await success.waitFor()
  stored(7, retry + extra)
  assert.equal(await details.count(), 2)
  await reload(page)
  await paragraph(page, tail + extra).waitFor()
  assert.equal(await details.count(), 2)
  assert.equal(note.writes.length, 7)
  assert.equal(submissions.length, 3)
  assert.equal(submissions[1].user_message.parent_id, submissions[0].turn_id)
  assert.equal(submissions[2].user_message.parent_id, submissions[1].turn_id)
  await checkpoint('chat-retried')
}
