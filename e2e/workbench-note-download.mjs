import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import JSZip from 'jszip'
import { PDFDocument } from 'pdf-lib'
import { expect } from './workbench-wait.mjs'

async function downloadedContent(download, format, fileName, expectedPdf) {
  const bytes = await readFile(await download.path())
  if (format === 'markdown') {
    assert.match(download.suggestedFilename(), /\.zip$/)
    const zip = await JSZip.loadAsync(bytes)
    return zip.file(fileName).async('string')
  }
  assert.match(download.suggestedFilename(), /\.html$/)
  const data = bytes.toString().match(/<script id="offline-note-data"[^>]*>([\s\S]*?)<\/script>/)
  assert(data, 'Offline HTML includes the note payload')
  const { content, pdfs } = JSON.parse(data[1])
  if (expectedPdf) {
    assert.equal(pdfs.length, 1)
    assert.deepEqual(Buffer.from(pdfs[0].data, 'base64'), expectedPdf)
  }
  return content
}

export default async function noteDownload({ page, note, api, checkpoint, open }) {
  const task = '/api/html_notes/task/' + note.taskId
  const path = task + '/content'
  let response
  let requests = 0
  api((request) => {
    if (request.method !== 'GET' || request.path !== path) return
    requests++
    return response
  })
  let downloads = 0
  page.on('download', () => downloads++)
  const dialog = page.getByRole('dialog', { name: 'Download note' })
  const confirm = dialog.getByRole('button', { name: 'Download', exact: true })

  async function openDialog() {
    // The usual open() waits for the editor, which needs the body we are holding.
    await Promise.all([
      page.waitForRequest('**' + path),
      page.goto('/html-notes?note=' + note.taskId + '&panel=chat'),
    ])
    await page.getByRole('button', { name: 'Download', exact: true }).click()
  }

  async function checkDownload(format, start, expected = note.content, expectedPdf) {
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), start()])
    assert.equal(await downloadedContent(download, format, note.fileName, expectedPdf), expected)
    assert.equal(downloads, 1)
    downloads = 0
    await expect(dialog, 'Successful download closes the dialog').toBeHidden()
  }

  for (const format of ['html', 'markdown']) {
    let release
    note.content = '# Download\n\nWaiting for ' + format + ' & its full body.'
    response = new Promise((resolve) => {
      release = resolve
    })
    await openDialog()
    await dialog.locator('input[value="' + format + '"]').check()
    await confirm.click()
    await expect(dialog.getByRole('button', { name: 'Downloading…' }), format + ' waits for the body').toBeDisabled()
    await checkpoint('download-waiting-' + format)
    assert.equal(downloads, 0)
    await checkDownload(format, release)
  }

  note.content = 'Recovered body'
  const detail = 'Note storage unavailable'
  response = { status: 500, json: { detail } }
  await openDialog()
  // Let the editor finish its own retries before counting the download requests.
  await page.getByText('Failed to load note content.').waitFor()
  requests = 0
  await confirm.click()
  const failure = page.getByText('Could not load the note body.')
  await expect(failure, 'Download failure explains the cause').toContainText(detail)
  await expect(failure).toBeVisible()
  assert.equal(requests, 2)
  await expect(confirm, 'The same dialog allows a retry').toBeEnabled()
  await checkpoint('download-failed')
  assert.equal(downloads, 0)
  response = undefined
  await checkDownload('html', () => confirm.click())

  note.content = ''
  await openDialog()
  await checkDownload('html', () => confirm.click())

  const manifestPath = task + '/pdf-manifest'
  const filePath = task + '/file/abcd1234.pdf'
  const pdf = await PDFDocument.create()
  pdf.addPage()
  const bytes = Buffer.from(await pdf.save())
  const manifest = { abcd1234: { original_name: 'Lecture.pdf', hash_name: 'abcd1234.pdf', pages: 1 } }
  const responses = new Map()
  api(({ path, method }) => {
    if (method === 'GET') return responses.get(path)
  })
  const listError = 'Could not read pdf_manifest.json; try again later'
  const failedList = { status: 503, json: { detail: listError } }
  responses.set(manifestPath, failedList)
  note.content = 'Body with a PDF'
  await open(page, 'chat')
  const notice = page.getByRole('alert').filter({ hasText: 'Could not load the PDF list.' })
  await expect(notice).toContainText(listError)
  await expect(page.locator('.tiptap')).toContainText(note.content)
  const icon = page.getByRole('button', { name: 'PDF', exact: true })
  await expect(icon).toHaveAttribute('aria-description', 'Could not load the PDF list. Use Retry above the note.')
  await checkpoint('pdf-list-failed')
  responses.set(manifestPath, { json: {} })
  await notice.getByRole('button', { name: 'Retry' }).click()
  await expect(notice).toBeHidden()
  await expect(icon).toHaveAttribute('aria-description', 'No PDF available')

  const trigger = page.getByRole('button', { name: 'Download', exact: true })
  const retry = () => checkDownload('html', () => confirm.click(), note.content, bytes)
  const validList = { json: manifest }
  const validFile = { contentType: 'application/pdf', body: bytes }
  responses.set(filePath, validFile)
  responses.set(manifestPath, failedList)
  await trigger.click()
  await confirm.click()
  await expect(page.getByText('Could not load the PDF list.')).toContainText(listError)
  await expect(confirm).toBeFocused()
  assert.equal(downloads, 0)
  responses.set(manifestPath, validList)
  await retry()

  for (const [step, url, result] of [['list', manifestPath, validList], ['file', filePath, validFile]]) {
    let resume
    responses.set(url, new Promise((resolve) => { resume = resolve }))
    await trigger.click()
    try {
      await Promise.all([page.waitForRequest('**' + url), confirm.click()])
      const cancel = dialog.getByText('Cancel export', { exact: true })
      await expect(cancel).toBeFocused()
      await checkpoint('download-waiting-pdf-' + step)
      if (step === 'list') await page.keyboard.press('Escape')
      else await cancel.click()
      await expect(confirm).toBeFocused()
      assert.equal(downloads, 0)
    } finally {
      responses.set(url, result)
      resume(result)
    }
    await retry()
  }

  responses.set(filePath, { contentType: 'application/pdf', body: Buffer.from('broken PDF') })
  await trigger.click()
  await confirm.click()
  const damaged = page.getByText('The PDF file "Lecture.pdf" is damaged.')
  await expect(damaged).toContainText('Export stopped at "' + note.title + '".')
  await expect(confirm).toBeEnabled()
  await checkpoint('download-damaged-pdf')
  assert.equal(downloads, 0)
  responses.clear()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()

  // The script of an older HTML note draws its formulas, so the export has to come from the rendered page.
  note.fileName = 'note.html'
  const script = `document.querySelector('p').innerHTML = '<span class="katex"><math><semantics><annotation encoding="application/x-tex">a_1</annotation></semantics></math></span>'`
  const body = '<h1>Legacy</h1><p>Rendering formula…</p><script>' + script + '</script>'
  const listed = { task_id: note.taskId, file_name: note.fileName, display_name: note.title, note_type: 'html', mtime: 1735689600 }
  const htmlPath = '/api/html_notes/task/' + note.taskId + '/html/' + note.fileName
  let release
  const held = new Promise((resolve) => { release = resolve })
  api(async ({ path: requested }) => {
    if (requested === '/api/html_notes/list') return { json: [listed] }
    if (requested !== htmlPath) return
    await held
    return { contentType: 'text/html', body }
  })
  await page.goto('/html-notes?note=' + note.taskId + '&panel=chat', { waitUntil: 'commit' })
  await page.getByRole('button', { name: 'Download', exact: true }).click()
  await confirm.click()
  await expect(dialog.getByRole('button', { name: 'Downloading…' }), 'An HTML note waits for its body').toBeDisabled()
  assert.equal(downloads, 0)
  await checkDownload('html', release, '# Legacy\n\n$a_1$')
}
