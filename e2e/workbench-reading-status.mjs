import assert from 'node:assert/strict'
import { paperFixture, PAPER_TASK } from './workbench-paper-fixture.mjs'
import { expect } from './workbench-wait.mjs'

const CHAPTERS = ['First chapter', 'Second chapter', 'Third chapter']
const BODY = [
  '# Reading status',
  '',
  '## First chapter',
  '',
  'The expected value appears in the first paragraph and again at the end.',
  '',
  '## Second chapter',
  '',
  'A second thought about expected value and each check that comes next.',
  '',
  '## Third chapter',
  '',
  'A final note on expected values and how to check them.',
].join('\n')

const GROUPS = ['note', 'folder', 'knowledge', 'conversation', 'paper', 'course']

function noteProgress(taskId, title, digest = 'digest') {
  return {
    task_id: taskId,
    title,
    note_digest: digest,
    opened: true,
    furthest_fraction: 0.4,
    summary: { completion: 0.47, status: 'in_progress', to_verify: false, total: 3, done: 1, started: 2, to_verify_count: 0 },
    chapters: CHAPTERS.map((name, index) => ({
      index,
      title: name,
      read_fraction: index === 0 ? 1 : index === 1 ? 0.4 : 0,
      read_status: index === 0 ? 'done' : index === 1 ? 'in_progress' : 'unread',
      completion: index === 0 ? 1 : index === 1 ? 0.4 : 0,
      status: index === 0 ? 'done' : index === 1 ? 'in_progress' : 'unread',
      to_verify: false,
      mastery_score: null,
      quiz_score: null,
      due_count: 0,
      at_risk_count: 0,
      manual_complete: false,
      quiz: index === 0 ? { total: 3, closed: 3, correct: 2, stale: false } : null,
      points: [],
    })),
    due_count: 0,
    at_risk_count: 0,
    review_queue: [],
  }
}

function quizQuestion(id, { status = 'open', correct = null } = {}) {
  return {
    id,
    position: 0,
    stage: 'completion',
    question_type: 'open',
    stem: 'Question ' + id,
    options: [],
    multiple: false,
    decimals: null,
    unit: null,
    status,
    result:
      status === 'open'
        ? null
        : {
            user_answer: 'answer',
            correct,
            reason: null,
            error_cause: null,
            feedback: '',
            expected_answer: 'answer',
            explanation: 'explanation',
            key_points: [],
            source_sentence: '',
            source_start: 0,
            source_end: 0,
            answered_at: '2026-01-01T00:00:00Z',
            revealed_at: null,
          },
  }
}

function quizSet(id, chapterIndex, questions) {
  return {
    id,
    chapter_index: chapterIndex,
    chapter_title: CHAPTERS[chapterIndex],
    stale: false,
    created_at: '2026-01-01T00:00:00Z',
    model: 'smoke-model',
    dropped: 0,
    example: null,
    questions,
  }
}

const QUIZ_SETS = [
  quizSet('set-0', 0, [
    quizQuestion('q1', { status: 'answered', correct: true }),
    quizQuestion('q2', { status: 'answered', correct: true }),
    quizQuestion('q3', { status: 'answered', correct: false }),
  ]),
  quizSet('set-1', 1, [
    quizQuestion('q4', { status: 'answered', correct: true }),
    quizQuestion('q5'),
    quizQuestion('q6'),
  ]),
]

const paperProgress = (id) => ({ paper_id: id, read_fraction: 0.4, opened: true })

function emptySearch() {
  return {
    json: {
      query: '',
      limit: 20,
      groups: GROUPS.map((type) => ({ type, status: 'ok', items: [], next_cursor: null })),
    },
  }
}

export default async function readingStatus({ page, api, note, open }) {
  note.title = 'Reading status'
  note.fileName = note.taskId + '.md'
  note.content = BODY
  const otherId = 'reading-other'

  api(async ({ method, path, request }) => {
    if (method === 'GET' && path === '/api/html_notes/list') {
      return {
        json: [
          {
            task_id: note.taskId,
            file_name: note.fileName,
            display_name: note.title,
            note_type: 'markdown',
            size: BODY.length,
            mtime: 1735689600,
            folder_id: null,
            course_id: null,
          },
          {
            task_id: otherId,
            file_name: otherId + '.md',
            display_name: 'Another note',
            note_type: 'markdown',
            size: 40,
            mtime: 1735689500,
            folder_id: null,
            course_id: null,
          },
        ],
      }
    }
    if (method === 'GET' && path === '/api/search') return emptySearch()
    if (method === 'GET' && path === '/api/quiz/notes/' + note.taskId) {
      return { json: { task_id: note.taskId, chapters: QUIZ_SETS } }
    }
    if (method === 'PUT' && path === '/api/progress/notes/' + note.taskId + '/reading') {
      const body = request.postDataJSON()
      return {
        json: {
          success: true,
          furthest_fraction: body.furthest_fraction ?? 0,
          chapters: [
            { index: 0, read_fraction: 1 },
            { index: 1, read_fraction: 0.4 },
            { index: 2, read_fraction: 0 },
          ],
          note_digest: body.note_digest,
        },
      }
    }
    if (method === 'GET' && path === '/api/progress/notes/' + note.taskId) {
      return { json: noteProgress(note.taskId, note.title) }
    }
    if (method === 'GET' && path === '/api/progress/notes/' + otherId) {
      return { json: noteProgress(otherId, 'Another note', 'other') }
    }
    if (method === 'GET' && path === '/api/quiz/notes/' + otherId) {
      return { json: { task_id: otherId, chapters: [] } }
    }
    const paperProgressMatch = /^\/api\/progress\/papers\/([^/]+)(\/reading)?$/.exec(path)
    if (paperProgressMatch && method === 'GET') {
      return { json: paperProgress(decodeURIComponent(paperProgressMatch[1])) }
    }
    if (paperProgressMatch && paperProgressMatch[2] && method === 'PUT') {
      return {
        json: {
          ...paperProgress(decodeURIComponent(paperProgressMatch[1])),
          read_fraction: request.postDataJSON().furthest_fraction,
        },
      }
    }
    return null
  })
  paperFixture(api)

  await open(page)
  await page.locator('.tiptap').waitFor()

  // The outline shows chapter reading progress and quiz status; a quiz opens from its status.
  const trigger = page.getByRole('button', { name: 'Show outline, chapter progress and quizzes' })
  await trigger.hover()
  const quiz1 = page.getByRole('button', { name: 'Chapter 1 quiz: Score 2/3', exact: true })
  const quiz2 = page.getByRole('button', { name: 'Chapter 2 quiz: Done 1/3', exact: true })
  const quiz3 = page.getByRole('button', { name: 'Chapter 3 quiz: Not done', exact: true })
  await expect(quiz1, 'first chapter status shows the completed quiz score').toBeVisible()
  await expect(quiz2, 'second chapter status shows partial progress').toBeVisible()
  await expect(quiz3, 'third chapter has no quiz yet').toBeVisible()
  const summary = page.locator('[data-rail-sum]')
  await expect(summary, 'outline summary counts read chapters and finished quizzes').toContainText('Read 1/3 chapters')
  await expect(summary).toContainText('Quizzes 1/3')
  const rail = page.locator('[data-rail-list]')
  await expect(rail.getByRole('button', { name: /Second chapter/ })).toContainText('40%')
  await expect(rail.getByRole('button', { name: /Third chapter/ })).toContainText('Unread')

  await quiz1.click()
  await expect(trigger, 'opening a quiz closes the outline').toHaveAttribute('aria-expanded', 'false')
  const quizPanel = page.getByRole('region', { name: 'Chapter 1 quiz', exact: true })
  await expect(quizPanel, 'the quiz expands at the chapter end').toBeVisible()
  await expect(quizPanel.getByRole('group', { name: 'Quiz questions' }), 'quiz questions are shown').toBeVisible()
  await quizPanel.getByRole('button', { name: 'Collapse quiz', exact: true }).click()
  await expect(quizPanel, 'collapsing the quiz removes it from the chapter end').toHaveCount(0)

  // Hovering a note row shows its study card.
  const sidebar = page.locator('[data-panel="notes"]')
  const otherRow = sidebar.locator(`[data-row="${otherId}"]`)
  await otherRow.hover()
  const card = page.locator('[data-library-card]')
  await expect(card, 'hovering another note shows its study card').toBeVisible()
  await expect(card.getByRole('progressbar'), 'the card draws both progress rings').toHaveCount(2)
  await expect(card).toContainText('Read 1/3 chapters')
  await expect(card).toContainText('Quizzes 1/3')
  await expect(card).toContainText('Score 2/3')
  await expect(card).toContainText('Last read Second chapter · 40%')
  await page.keyboard.press('Escape')
  await expect(card, 'Escape closes the study card').toHaveCount(0)

  // The reading bar thickens near the pointer and never takes pointer events.
  const bar = page.getByRole('progressbar', { name: 'Reading progress' }).first()
  await bar.waitFor({ state: 'attached' })
  const barInfo = async () =>
    bar.evaluate((element) => {
      const track = element.firstElementChild
      const label = element.querySelector('[data-reading-bar-label]')
      const rect = element.getBoundingClientRect()
      return {
        hot: element.getAttribute('data-hot'),
        height: track.getBoundingClientRect().height,
        labelOpacity: label ? getComputedStyle(label).opacity : null,
        pointerEvents: getComputedStyle(element).pointerEvents,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      }
    })
  const rest = await barInfo()
  assert.equal(rest.hot, null)
  assert.equal(rest.height, 2)
  assert.equal(rest.pointerEvents, 'none')
  assert.equal(rest.rect.height, 0)
  const hit = await page.evaluate(({ x, y }) => {
    const element = document.elementFromPoint(x, y)
    return Boolean(element?.closest('[role="progressbar"]'))
  }, { x: rest.rect.x + rest.rect.width / 2, y: rest.rect.y + 1 })
  assert.equal(hit, false, 'the progressbar does not catch hits on the line')
  await page.mouse.move(rest.rect.x + rest.rect.width / 2, rest.rect.y + 1)
  await expect.poll(async () => (await barInfo()).hot, 'hovering the bar makes it hot').toBe('true')
  await expect
    .poll(async () => (await barInfo()).height, 'the bar thickens on hover')
    .toBeGreaterThan(rest.height)
  await expect.poll(async () => (await barInfo()).labelOpacity, 'the percentage label appears').toBe('1')
  assert.equal((await barInfo()).pointerEvents, 'none')
  const noteTools = page.getByRole('toolbar', { name: 'Note tools' })
  const highlightTool = noteTools.getByRole('button', { name: 'Highlight', exact: true })
  await highlightTool.click()
  await expect(highlightTool, 'a toolbar button still works while the bar is active').toHaveAttribute('aria-pressed', 'true')
  await highlightTool.click()
  await page.mouse.move(700, 500)

  // Unified search finds hits in this note, opens the find bar and steps to the next hit.
  const QUERY = 'expected value'
  await page.keyboard.press('Control+k')
  const dialog = page.getByRole('dialog', { name: 'Quick switcher' })
  await dialog.waitFor()
  await dialog.getByRole('combobox', { name: 'Quick switcher' }).fill(QUERY)
  const documentHeading = dialog.getByText(/^This document \(\d+ matches\)$/)
  await documentHeading.waitFor()
  const total = Number((await documentHeading.innerText()).match(/\((\d+) matches\)/)[1])
  assert.ok(total >= 2, 'the query has several hits in the note: ' + total)
  await dialog.getByRole('option', { name: 'View all in this document', exact: true }).click()
  const findBar = page.getByRole('search', { name: 'Find in note' })
  await findBar.waitFor()
  const findStatus = findBar.getByRole('status')
  await expect(findStatus, 'the find bar starts on the first hit').toHaveText(`1 of ${total}`)
  await findBar.getByRole('button', { name: 'Next match', exact: true }).click()
  await expect(findStatus, 'Next match advances to the next hit').toHaveText(`2 of ${total}`)
  await page.keyboard.press('Escape')
  await expect(findBar).toHaveCount(0)

  // The paper page offers the same unified search for the open paper.
  await page.goto('/paper-reader?paper=' + PAPER_TASK)
  await page.getByTestId('paper-reader-markdown-content').waitFor({ timeout: 30_000 })
  await page
    .getByTestId('paper-reader-markdown-statusbar')
    .getByRole('button', { name: 'Search', exact: true })
    .click()
  const paperDialog = page.getByRole('dialog', { name: 'Quick switcher' })
  await paperDialog.waitFor()
  await paperDialog.getByRole('combobox', { name: 'Quick switcher' }).fill('glucose')
  const paperDocumentHeading = paperDialog.getByText(/^This document \(\d+ matches\)$/)
  await paperDocumentHeading.waitFor()
  const paperTotal = Number((await paperDocumentHeading.innerText()).match(/\((\d+) matches\)/)[1])
  assert.ok(paperTotal >= 2, 'the query has several hits in the paper: ' + paperTotal)
  await paperDialog.getByRole('option', { name: 'View all in this document', exact: true }).click()
  const paperFind = page.getByRole('search', { name: 'Find in paper' })
  await paperFind.waitFor()
  const paperStatus = paperFind.getByRole('status')
  await expect(paperStatus, 'the paper find bar starts on the first hit').toHaveText(`1 of ${paperTotal}`)
  await paperFind.getByRole('button', { name: 'Next match', exact: true }).click()
  await expect(paperStatus, 'Next match advances in the paper too').toHaveText(`2 of ${paperTotal}`)
  await page.keyboard.press('Escape')
  await expect(paperFind).toHaveCount(0)
}
