import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { chatTurns, turnPath } from './workbench-chat-turns.mjs'
import { workbenchResponse } from './workbench-fixture.mjs'
import {
  PAPER_TASK,
  PAPER_TITLE,
  expectPaper,
  paperFixture,
} from './workbench-paper-fixture.mjs'
import { expect, showPanel } from './workbench-wait.mjs'

const attachment = {
  id: 'attach-early-1',
  name: 'early.png',
  mime_type: 'image/png',
  kind: 'image',
  size: 68,
}
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const answer = (question) => 'Reply to ' + question

function hold() {
  const gate = Promise.withResolvers()
  gate.arrived = new Promise((resolve) => (gate.arrive = resolve))
  return gate
}

async function intercept(gate) {
  gate.arrive()
  return await gate.promise
}

export default async function chatEarlyInput({ page, api, note, checkpoint }) {
  const turnRequests = []
  let listFails = false
  let listGate = null
  let paperListGate = null

  // Record the conversation each turn goes to; chatTurns handles the turn itself.
  api(({ method, path }) => {
    if (method !== 'POST') return
    const match = path.match(turnPath)
    if (match) turnRequests.push(match[1])
  })

  api(async ({ method, path }) => {
    if (method === 'POST' && path === '/api/chat/attachments') return { json: attachment }
    if (method === 'GET' && path === '/api/html_notes/list') {
      if (listFails) return { status: 500, json: { detail: 'notes list failed' } }
      if (listGate) return await intercept(listGate)
    }
    if (method === 'GET' && path === '/api/paper_reader/list' && paperListGate) {
      return await intercept(paperListGate)
    }
  })

  const { submissions, conversations } = chatTurns(api, (turn) => turn.reply(answer(turn.body.user_message.content)))
  paperFixture(api, {})

  const notesList = () => workbenchResponse(note, { method: 'GET', path: '/api/html_notes/list' })
  const paperList = () => ({
    json: [
      {
        task_id: PAPER_TASK,
        file_name: 'paper.md',
        display_name: PAPER_TITLE,
        mtime: 1,
        created_at: '2026-01-01T00:00:00Z',
        course_id: null,
      },
    ],
  })
  function releaseNotesList(gate, response = notesList()) {
    if (listGate === gate) listGate = null
    gate.resolve(response)
  }
  function releasePaperList(gate, response = paperList()) {
    if (paperListGate === gate) paperListGate = null
    gate.resolve(response)
  }
  function expectBelongsTo(body, conversationId, expectedNoteId) {
    if (body.create) {
      assert.equal(body.create.note_id, expectedNoteId, 'A new conversation carries the open document')
      return
    }
    const conversation = conversations.get(conversationId)
    assert.ok(conversation, 'A follow-up reaches an existing conversation')
    assert.equal(conversation.note_id, expectedNoteId, 'The conversation belongs to the open document')
  }

  const chat = page.getByRole('region', { name: 'Chat', exact: true })
  const input = chat.getByPlaceholder('Ask anything...')
  const send = chat.getByRole('button', { name: 'Send message', exact: true })
  const tab = (id) => page.getByRole('navigation', { name: 'Workspace' }).locator(`[data-app-tab="${id}"]`)

  // a. Open with a link, type and attach before the notes list names the document.
  const firstGate = hold()
  listGate = firstGate
  await page.goto(`/html-notes?note=${note.taskId}&panel=chat`)
  await expect(input, 'Chat opens while the note list is pending').toBeVisible()
  const early = 'Draft before the note list returns'
  await input.fill(early)
  const caret = Math.floor(early.length / 2)
  await input.evaluate((element, position) => element.setSelectionRange(position, position), caret)
  assert.equal(await input.evaluate((element) => element.selectionStart), caret)

  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    chat.getByRole('button', { name: 'Attach files', exact: true }).click(),
  ])
  await chooser.setFiles({ name: attachment.name, mimeType: attachment.mime_type, buffer: png })
  const pending = chat.getByTestId('pending-attachment')
  await expect(pending.getByText(attachment.name, { exact: true }), 'Attachment ready while opening').toBeVisible()
  await expect(pending.getByText('Uploading...', { exact: true }), 'Attachment upload finished').toHaveCount(0)
  await input.focus()
  assert.equal(await input.evaluate((element) => element.selectionStart), caret, 'Caret stays in the middle')

  await input.press('Enter')
  const notesNotice = chat.getByRole('status').filter({ hasText: 'notes are still loading' })
  await expect(notesNotice, 'Enter while notes load explains the wait').toBeVisible()
  await expect(input, 'The waiting message keeps the typed text').toHaveValue(early)
  assert.equal(turnRequests.length, 0, 'No turn starts before the note opens')
  await checkpoint('chat-early-input-notes-loading')

  releaseNotesList(firstGate)
  await page.locator('.tiptap').waitFor()
  await expect(notesNotice, 'The waiting message clears once the note opens').toBeHidden()
  await expect(input, 'The typed text survives the note opening').toHaveValue(early)
  await expect(pending.getByText(attachment.name, { exact: true }), 'The attachment survives the note opening').toBeVisible()
  await expect(send, 'Send becomes available once the note opens').toBeEnabled()
  await expect
    .poll(() => input.evaluate((element) => element === document.activeElement), 'Chat input keeps focus')
    .toBe(true)
  await expect
    .poll(() => input.evaluate((element) => element.selectionStart), 'Caret stays where it was set')
    .toBe(caret)

  await input.press('Enter')
  await chat.getByText(answer(early), { exact: true }).waitFor()
  assert.equal(turnRequests.length, 1)
  const first = submissions[0]
  assert.equal(first.user_message.content, early)
  assert.deepEqual(first.user_message.attachments, [attachment])
  assert.equal(first.create.note_id, note.taskId)
  const conversationId = turnRequests[0]
  assert.equal(conversations.get(conversationId).note_id, note.taskId)

  // b. Reload with the list held; the earlier conversation returns and the draft joins it.
  const reloadGate = hold()
  listGate = reloadGate
  await page.reload({ waitUntil: 'commit' })
  await expect(input, 'Chat input is back after reload while the list is pending').toBeVisible()
  await reloadGate.arrived
  const followUp = 'Draft after reload'
  await input.fill(followUp)
  releaseNotesList(reloadGate)
  await page.locator('.tiptap').waitFor()
  await expect(chat.getByText(answer(early), { exact: true }), 'The earlier answer reopens').toBeVisible()
  await expect(input, 'The reload draft stays in the input').toHaveValue(followUp)
  await expect(send, 'Send is available in the reopened conversation').toBeEnabled()
  await input.press('Enter')
  await chat.getByText(answer(followUp), { exact: true }).waitFor()
  assert.equal(turnRequests.length, 2)
  assert.equal(turnRequests[1], conversationId, 'The follow-up goes to the reopened conversation')
  assert.equal(submissions[1].user_message.content, followUp)
  assert.equal(Object.hasOwn(submissions[1], 'create'), false)

  // c. Leave to Settings through the app bar and return to the notes page.
  await page.locator('[data-app-tab="setting"]').click()
  await page.waitForURL((url) => url.pathname === '/setting')
  const returnGate = hold()
  listGate = returnGate
  await tab('html-notes').click()
  await page.waitForURL((url) => url.pathname === '/html-notes')
  const returnedChat = await showPanel(page, 'Chat')
  const returnedInput = returnedChat.getByPlaceholder('Ask anything...')
  await expect(returnedInput, 'Chat is on screen after returning').toBeVisible()
  const returnSource = await Promise.race([
    returnGate.arrived.then(() => 'list'),
    page.locator('.tiptap').waitFor({ state: 'visible' }).then(() => 'body'),
  ])
  const returning = 'Draft after returning from Settings'
  if (returnSource === 'list') {
    await returnedInput.fill(returning)
    releaseNotesList(returnGate)
    await page.locator('.tiptap').waitFor()
    await expect(returnedInput, 'The returning draft survives the list load').toHaveValue(returning)
    await expect(send, 'Send is available on the opened note').toBeEnabled()
  } else {
    // The notes page may keep its loaded list across the app tab switch, so no list request
    // arrives and the note body is already open: typing is sendable at once and goes into that note.
    listGate = null
    await returnedInput.fill(returning)
    await expect(send, 'Send is immediately available on the kept note').toBeEnabled()
  }
  const beforeReturn = turnRequests.length
  await returnedInput.press('Enter')
  await returnedChat.getByText(answer(returning), { exact: true }).waitFor()
  assert.equal(turnRequests.length, beforeReturn + 1)
  expectBelongsTo(submissions.at(-1), turnRequests.at(-1), note.taskId)

  // d. A failed notes list shows the alert in Chat, keeps the draft and recovers from Retry.
  listFails = true
  await page.reload({ waitUntil: 'commit' })
  const alert = chat.getByRole('alert').filter({ hasText: 'Your notes could not be loaded' })
  await expect(alert, 'The list failure is explained in Chat').toBeVisible()
  await expect(alert.getByRole('button', { name: 'Retry', exact: true }), 'Chat offers Retry').toBeVisible()
  const failed = 'Draft while the notes list fails'
  await input.fill(failed)
  await expect(input, 'The draft stays while the list fails').toHaveValue(failed)
  const beforeFailed = turnRequests.length
  await input.press('Enter')
  await expect(input, 'Enter on the failed list keeps the draft').toHaveValue(failed)
  assert.equal(turnRequests.length, beforeFailed, 'Enter on the failed list sends nothing')
  await checkpoint('chat-early-input-notes-failed')
  listFails = false
  await alert.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(alert, 'Retry clears the failure alert').toBeHidden()
  await page.locator('.tiptap').waitFor()
  await expect(input, 'The draft stays through Retry').toHaveValue(failed)
  await expect(send, 'Send is available after Retry').toBeEnabled()
  const beforeRetrySend = turnRequests.length
  await input.press('Enter')
  await chat.getByText(answer(failed), { exact: true }).waitFor()
  assert.equal(turnRequests.length, beforeRetrySend + 1)
  expectBelongsTo(submissions.at(-1), turnRequests.at(-1), note.taskId)

  // e. The paper page starts its own opening surface with the paper list held.
  const paperGate = hold()
  paperListGate = paperGate
  await page.goto('/paper-reader?paper=' + PAPER_TASK)
  const paperChat = await showPanel(page, 'Chat')
  const paperInput = paperChat.getByPlaceholder('Ask anything...')
  await expect(paperInput, 'Paper Chat opens while the paper list is pending').toBeVisible()
  const paperQuestion = 'Draft before the paper list returns'
  await paperInput.fill(paperQuestion)
  const beforePaper = turnRequests.length
  await paperInput.press('Enter')
  const papersNotice = paperChat.getByRole('status').filter({ hasText: 'papers are still loading' })
  await expect(papersNotice, 'Enter while papers load explains the wait').toBeVisible()
  await expect(paperInput, 'The waiting message keeps the paper draft').toHaveValue(paperQuestion)
  assert.equal(turnRequests.length, beforePaper, 'No paper turn starts before the paper opens')
  releasePaperList(paperGate)
  await expectPaper(page, PAPER_TITLE)
  await expect(papersNotice, 'The paper waiting message clears').toBeHidden()
  await expect(paperInput, 'The paper draft survives the list load').toHaveValue(paperQuestion)
  const paperSend = paperChat.getByRole('button', { name: 'Send message', exact: true })
  await expect(paperSend, 'Paper send is available once the paper opens').toBeEnabled()
  await paperInput.press('Enter')
  await paperChat.getByText(answer(paperQuestion), { exact: true }).waitFor()
  assert.equal(turnRequests.length, beforePaper + 1)
  const paperBody = submissions.at(-1)
  assert.equal(paperBody.create.note_id, 'paper/' + PAPER_TASK)
  assert.equal(conversations.get(turnRequests.at(-1)).note_id, 'paper/' + PAPER_TASK)
}
