import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { PDFDocument } from 'pdf-lib'

function chapter(id, title, pages) {
  return {
    id,
    title,
    summary: '',
    context_keys: [],
    time_range: null,
    max_chars: 3000,
    refers_to: [],
    slide_keys: pages.map((n) => `aaaa0000_${String(n).padStart(3, '0')}`),
  }
}

const plan = {
  lecture_title: 'Linear Algebra',
  summary: '',
  glossary: [],
  skipped_keys: [],
  chapters: [
    chapter(1, 'Vectors', [1, 2, 3, 4]),
    chapter(2, 'Matrices', [5, 6]),
    chapter(3, 'Eigen', [7, 8, 9]),
    chapter(4, 'Appendix', [10]),
  ],
}

function form(request) {
  return new Response(request.postDataBuffer(), { headers: request.headers() }).formData()
}

function sse(events) {
  return {
    contentType: 'text/event-stream',
    body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
  }
}

function stream({ lecture_title, chapters }, end, taskId = 'write') {
  return sse([{ type: 'start', task_id: taskId }, { type: 'outline', lecture_title, chapters }, end])
}

const fallback = { reason: 'invalid_reply', split_by: 'pages' }

function serveGeneration({ api, note, baseURL }, pdf) {
  const parser = '/api/file_parser'
  const upload = '/api/smoke-upload/algebra.pdf'
  const review = { task_id: 'write', outline: plan }
  const submissions = []
  let phase = 'new'
  let flow = 0
  let retries = 0
  api(async ({ path, method, request }) => {
    if (method === 'POST' && path === `${parser}/upload/presign`) {
      assert.ok(phase === 'new' || phase === 'done', `Unexpected upload in phase ${phase}`)
      const { task_folder, filename, file_size } = request.postDataJSON()
      assert.equal(filename, 'algebra.pdf')
      assert.equal(file_size, pdf.length)
      assert.ok(task_folder)
      flow += 1
      retries = 0
      review.task_id = flow === 1 ? 'write' : `write-${flow}`
      review.task_folder = task_folder
      review.fallback = flow === 1 ? fallback : null
      phase = 'signed'
      return { json: { presigned_url: baseURL + upload, s3_key: filename, content_type: 'application/pdf', filename } }
    }
    if (method === 'PUT' && path === upload) {
      assert.equal(phase, 'signed')
      assert.deepEqual(request.postDataBuffer(), pdf)
      phase = 'uploaded'
      return { status: 200 }
    }
    if (method === 'POST' && path === `${parser}/upload/confirm`) {
      assert.equal(phase, 'uploaded')
      assert.equal(request.postDataJSON().s3_key, 'algebra.pdf')
      phase = 'confirmed'
      return { json: { verified: true } }
    }
    if (method === 'POST' && path === `${parser}/slides`) {
      assert.equal(phase, 'confirmed')
      const fields = await form(request)
      assert.deepEqual(fields.getAll('uploaded_s3_keys'), ['algebra.pdf'])
      assert.equal(fields.get('task_folder'), review.task_folder)
      phase = 'parsing'
      return { json: { task_id: 'parse' } }
    }
    if (method === 'GET' && path === `${parser}/task/parse`) {
      assert.ok(phase === 'parsing' || phase === 'parsed')
      phase = 'parsed'
      return { json: { status: 'completed', short_id: review.task_folder } }
    }
    if (method === 'POST' && path === `${parser}/generate-note-stream`) {
      assert.equal(phase, 'parsed', 'Refresh must resume the paused task')
      const fields = await form(request)
      assert.equal(fields.get('task_folder'), review.task_folder)
      if (flow === 1) {
        assert.equal(fields.get('language'), 'Deutsch')
        assert.equal(fields.get('review_outline'), 'true')
        phase = 'paused'
        return stream(plan, {
          type: 'outline_review',
          task_id: review.task_id,
          outline: plan,
          fallback: review.fallback,
        })
      }
      assert.equal(fields.get('review_outline'), null)
      if (flow === 2) {
        phase = 'done'
        note.taskId = review.task_folder
        note.title = 'Generated'
        note.fileName = 'Generated.md'
        note.chaptered = true
        note.outline_fallback = fallback
        note.content = '# Generated\n\n## Intro\n\nThis note used a fallback outline.'
        return sse([
          { type: 'start', task_id: review.task_id },
          {
            type: 'outline',
            lecture_title: 'Generated',
            chapters: [{ id: 1, title: 'Intro', summary: '', max_chars: 3000 }],
          },
          { type: 'chapter_text', chapter_id: 1, text: '## Intro\n\nThis note used a fallback outline.', chars: 44 },
          { type: 'chapter_done', chapter_id: 1, status: 'done', chars: 44, rewrite_rounds: 0 },
          { type: 'stage', stage: 'merge' },
          { type: 'stage', stage: 'repair' },
          { type: 'done', task_id: review.task_id, note_path: 'note.md', final_content: note.content },
        ])
      }
      assert.equal(flow, 3)
      phase = 'failed'
      return sse([
        { type: 'start', task_id: review.task_id },
        {
          type: 'error',
          message: "Endpoint 'Smoke' is disabled. Enable it or choose another endpoint.",
        },
      ])
    }
    if (phase === 'paused' && method === 'GET' && path === `${parser}/tasks/unfinished-folders`) {
      const task = { task_id: review.task_id, type: 'note_generation', status: 'awaiting_outline_review', progress: 20 }
      return { json: { folders: [{ task_folder: review.task_folder, title: 'algebra.pdf', tasks: [task] }] } }
    }
    if (path === `${parser}/generate-note-stream/notes/${review.task_folder}/outline-review/retry`) {
      if (method !== 'POST') return
      assert.ok(phase === 'paused' || phase === 'resumed')
      const fields = await form(request)
      assert.equal(fields.get('task_id'), review.task_id)
      retries += 1
      if (retries === 1) {
        return sse([
          { type: 'start', task_id: review.task_id },
          {
            type: 'error',
            message: 'The model still could not produce a usable outline; the current outline is kept.',
            code: 'outline_fallback',
          },
        ])
      }
      assert.equal(retries, 2)
      review.fallback = null
      return sse([
        { type: 'start', task_id: review.task_id },
        { type: 'outline_review', task_id: review.task_id, outline: plan, fallback: null },
      ])
    }
    if (path === `${parser}/notes/${review.task_folder}/outline-review`) {
      if (phase === 'paused' && method === 'GET') {
        phase = 'resumed'
        return { json: review }
      }
      if (method === 'POST') {
        assert.equal(phase, 'resumed')
        const fields = await form(request)
        assert.equal(fields.get('task_id'), review.task_id)
        const draft = JSON.parse(fields.get('outline'))
        submissions.push(draft)
        if (submissions.length === 1) return { status: 422, json: { detail: 'Clarify the first chapter title.' } }
        phase = 'done'
        note.taskId = review.task_folder
        note.title = 'note'
        note.fileName = 'note.md'
        note.chaptered = true
        note.outline_fallback = null
        note.content = [
          `# ${draft.lecture_title}`,
          ...draft.chapters.map((c) => `## ${c.title}\n\n${c.slide_keys.length} source pages.`),
        ].join('\n\n')
        return stream(draft, { type: 'done', final_content: note.content }, review.task_id)
      }
    }
    if (method === 'PATCH' && path === `/api/html_notes/task/${review.task_folder}/title`) {
      note.title = request.postDataJSON().new_title
      note.fileName = `${note.title}.md`
      return { json: { success: true, new_title: note.title, new_file_name: note.fileName } }
    }
  })
  return submissions
}

async function dragChapter(page, list, checkpoint) {
  const movingRow = list.getByRole('listitem').last()
  const source = movingRow.locator('span').first()
  const slots = await list.getByRole('textbox').evaluateAll((inputs) =>
    inputs.map((input) => {
      const { x, y, width, height } = input.getBoundingClientRect()
      return { x: x + width / 2, y: y + height / 2 }
    }),
  )
  // Hit-test the live inputs, so a moving row alone or a hidden row cannot pass.
  const waitForOrder = (names) =>
    page.waitForFunction(
      ({ slots, names }) =>
        slots.every(({ x, y }, i) => {
          const input = document.elementFromPoint(x, y)
          if (input?.value !== names[i]) return false
          const box = input.getBoundingClientRect()
          return Math.abs(box.y + box.height / 2 - y) < 1
        }),
      { slots, names },
    )
  const original = ['Vectors', 'Matrices', 'Eigenvalues']
  const reordered = ['Eigenvalues', 'Vectors', 'Matrices']
  await waitForOrder(original)
  const box = await source.boundingBox()
  const x = box.x + box.width / 2
  const y = slots[0].y
  await checkpoint('before-drag')
  for (const action of ['escape', 'outside', 'drop']) {
    await source.hover()
    await page.mouse.down()
    // Release the final drag immediately, before a delayed hover update could correct the drop target.
    await page.mouse.move(x, y, { steps: action === 'drop' ? 1 : 8 })
    if (action !== 'drop') await waitForOrder(reordered)
    if (action === 'escape') {
      for (const part of [source, movingRow.getByRole('textbox')]) {
        const partBox = await part.boundingBox()
        assert.ok(Math.abs(partBox.y + partBox.height / 2 - y) < 1, 'Row number, title and slide count move together')
      }
      await checkpoint('dragging')
      await page.keyboard.press('Escape')
    }
    if (action === 'outside') await page.mouse.move((await list.boundingBox()).x - 15, y)
    await page.mouse.up()
    await waitForOrder(action === 'drop' ? reordered : original)
  }
  await checkpoint('dropped')
  await list.getByRole('listitem').first().getByRole('button', { name: 'Delete chapter' }).focus()
  await page.keyboard.press('Alt+ArrowDown')
  await waitForOrder(['Vectors', 'Eigenvalues', 'Matrices'])
  await page.waitForFunction(() => document.body.textContent?.includes('Moved Eigenvalues to position 2 of 3'))
  await page.keyboard.press('Alt+ArrowUp')
  await waitForOrder(reordered)
}

export default async function outline(options) {
  const { page, open, reload, checkpoint } = options
  const doc = await PDFDocument.create()
  for (const c of plan.chapters) for (const key of c.slide_keys) doc.addPage().drawText(`${c.title} ${key}`)
  const pdf = Buffer.from(await doc.save())
  const submissions = serveGeneration(options, pdf)
  await open(page, 'chat')
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('New Note').click()
  assert.ok(await page.getByRole('checkbox', { name: /Review the outline before generating/ }).isChecked())
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByText('Upload slides (PDF)', { exact: true }).click(),
  ])
  await chooser.setFiles({ name: 'algebra.pdf', mimeType: 'application/pdf', buffer: pdf })
  const language = page.getByRole('combobox', { name: 'Output Language' })
  await language.selectOption({ label: 'English' })
  await language.press('g')
  assert.equal(await language.inputValue(), 'Deutsch')
  // On macOS the open list is a native menu that takes a real Escape itself. Playwright sends its
  // Escape to the page, where it closes the dialog.
  if (process.platform !== 'darwin') {
    await language.press('Alt+ArrowDown')
    await page.keyboard.press('Escape')
  }
  assert.ok(await page.getByText('algebra.pdf', { exact: true }).isVisible())
  await page.getByRole('checkbox', { name: /configured services/ }).check()
  await button('Generate Note').click()
  const list = page.getByRole('list', { name: 'Outline' })
  const titles = list.getByRole('textbox', { name: 'Chapter title' })
  await titles.last().waitFor()
  await checkpoint('outline-paused')
  await reload(page)
  await page.getByText('Waiting for your outline review', { exact: true }).click()
  await titles.last().waitFor()
  const checkOrder = async (...names) =>
    assert.deepEqual(await titles.evaluateAll((inputs) => inputs.map((input) => input.value)), names)
  await checkOrder('Vectors', 'Matrices', 'Eigen', 'Appendix')

  const fallbackNotice = 'The model returned an invalid outline, so this outline was split by pages.'
  await page.getByText(fallbackNotice, { exact: true }).waitFor()
  await checkpoint('outline-fallback')
  await titles.first().fill('Vectors before retry')
  await button('Retry with the model').click()
  const retryError = 'The model still could not produce a usable outline. Try again, or choose another model.'
  await page.getByText(retryError, { exact: true }).waitFor()
  assert.deepEqual(await page.getByRole('alert').filter({ hasText: retryError }).locator('p').allTextContents(), [
    retryError,
    'The current outline and your changes are kept.',
  ])
  assert.equal(await titles.first().inputValue(), 'Vectors before retry')
  await checkpoint('outline-retry-failed')
  await button('Retry with the model').click()
  await page.getByText(fallbackNotice, { exact: true }).waitFor({ state: 'detached' })
  assert.equal(await button('Retry with the model').count(), 0)
  await checkOrder('Vectors', 'Matrices', 'Eigen', 'Appendix')
  await checkpoint('outline-retry-succeeded')

  const action = (index, name) => list.getByRole('listitem').nth(index).getByRole('button', { name }).click()
  await action(3, 'Delete chapter')
  await page.getByText('1 slide left out of the note').waitFor()
  await action(0, 'Add chapter after')
  await checkOrder('Vectors', 'New chapter', 'Matrices', 'Eigen')
  assert.equal(await list.getByText('2 slides', { exact: true }).count(), 3)
  await action(0, 'Merge with next chapter')
  await action(1, 'Move chapter up')
  await checkOrder('Matrices', 'Vectors', 'Eigen')
  await action(0, 'Move chapter down')
  await page.getByRole('textbox', { name: 'Lecture title' }).fill('Algebra workshop')
  await titles.last().click()
  await page.keyboard.press('End')
  await page.keyboard.type('values')
  await checkOrder('Vectors', 'Matrices', 'Eigenvalues')
  await dragChapter(page, list, checkpoint)
  await checkOrder('Eigenvalues', 'Vectors', 'Matrices')
  const start = button('Start generating')
  await titles.first().click()
  assert.ok(await titles.first().evaluate((input) => input === document.activeElement))
  await titles.first().clear()
  assert.ok(await start.isDisabled())
  await titles.first().fill('Eigenvalues')
  assert.equal(submissions.length, 0)
  await start.click()
  await page.getByRole('alert').filter({ hasText: 'Clarify the first chapter title.' }).waitFor()
  await checkOrder('Eigenvalues', 'Vectors', 'Matrices')
  await checkpoint('review-rejected')
  await titles.first().fill('Eigenvalues and maps')
  await start.dblclick()
  const headings = page.locator('.tiptap').getByRole('heading', { level: 2 })
  await headings.last().waitFor()
  await reload(page)
  await headings.last().waitFor()
  await page.locator('.tiptap').getByRole('heading', { level: 1, name: 'Algebra workshop' }).waitFor()
  const [vectors, matrices, eigen, appendix] = plan.chapters
  const expected = (title) => ({
    ...plan,
    lecture_title: 'Algebra workshop',
    chapters: [{ ...eigen, title }, vectors, matrices],
    skipped_keys: appendix.slide_keys,
  })
  assert.deepEqual(submissions, [expected('Eigenvalues'), expected('Eigenvalues and maps')])
  assert.deepEqual(await headings.allTextContents(), ['Eigenvalues and maps', 'Vectors', 'Matrices'])
  assert.deepEqual(await page.locator('.tiptap p').allTextContents(), [
    '3 source pages.',
    '4 source pages.',
    '2 source pages.',
  ])
  await checkpoint('generated')

  // Closed-review generation: the completed note page keeps the fallback notice.
  await button('New Note').click()
  const reviewCheckbox = page.getByRole('checkbox', { name: /Review the outline before generating/ })
  assert.ok(await reviewCheckbox.isChecked())
  await reviewCheckbox.uncheck()
  const [chooser2] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByText('Upload slides (PDF)', { exact: true }).click(),
  ])
  await chooser2.setFiles({ name: 'algebra.pdf', mimeType: 'application/pdf', buffer: pdf })
  assert.equal(await page.getByRole('checkbox', { name: /configured services/ }).count(), 0, 'The terms are confirmed once')
  await button('Generate Note').click()
  await page.getByText(fallbackNotice, { exact: true }).waitFor()
  await checkpoint('note-outline-fallback')

  // Chinese UI: a disabled Endpoint error names the connection and suggests a next step.
  await page.evaluate(() => localStorage.setItem('app_language', 'zh'))
  await reload(page)
  await page.getByRole('button', { name: '新建笔记', exact: true }).click()
  const zhReviewCheckbox = page.getByRole('checkbox', { name: /生成前先确认大纲/ })
  assert.equal(await zhReviewCheckbox.isChecked(), false)
  const [chooser3] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByText('上传课件（PDF）', { exact: true }).click(),
  ])
  await chooser3.setFiles({ name: 'algebra.pdf', mimeType: 'application/pdf', buffer: pdf })
  assert.equal(await page.getByRole('checkbox', { name: /所配置的服务/ }).count(), 0, 'The confirmation also holds after switching language')
  await page.getByRole('button', { name: '生成笔记', exact: true }).click()
  const zhError = 'Endpoint“Smoke”已停用，请启用它或选择其他 Endpoint'
  await page.getByText(zhError, { exact: true }).first().waitFor()
  await checkpoint('endpoint-disabled-zh')
}
