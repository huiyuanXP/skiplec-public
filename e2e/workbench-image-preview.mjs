import assert from 'node:assert/strict'
import { buildPaperMarkdown } from './workbench-paper-fixture.mjs'
import { expect, showPanel, stableBox } from './workbench-wait.mjs'

const FIGURE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="300" viewBox="0 0 640 300">
  <rect width="640" height="300" rx="18" fill="#f7f3ec"/>
  <rect x="60" y="110" width="132" height="80" rx="12" fill="#efe3cf" stroke="#a88a62" stroke-width="2"/>
  <text x="320" y="158" text-anchor="middle" font-family="Inter, sans-serif" font-size="18" fill="#3b3026">Image preview smoke</text>
</svg>`

const PAPER_TASK = 'paper-image-preview'
const PAPER_FILE = 'paper.md'
const PAPER_TITLE = 'Smoke paper'

const FIGURE_BLOCK = {
  id: 'p1-fig1',
  pageIndex: 1,
  type: 'image',
  bbox: [80, 180, 560, 420],
  text: 'Figure 1: Transformer architecture',
  imagePath: 'images/figure.svg',
  isTranslatableText: false,
}

const TEXT_BLOCK = {
  id: 'p1-b1',
  pageIndex: 0,
  type: 'text',
  bbox: [40, 80, 540, 120],
  text: 'Cellular respiration releases energy in the mitochondria.',
  isTranslatableText: true,
}

const PAPER_MARKDOWN = buildPaperMarkdown(PAPER_TITLE, [TEXT_BLOCK, FIGURE_BLOCK])

function emptyWorkspace() {
  return { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } }
}

export default async function imagePreview({
  page,
  context,
  api,
  open,
  openReading,
  note,
  baseURL,
  readingBaseURL,
  checkpoint,
}) {
  assert.ok(openReading, 'image-preview scenario needs the reading-mode Vite server')
  const noteImagePath = `/api/html_notes/task/${note.taskId}/file/images/diagram.svg`
  const paperImagePath = `/api/paper_reader/task/${PAPER_TASK}/file/images/figure.svg`
  note.content = [
    '# Smoke image preview',
    '',
    'A sentence beside the figure describes cellular energy conversion.',
    '',
    '![Lecture diagram](images/diagram.svg)',
    '',
    'A second paragraph follows the figure.',
  ].join('\n')

  const missingNoteImagePath = `/api/html_notes/task/${note.taskId}/file/images/missing.svg`
  const lazyMissingNoteImagePath = `/api/html_notes/task/${note.taskId}/file/images/lazy-missing.svg`
  const htmlNotePath = `/api/html_notes/task/${note.taskId}/html/note.html`
  const htmlNoteContent = `<!doctype html>
<html>
  <body>
    <p>HTML note intro</p>
    <p><img src="${noteImagePath}" alt="HTML diagram"></p>
    <p><img src="${missingNoteImagePath}" alt="HTML missing"></p>
    <section>
      <p>Alpha paragraph one.</p>
      <ul><li>item one</li><li>item two</li></ul>
      <table><tbody><tr><td>left</td><td>right</td></tr></tbody></table>
      <p><img src="${missingNoteImagePath}" alt="Selection missing"></p>
      <p>Omega paragraph end.</p>
    </section>
    <div style="height: 3000px"></div>
    <p><img loading="lazy" src="${lazyMissingNoteImagePath}" alt="HTML lazy"></p>
  </body>
</html>`

  let failPaperImage = false
  let lensVersion = 0
  let lensWorkspace = emptyWorkspace()
  let htmlNoteMode = false

  api(({ method, path, request }) => {
    if (method === 'GET' && path === noteImagePath) {
      return { contentType: 'image/svg+xml', headers: { 'Cache-Control': 'no-store' }, body: FIGURE_SVG }
    }
    if (method === 'GET' && path === missingNoteImagePath) {
      return { status: 404, json: { detail: 'Missing image' } }
    }
    if (method === 'GET' && path === lazyMissingNoteImagePath) {
      return { status: 404, json: { detail: 'Missing image' } }
    }
    if (method === 'GET' && path === htmlNotePath) {
      return {
        contentType: 'text/html; charset=utf-8',
        headers: { 'Cache-Control': 'no-store' },
        body: htmlNoteContent,
      }
    }
    if (method === 'GET' && path === '/api/html_notes/list' && htmlNoteMode) {
      return {
        json: [
          {
            task_id: note.taskId,
            file_name: 'note.html',
            display_name: note.title,
            note_type: 'html',
            size: htmlNoteContent.length,
            mtime: 1735689600,
            folder_id: null,
            course_id: null,
          },
        ],
      }
    }
    if (method === 'GET' && path === paperImagePath) {
      if (failPaperImage) return { status: 404, json: { detail: 'Figure unavailable' } }
      return { contentType: 'image/svg+xml', headers: { 'Cache-Control': 'no-store' }, body: FIGURE_SVG }
    }
    if (method === 'GET' && path === '/api/paper_reader/list') {
      return {
        json: [
          {
            task_id: PAPER_TASK,
            file_name: PAPER_FILE,
            display_name: PAPER_TITLE,
            note_type: 'markdown',
            size: PAPER_MARKDOWN.length,
            mtime: 1735689600,
            created_at: '',
            folder_id: null,
            course_id: null,
          },
        ],
      }
    }
    if (method === 'GET' && path === `/api/paper_reader/task/${PAPER_TASK}/markdown/${PAPER_FILE}`) {
      return { contentType: 'text/markdown; charset=utf-8', body: PAPER_MARKDOWN }
    }
    if (method === 'GET' && path === `/api/paper_reader/task/${PAPER_TASK}/pdf-manifest`) return { json: {} }
    if (method === 'GET' && path === `/api/paper_reader/task/${PAPER_TASK}/mineru-layout`) {
      return {
        json: {
          pages: [
            { pageIndex: 0, width: 1000, height: 1000, blocks: [TEXT_BLOCK] },
            { pageIndex: 1, width: 1000, height: 1000, blocks: [FIGURE_BLOCK] },
          ],
          source_file: null,
        },
      }
    }
    if (method === 'GET' && path === `/api/paper_reader/task/${PAPER_TASK}/lens-workspace`) {
      return { json: { task_id: PAPER_TASK, version: lensVersion, workspace: lensWorkspace, paper_created_at: '' } }
    }
    if (method === 'PUT' && path === `/api/paper_reader/task/${PAPER_TASK}/lens-workspace`) {
      const body = request.postDataJSON()
      assert.equal(body.base_version, lensVersion, 'Lens workspace saves carry the stored base version')
      assert.equal(body.paper_created_at, '', 'Lens workspace saves carry the paper upload time')
      lensWorkspace = body.workspace ?? emptyWorkspace()
      lensVersion += 1
      return { json: { task_id: PAPER_TASK, version: lensVersion, workspace: lensWorkspace, paper_created_at: '' } }
    }
    if (method === 'GET' && path === `/api/paper_reader/task/${PAPER_TASK}/translations`) {
      return { json: { task_id: PAPER_TASK, file_name: PAPER_FILE, target_language: 'zh-CN', translations: {} } }
    }
    if (method === 'GET' && path === '/api/paper_reader/settings/translation-options') {
      return {
        json: {
          translate_tables: false,
          translate_mineru_non_translatable_text: true,
          table_skip_word_threshold: 3,
          force_translate_table_header_edges: true,
        },
      }
    }
    if (method === 'GET' && path === '/api/paper_reader/lens-annotations') return { json: { papers: [] } }
  })

  await open(page)
  const noteImage = page.locator('.tiptap img[alt="Lecture diagram"]')
  await noteImage.waitFor()
  await noteImage.scrollIntoViewIfNeeded()
  await page.waitForFunction(() => {
    const image = document.querySelector('.tiptap img[alt="Lecture diagram"]')
    return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0
  })
  await noteImage.focus()
  assert.equal(await noteImage.evaluate((image) => image === document.activeElement), true, 'note image takes focus')
  await page.keyboard.press('Enter')

  const noteDialog = page.getByRole('dialog', { name: 'Image preview' })
  await noteDialog.waitFor()
  const noteToolbar = noteDialog.getByRole('toolbar', { name: 'Image actions' })
  assert.deepEqual(
    await noteToolbar
      .getByRole('button')
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label'))),
    ['Zoom out', 'Zoom in', 'Explain this image', 'Ask Vibe', 'Copy image', 'Download', 'Close image preview'],
    'note preview toolbar follows the registry and omits Add to board',
  )
  await checkpoint('note-lightbox-open')

  await context.clearPermissions()
  await page.bringToFront()
  await noteToolbar.getByRole('button', { name: 'Copy image' }).click()
  const firstCopyAlert = noteDialog.getByRole('alert')
  await firstCopyAlert.waitFor()
  assert.match(
    await firstCopyAlert.textContent(),
    /Clipboard permission denied|Clipboard unavailable/,
    'denied clipboard reports a clear failure',
  )

  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL })
  await noteToolbar.getByRole('button', { name: 'Copy image' }).click()
  let copied = null
  for (let attempt = 0; attempt < 40; attempt += 1) {
    copied = await page.evaluate(async () => {
      try {
        const items = await navigator.clipboard.read()
        const item = items[0]
        if (!item) return null
        const png = await item.getType('image/png')
        return { types: item.types, type: png.type, size: png.size }
      } catch {
        return null
      }
    })
    if (copied?.type === 'image/png' && copied.types.includes('image/png')) break
    await page.waitForTimeout(100)
  }
  assert.deepEqual(
    { type: copied?.type, hasPng: copied?.types.includes('image/png'), positive: (copied?.size ?? 0) > 0 },
    { type: 'image/png', hasPng: true, positive: true },
    'allowed clipboard receives the image as PNG',
  )
  assert.equal(await noteDialog.getByRole('alert').count(), 0, 'copy success clears the failure alert')
  await checkpoint('note-lightbox-copied')

  await page.keyboard.press('Escape')
  await noteDialog.waitFor({ state: 'hidden' })
  assert.equal(
    await noteImage.evaluate((image) => image.isConnected && document.activeElement === image),
    true,
    'Escape returns focus to the note image',
  )

  await page.keyboard.press('Enter')
  await noteDialog.waitFor()
  await noteToolbar.getByRole('button', { name: 'Explain this image' }).click()
  await noteDialog.waitFor({ state: 'hidden' })
  const chatRegion = page.getByRole('region', { name: 'Chat', exact: true })
  await expect(chatRegion, 'Explain this image brings Chat on screen').toBeVisible()
  const quotedContext = chatRegion.getByRole('textbox', { name: 'Context added', exact: true })
  await expect(quotedContext, 'Explain this image quotes the note image').toHaveValue(/Lecture diagram/)
  await checkpoint('note-explained')

  const lensLoaded = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      response.url().endsWith(`/api/paper_reader/task/${PAPER_TASK}/lens-workspace`),
  )
  await page.goto('/paper-reader?paper=' + PAPER_TASK)
  await lensLoaded
  const figureImage = page.locator('[data-testid="paper-reader-markdown-content"] figure img').first()
  await figureImage.waitFor()
  await figureImage.scrollIntoViewIfNeeded()
  await page.waitForFunction(() => {
    const image = document.querySelector('[data-testid="paper-reader-markdown-content"] figure img')
    return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0
  })
  await figureImage.click()

  const paperDialog = page.getByRole('dialog', { name: 'Image preview' })
  await paperDialog.waitFor()
  const paperToolbar = paperDialog.getByRole('toolbar', { name: 'Image actions' })
  assert.deepEqual(
    await paperToolbar
      .getByRole('button')
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label'))),
    ['Zoom out', 'Zoom in', 'Add to board', 'Explain this image', 'Copy image', 'Download', 'Close image preview'],
    'paper preview toolbar follows the registry and omits Ask Vibe',
  )
  await checkpoint('paper-lightbox-open')

  const boardSave = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' && request.url().endsWith(`/api/paper_reader/task/${PAPER_TASK}/lens-workspace`),
  )
  await paperToolbar.getByRole('button', { name: 'Add to board' }).click()
  const boardRequest = await boardSave
  const savedBoard = boardRequest.postDataJSON().workspace?.board ?? []
  assert.ok(
    savedBoard.some((item) => item.blockId === FIGURE_BLOCK.id && item.kind === 'figure'),
    'Add to board saves the previewed figure block',
  )

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    paperToolbar.getByRole('button', { name: 'Download' }).click(),
  ])
  assert.equal(
    download.suggestedFilename(),
    'Figure 1 Transformer architecture.svg',
    'Download names the image from its alt text',
  )

  failPaperImage = true
  await paperToolbar.getByRole('button', { name: 'Download' }).click()
  const downloadAlert = paperDialog.getByRole('alert')
  await downloadAlert.waitFor()
  assert.match(await downloadAlert.textContent(), /Download fail/i, 'failed download explains the failure')

  await page.mouse.click(20, 20)
  await paperDialog.waitFor({ state: 'hidden' })
  assert.equal(
    await figureImage.evaluate((image) => image.isConnected && document.activeElement === image),
    true,
    'backdrop click closes the preview and focuses the paper image',
  )
  await checkpoint('paper-lightbox-closed')

  failPaperImage = false
  lensWorkspace = {
    ...emptyWorkspace(),
    annotations: [
      {
        id: 'annotation-image',
        anchor: {
          start: {
            blockId: FIGURE_BLOCK.id,
            part: 'source',
            offset: 0,
            text: ('\uFFFC' + FIGURE_BLOCK.text).slice(0, 24),
          },
          end: { blockId: FIGURE_BLOCK.id, part: 'source', offset: 1, text: '\uFFFC' },
        },
        blockIds: [FIGURE_BLOCK.id],
        selectedText: '[Image: figure]',
        selectedHtml: `<img src="${paperImagePath}" alt="Annotated figure">`,
        noteText: '',
        color: 'yellow',
        createdAt: 1,
      },
    ],
  }

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/paper-reader?paper=' + PAPER_TASK)
  await page.locator('.markdown-renderer').waitFor()

  const previewDialog = page.getByRole('dialog', { name: 'Image preview' })
  const openDrawer = async () => {
    await page.getByRole('button', { name: 'Open panels' }).click()
    const drawer = page.getByRole('dialog', { name: /^(Files|PDF|Notes|Figures|Chat)$/ })
    await drawer.waitFor({ state: 'visible' })
    return drawer
  }
  const expectPreviewClosesOnly = async (drawer, opener, label) => {
    const openerHandle = await opener.elementHandle()
    assert.ok(openerHandle, 'opener exists for ' + label)
    await opener.click()
    await previewDialog.waitFor()
    await page.keyboard.press('Escape')
    await previewDialog.waitFor({ state: 'hidden' })
    assert.equal(await drawer.isVisible(), true, label + ': first Escape keeps the panel drawer open')
    assert.equal(
      await openerHandle.evaluate((element) => element.ownerDocument.activeElement === element),
      true,
      label + ': first Escape returns focus to the image',
    )
    await page.keyboard.press('Escape')
    await drawer.waitFor({ state: 'hidden' })
  }
  const expectPreviewBackdropCloses = async (drawer, opener, label) => {
    const openerHandle = await opener.elementHandle()
    assert.ok(openerHandle, 'opener exists for ' + label)
    await opener.click()
    await previewDialog.waitFor()
    await page.mouse.click(20, 20)
    await previewDialog.waitFor({ state: 'hidden' })
    assert.equal(await drawer.isVisible(), true, label + ': backdrop click keeps the panel drawer open')
    assert.equal(
      await openerHandle.evaluate((element) => element.ownerDocument.activeElement === element),
      true,
      label + ': backdrop click returns focus to the image',
    )
  }

  let drawer = await openDrawer()
  await showPanel(drawer, 'Notes')
  let annotationImage = drawer.locator('[data-testid="paper-reader-selection-annotation"] img')
  await annotationImage.waitFor()
  await expectPreviewClosesOnly(drawer, annotationImage, 'notes annotation')
  drawer = await openDrawer()
  await showPanel(drawer, 'Notes')
  annotationImage = drawer.locator('[data-testid="paper-reader-selection-annotation"] img')
  await annotationImage.waitFor()
  await expectPreviewBackdropCloses(drawer, annotationImage, 'notes annotation')
  await checkpoint('narrow-notes-preview-closed')

  await showPanel(drawer, 'Figures')
  let figureButton = drawer.locator('[data-image-preview-block]').first()
  await figureButton.waitFor()
  await figureButton.scrollIntoViewIfNeeded()
  await expectPreviewClosesOnly(drawer, figureButton, 'figures preview')
  drawer = await openDrawer()
  await showPanel(drawer, 'Figures')
  figureButton = drawer.locator('[data-image-preview-block]').first()
  await figureButton.waitFor()
  await figureButton.scrollIntoViewIfNeeded()
  await expectPreviewBackdropCloses(drawer, figureButton, 'figures preview')

  await showPanel(drawer, 'Notes')
  await drawer.getByRole('button', { name: 'Maximize selection note' }).click()
  const maximizedNote = page.getByRole('dialog', { name: 'Selection note' })
  await maximizedNote.waitFor()
  let expandedImage = maximizedNote.locator('[data-paper-lens-image-root] img')
  await expandedImage.waitFor()
  await expectPreviewBackdropCloses(drawer, expandedImage, 'expanded annotation')
  expandedImage = maximizedNote.locator('[data-paper-lens-image-root] img')
  await expectPreviewClosesOnly(drawer, expandedImage, 'expanded annotation')
  await checkpoint('narrow-expanded-preview-closed')

  htmlNoteMode = true
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/html-notes?note=' + note.taskId)
  const frame = page.frameLocator('iframe[title="Note Preview"]')
  const goodImage = frame.locator('img[alt="HTML diagram"]')
  await goodImage.waitFor()
  await page.waitForFunction(() => {
    const iframe = document.querySelector('iframe[title="Note Preview"]')
    const image = iframe?.contentDocument?.querySelector('img[alt="HTML diagram"]')
    return Boolean(image && image.complete && image.naturalWidth > 0)
  })
  assert.equal(await goodImage.getAttribute('role'), 'button', 'loaded HTML note image becomes a preview trigger')
  await goodImage.focus()
  await page.keyboard.press('Enter')
  await previewDialog.waitFor()
  await page.keyboard.press('Escape')
  await previewDialog.waitFor({ state: 'hidden' })
  assert.equal(
    await goodImage.evaluate((image) => image.ownerDocument.activeElement === image),
    true,
    'Esc from an HTML note preview returns focus to the iframe image',
  )

  const missingImage = frame.locator('img[alt="HTML missing"]')
  const missingAlert = frame.locator('img[alt="HTML missing"] + [role="alert"]')
  await missingAlert.waitFor()
  assert.equal(await missingAlert.textContent(), 'Failed to load image')
  assert.equal(await missingImage.getAttribute('alt'), 'HTML missing')
  assert.equal(await missingImage.getAttribute('role'), null, 'failed HTML note image loses button semantics')
  assert.equal(await missingImage.getAttribute('tabindex'), null)
  await missingImage.click({ force: true })
  assert.equal(await previewDialog.count(), 0, 'clicking a failed HTML note image does not open the preview')

  const lazyImage = frame.locator('img[alt="HTML lazy"]')
  await lazyImage.waitFor({ state: 'attached' })
  const lazyAlert = frame.locator('img[alt="HTML lazy"] + [role="alert"]')
  assert.equal(await lazyAlert.count(), 0, 'off-screen lazy image has not failed before scrolling')
  await lazyImage.evaluate((image) => image.scrollIntoView())
  await lazyAlert.waitFor({ state: 'attached' })
  assert.equal(await lazyAlert.textContent(), 'Failed to load image')
  assert.equal(await lazyImage.getAttribute('role'), null)
  await checkpoint('html-note-failed-images')

  await lazyImage.evaluate((image, nextSrc) => {
    image.src = nextSrc
  }, noteImagePath)
  await lazyAlert.waitFor({ state: 'detached' })
  assert.equal(await lazyImage.getAttribute('role'), 'button', 'recovered HTML note image restores preview trigger')
  await lazyImage.click()
  await previewDialog.waitFor()
  assert.ok(
    (await previewDialog.getByRole('img', { name: 'HTML lazy' }).getAttribute('src'))?.includes('diagram.svg'),
    'recovered HTML note image opens the shared preview',
  )
  await page.keyboard.press('Escape')
  await previewDialog.waitFor({ state: 'hidden' })
  await checkpoint('html-note-image-recovered')

  await frame.getByText('Alpha paragraph one.').scrollIntoViewIfNeeded()
  await frame.locator('body').evaluate((body) => {
    const paragraphs = Array.from(body.querySelectorAll('p'))
    const alpha = paragraphs.find((paragraph) => paragraph.textContent?.includes('Alpha paragraph one.'))
    const omega = paragraphs.find((paragraph) => paragraph.textContent?.includes('Omega paragraph end.'))
    if (!alpha?.firstChild || !omega?.firstChild) throw new Error('failed-image selection fixture missing')
    const doc = body.ownerDocument
    const range = doc.createRange()
    range.setStart(alpha.firstChild, 0)
    range.setEnd(omega.firstChild, omega.firstChild.textContent.length)
    const selection = doc.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    alpha.dispatchEvent(new doc.defaultView.MouseEvent('mouseup', { bubbles: true }))
  })
  const selectionToolbar = page.getByRole('toolbar', { name: 'Selection toolbar' })
  await selectionToolbar.waitFor()
  const waitForClipboardText = async () => {
    let text
    await expect
      .poll(async () => {
        text = await page.evaluate(() => navigator.clipboard.readText())
        return text
      }, 'Copy writes the current selection')
      .not.toBe('EMPTY')
    return text
  }
  await page.evaluate(() => navigator.clipboard.writeText('EMPTY'))
  await selectionToolbar.getByRole('button', { name: 'Copy', exact: true }).evaluate((button) => button.click())
  const copiedSelection = await waitForClipboardText()
  assert.doesNotMatch(copiedSelection, /Failed to load image/, 'copied text omits the runtime image failure hint')
  assert.match(copiedSelection, /Alpha paragraph one\./, 'copied text keeps the paragraph before the failed image')
  assert.match(copiedSelection, /\nitem one\nitem two\n/, 'copied text keeps list item separators')
  assert.match(copiedSelection, /left\tright/, 'copied text keeps table cell separators')
  assert.match(copiedSelection, /\nOmega paragraph end\./, 'copied text keeps the paragraph after the failed image')
  await checkpoint('html-note-failed-image-selection')

  // Copying across a failed image in a Markdown note, in reading mode and in the editor.
  htmlNoteMode = false
  note.content = [
    '# Failed image copy',
    '',
    'Alpha paragraph one.',
    '',
    '![Copy missing](images/missing.svg)',
    '',
    'Omega paragraph end.',
  ].join('\n')
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: readingBaseURL })
  const dragAcrossFailedImage = async (body) => {
    const alert = body.getByRole('alert')
    await alert.waitFor()
    assert.match(await alert.textContent(), /Failed to load image/)
    const alpha = await stableBox(body.getByText('Alpha paragraph one.'))
    const omega = await stableBox(body.getByText('Omega paragraph end.'))
    await page.mouse.move(alpha.x + 1, alpha.y + alpha.height / 2)
    await page.mouse.down()
    await page.mouse.move(omega.x + 400, omega.y + omega.height / 2, { steps: 10 })
    await page.mouse.up()
    await page.waitForFunction(() => window.getSelection()?.toString().includes('Omega paragraph end.'))
  }
  const copiedBy = async (copy) => {
    await page.evaluate(() => navigator.clipboard.writeText('EMPTY'))
    await copy()
    return waitForClipboardText()
  }
  const assertCopied = (text, label, origin = '') => {
    assert.ok(
      text.includes(`![Copy missing](${origin}${missingNoteImagePath})`),
      label + ' keeps the failed image address',
    )
    assert.doesNotMatch(text, /Failed to load image/, label + ' omits the image failure hint')
    assert.match(text, /Alpha paragraph one\.\n[\s\S]*\nOmega paragraph end\./, label + ' keeps both paragraphs')
  }

  await openReading(page)
  await dragAcrossFailedImage(page.locator('.markdown-renderer'))
  assertCopied(await copiedBy(() => page.keyboard.press('ControlOrMeta+c')), 'reading mode Ctrl+C', readingBaseURL)
  await page.getByRole('toolbar', { name: 'Selection toolbar' }).waitFor()
  assertCopied(
    await copiedBy(() =>
      page
        .getByRole('toolbar', { name: 'Selection toolbar' })
        .getByRole('button', { name: 'Copy', exact: true })
        .click(),
    ),
    'reading mode Copy button',
    readingBaseURL,
  )
  await checkpoint('reading-failed-image-selection')

  await open(page)
  await dragAcrossFailedImage(page.locator('.tiptap'))
  assertCopied(await copiedBy(() => page.keyboard.press('ControlOrMeta+c')), 'editor Ctrl+C')
  await checkpoint('editor-failed-image-selection')
}
