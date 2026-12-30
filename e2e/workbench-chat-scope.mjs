import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { chatTurns } from './workbench-chat-turns.mjs'
import { defaultChatInstruction } from './workbench-fixture.mjs'

const secondNote = {
  taskId: 'smoke-chat-scope-2',
  title: 'Second Note',
  fileName: 'Second Note.md',
  courseId: 'course-physics',
}
const course = {
  id: 'course-physics',
  name: 'Physics',
  sort_order: 0,
  prerequisite_ids: [],
  created_at: '2025-01-01T00:00:00+00:00',
  updated_at: '2025-01-01T00:00:00+00:00',
}
const attachment = {
  id: 'attach-scope-1',
  name: 'graph.png',
  mime_type: 'image/png',
  kind: 'image',
  size: 68,
}
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const customInstruction = 'Be concise and cite every source.'
const question = 'How does entropy change in an isolated system?'
const answer = 'Entropy never decreases in an isolated system.'

const sources = [
  { kind: 'course', id: course.id, label: course.name, course_id: course.id, chunks: 2, truncated: false },
  { kind: 'note', id: 'smoke-chat-scope', label: 'Smoke chat-scope', task_id: 'smoke-chat-scope', chunks: 1, truncated: false },
  {
    kind: 'note',
    id: secondNote.taskId,
    label: secondNote.title,
    task_id: secondNote.taskId,
    course_id: course.id,
    chunks: 1,
    truncated: false,
  },
  { kind: 'attachment', id: attachment.id, label: attachment.name, chunks: 0, truncated: false },
]

const button = (root, name) => root.getByRole('button', { name, exact: true })

/** Reach a control with Tab alone, as a keyboard user would. */
async function tabTo(page, target) {
  for (let step = 0; step < 8; step += 1) {
    await page.keyboard.press('Tab')
    if (await target.evaluate((element) => element === document.activeElement)) return
  }
  assert.fail('Tab does not reach the control')
}

export default async function chatScope({ page, open, reload, api, note, checkpoint }) {
  note.content = `# ${note.title}\n\nSmoke note for scoped chat.`
  const { submissions, conversations } = chatTurns(api, (turn) => {
    turn.push({ type: 'meta', sources, truncated: false })
    turn.reply(answer)
  })
  let uploadBody
  let uploadContentType

  api(({ method, path, request }) => {
    if (method === 'POST' && path === '/api/chat/attachments') {
      const headers = request.headers()
      uploadContentType = headers['content-type'] ?? headers['Content-Type'] ?? ''
      uploadBody = request.postDataBuffer()?.toString('utf8') ?? ''
      return { json: attachment }
    }
    if (method === 'GET' && path === '/api/html_notes/courses/') {
      return { json: [course] }
    }
    if (method === 'GET' && path === '/api/html_notes/list') {
      return {
        json: [
          {
            task_id: note.taskId,
            file_name: note.fileName,
            display_name: note.title,
            note_type: 'markdown',
            size: Buffer.byteLength(note.content),
            mtime: 1735689600,
            folder_id: null,
            course_id: null,
          },
          {
            task_id: secondNote.taskId,
            file_name: secondNote.fileName,
            display_name: secondNote.title,
            note_type: 'markdown',
            size: 32,
            mtime: 1735689600,
            folder_id: null,
            course_id: secondNote.courseId,
          },
        ],
      }
    }
  })

  await open(page, 'chat')
  const sourcesTrigger = page.getByRole('button', { name: /^Sources/ })
  await sourcesTrigger.waitFor()

  // Open the source picker with the mouse, then select one course and two notes with the keyboard.
  await sourcesTrigger.click()
  const sourceDialog = page.getByRole('dialog', { name: 'Chat sources' })
  const courseBox = sourceDialog.getByRole('checkbox', { name: 'Physics', exact: true })
  await courseBox.waitFor()
  await checkpoint('chat-scope-picker')
  await tabTo(page, courseBox)
  await page.keyboard.press('Space')
  const firstNoteBox = sourceDialog.getByRole('checkbox', { name: note.title })
  await tabTo(page, firstNoteBox)
  await page.keyboard.press('Space')
  const secondNoteBox = sourceDialog.getByRole('checkbox', { name: new RegExp(secondNote.title) })
  await tabTo(page, secondNoteBox)
  await page.keyboard.press('Enter')
  const selected = sourceDialog.getByTestId('selected-source')
  await selected.getByText('Physics', { exact: true }).waitFor()
  await selected.getByText(note.title, { exact: true }).waitFor()
  await selected.getByText(secondNote.title, { exact: true }).waitFor()
  assert.equal(await selected.count(), 3)
  await checkpoint('chat-scope-selected')
  await page.keyboard.press('Escape')
  await sourceDialog.waitFor({ state: 'hidden' })
  assert.equal(await sourcesTrigger.evaluate((element) => element === document.activeElement), true)
  assert.equal(await sourcesTrigger.getAttribute('aria-label'), `Sources: Physics, ${note.title}, ${secondNote.title}`)

  // Remove the course tag and add it back from the picker.
  await sourcesTrigger.click()
  await courseBox.waitFor()
  await sourceDialog.getByRole('button', { name: 'Remove Physics', exact: true }).click()
  assert.equal(await sourceDialog.getByTestId('selected-source').count(), 2)
  await courseBox.click()
  assert.equal(await sourceDialog.getByTestId('selected-source').count(), 3)
  await page.keyboard.press('Escape')
  await sourceDialog.waitFor({ state: 'hidden' })

  // Edit the conversation instruction through the chat dialog.
  await page.getByRole('region', { name: 'Chat', exact: true }).getByRole('button', { name: 'More actions', exact: true }).click()
  await page.getByRole('menuitemradio', { name: 'Chat instructions' }).click()
  const instructions = page.getByRole('dialog', { name: 'Chat instructions' })
  const instructionField = instructions.getByRole('textbox', { name: 'Chat instruction' })
  // The field is visible but empty and disabled until the saved instruction arrives.
  await instructions.locator('textarea:enabled').waitFor()
  assert.equal(await instructionField.inputValue(), defaultChatInstruction)
  await instructionField.click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.type(customInstruction)
  await checkpoint('chat-scope-instructions')
  await button(instructions, 'Save').click()
  await instructions.waitFor({ state: 'hidden' })

  // Attach an image through the file chooser opened by the paperclip button.
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Attach files', exact: true }).click(),
  ])
  await chooser.setFiles({ name: attachment.name, mimeType: attachment.mime_type, buffer: png })
  const pending = page.getByTestId('pending-attachment')
  await pending.getByText(attachment.name, { exact: true }).waitFor()
  await checkpoint('chat-scope-attached')

  await page.getByPlaceholder('Ask anything...').click()
  await page.keyboard.type(question)
  await button(page, 'Send message').click()
  await page.getByText(answer, { exact: true }).waitFor()

  assert.ok(uploadContentType.startsWith('multipart/form-data; boundary='), uploadContentType)
  assert.ok(uploadBody.includes('name="file"'), uploadBody)
  assert.ok(uploadBody.includes('filename="graph.png"'), uploadBody)

  assert.equal(submissions.length, 1)
  const [sendBody] = submissions
  assert.equal(sendBody.user_message.content, question)
  assert.equal(sendBody.document_scope, undefined)
  assert.deepEqual([...sendBody.resource_scope.note_ids].sort(), [note.taskId, secondNote.taskId].sort())
  assert.deepEqual(sendBody.resource_scope.course_ids, [course.id])
  assert.equal(sendBody.rag_mode, undefined)
  assert.equal(sendBody.task_id, undefined)
  assert.deepEqual(sendBody.user_message.attachments, [attachment])
  assert.equal(sendBody.custom_instruction, customInstruction)
  assert.equal('persona_id' in sendBody, false)

  const createdTurn = sendBody.create
  assert.equal(createdTurn.note_id, note.taskId)
  assert.deepEqual([...createdTurn.resource_scope.note_ids].sort(), [note.taskId, secondNote.taskId].sort())
  assert.deepEqual(createdTurn.resource_scope.course_ids, [course.id])
  assert.equal(createdTurn.custom_instruction, customInstruction)
  const [saved] = conversations.values()
  const savedUser = saved.messages.find((message) => message.role === 'user')
  const savedAssistant = saved.messages.find((message) => message.role === 'assistant')
  assert.deepEqual(savedUser.attachments, [attachment])
  assert.deepEqual(savedAssistant.sources, sources)

  const sourceRow = page.getByTestId('message-sources')
  await sourceRow.getByText(course.name, { exact: true }).waitFor()
  await sourceRow.getByText(note.title, { exact: true }).waitFor()
  await sourceRow.getByText(secondNote.title, { exact: true }).waitFor()
  await sourceRow.getByText(attachment.name, { exact: true }).waitFor()
  await page.getByTestId('message-attachments').getByText(attachment.name, { exact: true }).waitFor()
  assert.equal(await pending.count(), 0)
  await checkpoint('chat-scope-reply')

  // Reopening the conversation restores its scope tags, attachments and used sources.
  await reload(page)
  await page.getByRole('button', { name: /^Sources:/ }).waitFor()
  await page.getByText(answer, { exact: true }).waitFor()
  assert.equal(
    await page.getByRole('button', { name: /^Sources:/ }).getAttribute('aria-label'),
    `Sources: Physics, ${note.title}, ${secondNote.title}`,
  )
  await page.getByRole('button', { name: /^Sources:/ }).click()
  const restoredDialog = page.getByRole('dialog', { name: 'Chat sources' })
  await restoredDialog.getByTestId('selected-sources').getByText(course.name, { exact: true }).waitFor()
  await restoredDialog.getByTestId('selected-sources').getByText(note.title, { exact: true }).waitFor()
  await restoredDialog.getByTestId('selected-sources').getByText(secondNote.title, { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  for (const { label } of sources) await sourceRow.getByText(label, { exact: true }).waitFor()
  await page.getByTestId('message-attachments').getByText(attachment.name, { exact: true }).waitFor()
  await checkpoint('chat-scope-restored')
}
