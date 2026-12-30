import assert from 'node:assert/strict'
import { chatTurns } from './workbench-chat-turns.mjs'
import { createNote, workbenchResponse } from './workbench-fixture.mjs'
import { expect } from './workbench-wait.mjs'

const button = (root, name) => root.getByRole('button', { name, exact: true })
const text = (page, value) => page.getByRole('region', { name: 'Chat', exact: true }).getByText(value, { exact: true })
const interrupted = 'The server stopped while writing this reply. Retry to continue.'

export default async function chatResume({ page, context, open, reload, api, note, checkpoint }) {
  const other = createNote('chat-other')
  api((input) => {
    if (input.method === 'GET' && input.path === '/api/html_notes/list') {
      return { json: [note, other].flatMap((entry) => workbenchResponse(entry, input).json) }
    }
    if (input.path.includes(other.taskId)) return workbenchResponse(other, input)
  })
  let firstChunk
  let active
  const { submissions, starts, conversations } = chatTurns(api, (turn) => {
    active = turn
    if (turn.body.replace_from) turn.reply(firstChunk + ' on retry.')
    else turn.push({ type: 'text', delta: firstChunk })
  })

  async function send(question, chunk) {
    firstChunk = chunk
    await page.getByPlaceholder('Ask anything...').fill(question)
    await button(page, 'Send message').click()
    await text(page, chunk).waitFor()
    await button(page, 'Stop generating').waitFor()
    assert.equal(active.body.user_message.content, question)
    return active
  }

  async function completed(tab, answer) {
    await text(tab, answer).waitFor()
    await button(tab, 'Send message').waitFor()
    assert.equal(await text(tab, answer).count(), 1)
  }

  async function switchNote({ title, taskId }) {
    await button(page.getByRole('region', { name: 'Notes', exact: true }), title).click()
    await page.waitForURL((url) => url.searchParams.get('note') === taskId)
    await page.locator('.tiptap').getByRole('heading', { name: title, exact: true }).waitFor()
  }

  await open(page, 'chat')
  const refreshed = await send('What survives a refresh?', 'The first paragraph')
  await reload(page)
  await text(page, 'The first paragraph').waitFor()
  await button(page, 'Stop generating').waitFor()
  assert.equal(refreshed.after.filter((cursor) => cursor === 0).length, 2)
  await checkpoint('chat-resume-reloaded')
  refreshed.reply(' survives.')
  await completed(page, 'The first paragraph survives.')
  assert.equal(submissions.length, 1)
  assert.equal(starts.get(refreshed.item.id), 1)

  const switched = await send('Which note owns this reply?', 'The original note')
  await switchNote(other)
  await expect(text(page, 'The original note'), 'The other note has its own chat').toHaveCount(0)
  switched.push({ type: 'text', delta: ' still owns it' })
  await switchNote(note)
  await text(page, 'The original note still owns it').waitFor()
  await button(page, 'Stop generating').waitFor()
  switched.reply('.')
  await completed(page, 'The original note still owns it.')

  const tab = await context.newPage()
  await open(tab, 'chat')
  await completed(tab, 'The original note still owns it.')
  const question = 'Can both tabs read this question?'
  const shared = await send(question, 'Both tabs')
  for (const target of [page, tab]) {
    await text(target, question).waitFor()
    await text(target, 'Both tabs').waitFor()
    await button(target, 'Stop generating').waitFor()
  }
  shared.reply(' receive the same reply.')
  for (const target of [page, tab]) await completed(target, 'Both tabs receive the same reply.')
  await checkpoint('chat-resume-second-tab', tab)
  await tab.close()

  const offline = await send('What arrives after reconnection?', 'The next sentence')
  const path = '/api/agent/turns/' + offline.item.id + '/events'
  // Fulfilled routes bypass offline emulation. Let the browser attempt the next connection itself.
  const failed = page.waitForEvent('requestfailed', (request) => new URL(request.url()).pathname === path)
  await context.setOffline(true)
  try {
    await page.route('**' + path + '*', (route) => route.continue(), { times: 1 })
    const request = await failed
    assert.equal(new URL(request.url()).searchParams.get('after'), '1')
    assert.equal(await page.evaluate(() => navigator.onLine), false)
    await text(page, 'The next sentence').waitFor()
    offline.push({ type: 'text', delta: ' arrived' })
  } finally {
    await context.setOffline(false)
  }
  await text(page, 'The next sentence arrived').waitFor()
  assert.ok(offline.after.includes(1), 'The browser resumes after the first chunk')
  offline.reply(' intact.')
  await completed(page, 'The next sentence arrived intact.')
  assert.equal(offline.after.at(-1), 2)

  async function retry(turn, partial, reason) {
    await text(page, reason).waitFor()
    await text(page, partial).waitFor()
    await checkpoint('chat-resume-' + turn.item.status)
    await button(page, 'Retry').click()
    await completed(page, partial + ' on retry.')
    assert.notEqual(active.item.id, turn.item.id)
    assert.equal(active.body.replace_from, turn.item.id)
    assert.equal(active.body.parent_id, turn.body.user_message.id)
    assert.equal(active.body.user_message, undefined)
    assert.equal(await text(page, turn.body.user_message.content).count(), 1)
    assert.equal(await text(page, reason).count(), 0)
  }

  const stopped = await send('Can we stop this answer?', 'Stopped text returns')
  await button(page, 'Stop generating').click()
  await retry(stopped, 'Stopped text returns', 'Stopped')
  const lost = await send('Can we recover a lost reply?', 'Lost text returns')
  lost.finish('failed', interrupted, true)
  await retry(lost, 'Lost text returns', interrupted)
  await reload(page)
  await completed(page, 'Lost text returns on retry.')
  await text(page, 'Stopped text returns on retry.').waitFor()
  assert.equal(conversations.size, 1)
  const [saved] = conversations.values()
  assert.equal(saved.messages.length, 12)
  assert.equal(submissions.length, 8)
  assert.equal(starts.size, 8)
  for (const { turn_id } of submissions) assert.equal(starts.get(turn_id), 1)
}
