import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import JSZip from 'jszip'
import { highlightApi } from './workbench-highlight.mjs'
import { expect, openOutline } from './workbench-wait.mjs'

const cached = 'The TLB caches page table entries.'
const added = ' It is small.'
const evicted = 'LRU evicts the least recently used page.'

const openQuestion = (id, position, patch) => ({
  id,
  position,
  stage: 'variation',
  options: [],
  multiple: false,
  decimals: null,
  unit: null,
  status: 'open',
  result: null,
  ...patch,
})

const questions = () => [
  openQuestion('q-numeric', 0, {
    stage: 'completion',
    question_type: 'numeric',
    stem: 'A hit costs 60 ns, a miss 110 ns, the hit rate is 90%. Effective time = 0.9 × 60 + 0.1 × ____.',
    unit: 'ns',
  }),
  openQuestion('q-choice', 1, {
    question_type: 'choice',
    stem: 'What does a TLB hit save?',
    options: [
      { label: 'A', text: 'A page table read' },
      { label: 'B', text: 'A data read' },
    ],
  }),
  openQuestion('q-open', 2, { question_type: 'open', stem: 'Why does a context switch flush the TLB?' }),
]

const expected = { 'q-numeric': '110', 'q-choice': 'A', 'q-open': 'Its entries belong to the previous address space.' }

/** Stores one set per chapter and grades by the expected answers, as the quiz API does. */
function quizApi(api, note, chapters) {
  const sets = []
  const answers = []
  const { creates: highlights } = highlightApi(api, note)
  // The saved text the questions were written from; a later save makes them stale.
  let writtenFrom
  const completion = () => {
    const closed = sets.flatMap((set) => set.questions).filter((question) => question.status === 'answered')
    return 0.2 + closed.length * 0.2
  }
  const close = (questionId, status, userAnswer) => {
    for (const set of sets) {
      const index = set.questions.findIndex((question) => question.id === questionId)
      if (index < 0) continue
      const question = {
        ...set.questions[index],
        status,
        result: {
          user_answer: userAnswer,
          correct: userAnswer === null ? null : userAnswer.replace(' ns', '') === expected[questionId],
          reason: null,
          error_cause: null,
          feedback: '',
          expected_answer: expected[questionId],
          explanation: 'The hit path skips the page table.',
          key_points: ['A hit needs one memory access'],
          source_sentence: cached,
          source_start: 0,
          source_end: cached.length,
          answered_at: userAnswer === null ? null : '2026-12-23T00:00:00Z',
          revealed_at: userAnswer === null ? '2026-12-23T00:00:00Z' : null,
        },
      }
      set.questions[index] = question
      return question
    }
  }
  api(({ method, path, request }) => {
    if (method === 'GET' && path === '/api/quiz/notes/' + note.taskId) {
      const placed = sets.map((set) => ({
        ...set,
        chapter_index: chapters.indexOf(set.chapter_title),
        stale: note.content !== writtenFrom,
      }))
      return { json: { task_id: note.taskId, chapters: placed } }
    }
    const setMatch = path.match(new RegExp(`^/api/quiz/notes/${note.taskId}/chapters/(\\d+)/sets$`))
    if (method === 'POST' && setMatch) {
      const chapterIndex = Number(setMatch[1])
      const body = request.postDataJSON()
      const digest = createHash('sha256').update(note.content).digest('hex')
      if (body.note_digest !== digest || body.chapter_count !== chapters.length) {
        assert.equal(body.replaces, 'set-1')
        return { status: 409, json: { detail: "The note's chapters changed; reload and try again" } }
      }
      assert.deepEqual(body, {
        replaces: null,
        note_digest: digest,
        chapter_count: chapters.length,
      })
      assert.ok(note.content.includes(added.trim()), 'The edit is saved before the questions are written')
      const set = {
        id: `set-${chapterIndex + 1}`,
        chapter_index: chapterIndex,
        chapter_title: chapters[chapterIndex],
        stale: false,
        created_at: '2026-12-23T00:00:00Z',
        model: 'smoke-model',
        dropped: 0,
        example: {
          stem: 'A hit costs 55 ns, a miss 105 ns, the hit rate is 80%. What is the effective time?',
          steps: [{ step: '0.8 × 55 + 0.2 × 105 = 65 ns', reason: 'The effective time is the weighted average.' }],
          answer: '65 ns',
        },
        questions: questions(),
      }
      sets.push(set)
      writtenFrom = note.content
      return { status: 201, json: set }
    }
    const action = path.match(/^\/api\/quiz\/questions\/([^/]+)\/(answer|reveal)$/)
    if (method === 'POST' && action) {
      const [, questionId, kind] = action
      if (kind === 'reveal') return { json: { question: close(questionId, 'revealed', null) } }
      const { answer } = request.postDataJSON()
      answers.push([questionId, answer])
      const mastery = { point_id: 'p1', term: 'TLB', before: 40, after: 50 }
      return { json: { question: close(questionId, 'answered', answer), mastery, restated: false } }
    }
    if (method === 'GET' && path === '/api/progress/notes/' + note.taskId) {
      const summary = { completion: 0, status: 'in_progress', to_verify: true, total: 2, done: 0, started: 1, to_verify_count: 2 }
      return {
        json: {
          task_id: note.taskId,
          title: note.title,
          note_digest: createHash('sha256').update(note.content).digest('hex'),
          opened: true,
          furthest_fraction: 0.2,
          summary,
          chapters: chapters.map((title, index) => ({
            index,
            title,
            completion: index === 0 ? completion() : 0,
            to_verify: true,
          })),
          due_count: 0,
          at_risk_count: 0,
          review_queue: [],
        },
      }
    }
  })
  return { answers, highlights }
}

/** Reaches a control with the Tab key alone. */
async function tabTo(page, locator) {
  const target = await locator.elementHandle()
  for (let i = 0; i < 40; i++) {
    if (await target.evaluate((element) => element === document.activeElement)) return
    await page.keyboard.press('Tab')
  }
  assert.fail('Tab does not reach ' + locator)
}

const focused = (locator) => locator.evaluate((element) => element === document.activeElement)

async function downloadedMarkdown(page) {
  const button = page.getByRole('button', { name: 'Download', exact: true })
  if (await button.isVisible()) await button.click()
  else {
    await page.getByTestId('note-title-row').getByRole('button', { name: 'More actions' }).click()
    await page.getByRole('menuitem', { name: 'Download' }).click()
  }
  const dialog = page.getByRole('dialog', { name: 'Download note' })
  await dialog.getByRole('radio', { name: /Markdown/ }).check()
  const download = page.waitForEvent('download')
  await dialog.getByRole('button', { name: /^Download/ }).click()
  const zip = await JSZip.loadAsync(await readFile(await (await download).path()))
  const file = Object.values(zip.files).find((entry) => entry.name.endsWith('.md'))
  return file.async('string')
}

export default async function quiz({ page, open, openReading, api, note, checkpoint }) {
  const chapters = ['Address translation', 'Page replacement']
  note.content = ['# Smoke quiz', `## ${chapters[0]}`, cached, `## ${chapters[1]}`, evicted].join('\n\n')
  const { answers, highlights } = quizApi(api, note, chapters)
  const initialReport = page.waitForRequest((request) =>
    request.method() === 'PUT' && request.url().endsWith(`/api/progress/notes/${note.taskId}/reading`),
  )
  await open(page, 'chat')
  const report = (await initialReport).postDataJSON()
  assert.equal(report.note_digest, createHash('sha256').update(note.content).digest('hex'))
  assert.equal(report.chapter_count, chapters.length)

  const outlineTrigger = page.getByRole('button', { name: 'Show outline, chapter progress and quizzes' })
  const outlineStatus = (chapter) =>
    page.getByRole('button', { name: new RegExp(`^Chapter ${chapter} quiz:`) })
  async function openQuiz(chapter) {
    await openOutline(outlineTrigger)
    const status = outlineStatus(chapter)
    await status.waitFor()
    await status.click()
    const panel = page.getByRole('region', { name: `Chapter ${chapter} quiz`, exact: true })
    await panel.waitFor()
    return panel
  }
  await openOutline(outlineTrigger)
  assert.equal(await outlineStatus(1).count(), 1)
  assert.equal(await outlineStatus(2).count(), 1)
  assert.match(await outlineStatus(1).getAttribute('aria-label'), /: Not done$/)
  assert.match(await outlineStatus(2).getAttribute('aria-label'), /: Not done$/)
  await checkpoint('quiz-outline')
  await page.keyboard.press('Escape')
  await expect(outlineTrigger, 'outline closes after Escape').toHaveAttribute('aria-expanded', 'false')

  // The caret crosses the chapter end: from the end of chapter one, Down lands in the next heading.
  const paragraph = page.locator('.tiptap > p', { hasText: cached })
  await paragraph.click()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End')
  await page.keyboard.press('ArrowDown')
  assert.equal(
    await page.evaluate(() => window.getSelection().anchorNode.parentElement.closest('h2')?.textContent),
    chapters[1],
  )

  // Type, then open the quiz before the autosave delay ends.
  await paragraph.click()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End')
  await page.keyboard.type(added)
  const card = await openQuiz(1)
  const body = card.getByRole('group', { name: 'Quiz questions' })
  await body.waitFor()
  await expect(card, 'Focus moves to the opened quiz panel').toBeFocused()
  await card.getByText('0.8 × 55 + 0.2 × 105 = 65 ns').waitFor()
  await card.getByText('0.1 × ____.', { exact: false }).waitFor()
  await card.getByRole('status').filter({ hasText: 'Chapter 20% complete' }).waitFor()
  await checkpoint('quiz-open')

  const [numeric, choice, explain] = await body.locator('ol.quiz-questions > li').all()
  const field = numeric.getByRole('textbox', { name: 'Your answer' })
  const noteTools = page.getByRole('toolbar', { name: 'Note tools' })
  const vibeTool = noteTools.getByRole('button', { name: 'Vibe Study', exact: true })

  // An armed Vibe Study tool leaves the Quick Check card's own mouse controls alone.
  await vibeTool.click()
  assert.equal(await vibeTool.getAttribute('aria-pressed'), 'true')
  const example = body.locator('details')
  const exampleOpen = () => example.evaluate((element) => element.open)
  assert.equal(await exampleOpen(), true)
  await example.locator('summary').click()
  assert.equal(await exampleOpen(), false, 'A click on Worked example closes it with Vibe Study armed')
  await example.locator('summary').click()
  assert.equal(await exampleOpen(), true, 'A second click opens Worked example again')
  const optionB = choice.getByRole('radio', { name: /A data read/ })
  await optionB.click()
  assert.equal(await optionB.isChecked(), true, 'A mouse click selects a quiz option with Vibe Study armed')
  const optionA = choice.getByRole('radio', { name: /A page table read/ })
  await optionA.click()
  assert.equal(await optionA.isChecked(), true, 'A second mouse click moves the choice to another option')
  assert.equal(await optionB.isChecked(), false)
  await optionB.click()
  assert.equal(await optionB.isChecked(), true, 'Restoring B leaves the keyboard step a choice to change')
  assert.equal(await optionA.isChecked(), false)
  await field.click()
  assert.ok(await focused(field), 'A mouse click focuses the quiz answer field with Vibe Study armed')
  await page.keyboard.type('7')
  assert.equal(await field.inputValue(), '7', 'Typing reaches the quiz answer field with Vibe Study armed')
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A')
  await page.keyboard.press('Backspace')
  assert.equal(await field.inputValue(), '')
  await vibeTool.click()
  assert.equal(await vibeTool.getAttribute('aria-pressed'), 'false')

  // A Highlight drag that starts in the card does not write a highlight to the note.
  await noteTools.getByRole('button', { name: 'Highlight', exact: true }).click()
  const numericBox = await field.boundingBox()
  const paragraphBox = await paragraph.boundingBox()
  const viewport = page.viewportSize()
  assert.ok(viewport && numericBox && paragraphBox, 'The quiz field and note paragraph are both measured')
  const dragFrom = { x: numericBox.x + numericBox.width / 2, y: numericBox.y + numericBox.height / 2 }
  const dragTo = { x: paragraphBox.x + 10, y: paragraphBox.y + paragraphBox.height / 2 }
  const inViewport = ({ x, y }) => x >= 0 && y >= 0 && x <= viewport.width && y <= viewport.height
  assert.ok(inViewport(dragFrom) && inViewport(dragTo), 'The drag starts and ends inside the viewport')
  let cardHighlight = false
  const noHighlight = page
    .waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/highlights'), {
      timeout: 1000,
    })
    .then(() => {
      cardHighlight = true
    })
    .catch(() => false)
  await page.mouse.move(dragFrom.x, dragFrom.y)
  await page.mouse.down()
  await page.mouse.move(dragTo.x, dragTo.y, { steps: 8 })
  await page.mouse.up()
  await noHighlight
  assert.equal(cardHighlight, false, 'A drag from a Quick Check field does not create a highlight')
  assert.deepEqual(highlights, [])
  await page.evaluate(() => window.getSelection()?.removeAllRanges())
  await noteTools.getByRole('button', { name: 'Highlight', exact: true }).click()
  assert.equal(
    await noteTools.getByRole('button', { name: 'Highlight', exact: true }).getAttribute('aria-pressed'),
    'false',
  )
  await body.focus()

  await numeric.getByText('ns', { exact: false }).last().waitFor()
  await tabTo(page, field)
  await page.keyboard.type('110 ns')
  await page.keyboard.press('Enter')
  const verdict = numeric.locator('[role="status"]', { hasText: 'Answered correctly' })
  await verdict.waitFor()
  await verdict.getByText('TLB: 40 → 50').waitFor()
  assert.ok(await focused(verdict), 'Focus moves to the verdict')
  await card.getByText('Chapter 40% complete').first().waitFor()
  await card.getByText('Answered 1/3').waitFor()

  await tabTo(page, optionB)
  await page.keyboard.press('ArrowLeft')
  assert.equal(await optionA.isChecked(), true, 'Arrow keys select the quiz option')
  assert.equal(await optionB.isChecked(), false)
  await tabTo(page, choice.getByRole('button', { name: 'Submit' }))
  await page.keyboard.press('Enter')
  await choice.getByText('Answered correctly').waitFor()
  await card.getByText('Chapter 60% complete').first().waitFor()

  await tabTo(page, explain.getByRole('button', { name: 'Show answer' }))
  await page.keyboard.press('Enter')
  await explain.getByText('Not answered; still to verify').waitFor()
  await card.getByText('Answered 2/3').waitFor()
  assert.deepEqual(answers, [
    ['q-numeric', '110 ns'],
    ['q-choice', 'A'],
  ])
  await checkpoint('quiz-answered')

  await numeric.getByRole('button', { name: 'View in the note' }).click()
  await page.waitForFunction(() => CSS.highlights.has('note-search-match'))
  await checkpoint('quiz-source')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !CSS.highlights.has('note-search-match'))

  // An autosave of the open note reads the sets again, and the card says they are older than it.
  const stale = card.getByText('This chapter changed after you answered; these are the old questions.')
  assert.equal(await stale.count(), 0)
  await paragraph.click()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End')
  await page.keyboard.type(' More.')
  await stale.waitFor()
  await card.getByText('Answered 2/3').waitFor()

  // A highlight drag that ends on the card marks the paragraph it began in.
  const tool = page.getByRole('toolbar', { name: 'Note tools' }).getByRole('button', { name: 'Highlight', exact: true })
  await tool.click()
  const tail = page.locator('.tiptap > p', { hasText: evicted })
  const card2 = await openQuiz(2)
  await card2.getByRole('group', { name: 'Quiz questions' }).waitFor()
  await tail.scrollIntoViewIfNeeded()
  const from = await tail.boundingBox()
  const onto = await card2.getByText('Quick Check', { exact: true }).boundingBox()
  const dragViewport = page.viewportSize()
  assert.ok(
    from && onto && dragViewport && from.y > 0 && onto.y > 0 && onto.y < dragViewport.height,
    `the drag source and card header are in view: ${JSON.stringify({ from, onto, dragViewport })}`,
  )
  await page.mouse.move(from.x + 1, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(onto.x + onto.width / 2, onto.y + onto.height / 2, { steps: 8 })
  const posted = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/highlights'),
  )
  await page.mouse.up()
  await posted
  assert.deepEqual(
    highlights.map((highlight) => highlight.quote),
    [evicted],
  )
  await checkpoint('quiz-highlight')
  await page.keyboard.press('Escape')
  await card2.getByRole('button', { name: 'Collapse quiz' }).click()
  await expect(card2, 'chapter 2 quiz closes').toBeHidden()

  // A selection across the card holds the note's text only.
  const selected = await page.evaluate(() => {
    const range = document.createRange()
    range.selectNodeContents(document.querySelector('.tiptap'))
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    const text = selection.toString()
    selection.removeAllRanges()
    return text
  })
  assert.ok(selected.includes(cached) && selected.includes(evicted))
  assert.ok(!selected.includes('Quick Check') && !selected.includes('TLB hit save'), selected)

  const markdown = await downloadedMarkdown(page)
  assert.ok(markdown.includes(cached + added) && markdown.includes(evicted), markdown)
  assert.ok(!/Quick Check|Start quiz|TLB hit save|note-chapter-end/.test(markdown), markdown)
  assert.ok(!/Quick Check|note-chapter-end|data-note-overlay/.test(note.content), note.content)

  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await page.waitForFunction(() => document.documentElement.classList.contains('dark'))
  const darkCard = await openQuiz(1)
  await darkCard.scrollIntoViewIfNeeded()
  await checkpoint('quiz-dark')
  await page.getByRole('button', { name: 'Dark', exact: true }).click()

  // The reading surface opens the same quiz from its outline and shows the stored results.
  await openReading(page, 'chat')
  const readingTrigger = page.getByRole('button', { name: 'Show outline, chapter progress and quizzes' })
  await openOutline(readingTrigger)
  await page.getByRole('button', { name: /^Chapter 1 quiz:/ }).waitFor()
  assert.match(await page.getByRole('button', { name: /^Chapter 1 quiz:/ }).getAttribute('aria-label'), /: Score 2\/3$/)
  await page.getByRole('button', { name: /^Chapter 1 quiz:/ }).click()
  const reading = page.getByRole('region', { name: 'Chapter 1 quiz', exact: true })
  await reading.waitFor()
  await reading.getByText('Answered 2/3').waitFor()
  await reading.getByText('Not answered; still to verify').waitFor()
  await checkpoint('quiz-reading')

  // A phone-wide reader opens the note again: the stored set and its results come back.
  await page.setViewportSize({ width: 390, height: 844 })
  await open(page)
  const narrowTrigger = page.getByRole('button', { name: 'Show outline, chapter progress and quizzes' })
  await openOutline(narrowTrigger)
  await page.getByRole('button', { name: /^Chapter 1 quiz:/ }).click()
  const narrow = page.getByRole('region', { name: 'Chapter 1 quiz', exact: true })
  await narrow.getByText('Answered 2/3').waitFor()
  await narrow.getByText('Not answered; still to verify').waitFor()
  await narrow.scrollIntoViewIfNeeded()
  const overflow = await narrow.evaluate((element) => element.scrollWidth - element.clientWidth)
  assert.ok(overflow <= 0, 'The card fits a narrow panel, overflow ' + overflow)
  await checkpoint('quiz-narrow')

  // Another tab inserts a chapter before the one still open on the phone.
  const previousDigest = createHash('sha256').update(note.content).digest('hex')
  note.content = note.content.replace('## Address translation', '## Introduction\n\nNew material.\n\n## Address translation')
  note.version++
  chapters.unshift('Introduction')
  const replacement = page.waitForRequest((request) =>
    request.method() === 'POST' && request.url().endsWith('/chapters/0/sets'),
  )
  await narrow.getByRole('button', { name: 'New set' }).click()
  assert.deepEqual((await replacement).postDataJSON(), { replaces: 'set-1', note_digest: previousDigest, chapter_count: 2 })
  await page.locator('.tiptap h2', { hasText: 'Introduction' }).waitFor()
  const moved = page.getByRole('region', { name: 'Chapter 2 quiz', exact: true })
  await moved.getByText('This note was updated elsewhere.', { exact: false }).waitFor()
  await moved.getByText('Answered 2/3').waitFor()
}
