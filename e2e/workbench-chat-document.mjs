import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { chatTurns } from './workbench-chat-turns.mjs'

const attachmentText = 'Attachment guidance for the current document. '.repeat(320)
const attachment = {
  id: 'attach-document-1',
  name: 'long-notes.txt',
  mime_type: 'text/plain',
  kind: 'text',
  size: Buffer.byteLength(attachmentText),
}
const question = 'How does the attachment relate to this document?'
const answer = 'The attachment expands on the current document.'

const sources = [{ kind: 'attachment', id: attachment.id, label: attachment.name, chunks: 1, truncated: true }]
const documentStep = { kind: 'tool', id: 'document', tool: 'read_current_document' }
const pageStep = { kind: 'tool', id: 'page', tool: 'get_page_text', pages: [1] }

const button = (root, name) => root.getByRole('button', { name, exact: true })

export default async function chatDocument({ page, open, reload, api, note, checkpoint }) {
  note.content = `# ${note.title}\n\nSmoke note for document-scoped chat with an attachment.`
  let active
  let uploads = 0
  api(({ method, path, request }) => {
    if (method === 'POST' && path === '/api/chat/attachments') {
      uploads++
      const upload = request.postDataBuffer().toString()
      assert.ok(upload.includes('name="file"; filename="' + attachment.name + '"'))
      assert.ok(upload.includes(attachmentText))
      return { json: attachment }
    }
  })
  const { submissions, conversations } = chatTurns(api, (turn) => {
    active = turn
    turn.push({ type: 'meta', sources, truncated: true })
    turn.push({ type: 'step', step: { ...documentStep, status: 'running' } })
  })

  await open(page, 'chat')
  await page.getByPlaceholder('Ask anything...').waitFor()

  // Attach a long text file while the current document scope is active.
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Attach files', exact: true }).click(),
  ])
  await chooser.setFiles({ name: attachment.name, mimeType: attachment.mime_type, buffer: Buffer.from(attachmentText) })
  const pending = page.getByTestId('pending-attachment')
  await pending.getByText(attachment.name, { exact: true }).waitFor()
  await page.getByTestId('attachment-allowance').getByText('9/10 remaining', { exact: true }).waitFor()
  await checkpoint('chat-document-attached')

  await page.getByPlaceholder('Ask anything...').click()
  await page.keyboard.type(question)
  await button(page, 'Send message').click()
  await page.locator('li[data-status="running"]').getByText('Read current document').waitFor()
  assert.equal(uploads, 1)
  assert.equal(submissions.length, 1)
  const [body] = submissions
  assert.equal(body.create.note_id, note.taskId)
  assert.equal(body.create.resource_scope, null)
  assert.equal(body.resource_scope, undefined)
  assert.equal(body.document_scope.kind, 'html_note')
  assert.equal(body.document_scope.task_id, note.taskId)
  assert.equal(body.document_scope.file_name, note.fileName)
  assert.equal(body.user_message.content, question)
  assert.deepEqual(body.user_message.attachments, [attachment])
  active.push({ type: 'step', step: { ...documentStep, status: 'done' } })
  active.push({ type: 'step', step: { ...pageStep, status: 'done' } })
  active.reply(answer)
  await page.getByText(answer, { exact: true }).waitFor()
  const [saved] = conversations.values()
  assert.deepEqual(saved.messages[0].attachments, [attachment])
  assert.equal(saved.messages[1].truncated, true)
  assert.deepEqual(saved.messages[1].sources, sources)

  async function checkSteps() {
    const steps = button(page, 'Steps (2)')
    if ((await steps.getAttribute('aria-expanded')) === 'false') await steps.click()
    const done = page.locator('li[data-status="done"]')
    await done.getByText('Read current document', { exact: true }).waitFor()
    await done.getByText('Read page text', { exact: true }).waitFor()
  }
  await checkSteps()
  await page.getByTestId('message-attachments').getByText(attachment.name, { exact: true }).waitFor()
  const sourceRow = page.getByTestId('message-sources')
  await sourceRow.getByText(attachment.name, { exact: true }).waitFor()
  await sourceRow.getByText('(truncated)', { exact: true }).waitFor()
  await page.getByTestId('message-truncated').getByText('Some source content was truncated.', { exact: true }).waitFor()
  assert.equal(await pending.count(), 0)
  await checkpoint('chat-document-reply')

  // Reopening restores the attachment, its source and the truncation notice.
  await reload(page)
  await page.getByText(answer, { exact: true }).waitFor()
  await page.getByTestId('message-attachments').getByText(attachment.name, { exact: true }).waitFor()
  await checkSteps()
  await sourceRow.getByText(attachment.name, { exact: true }).waitFor()
  await sourceRow.getByText('(truncated)', { exact: true }).waitFor()
  await page.getByTestId('message-truncated').getByText('Some source content was truncated.', { exact: true }).waitFor()
  await checkpoint('chat-document-restored')
}
