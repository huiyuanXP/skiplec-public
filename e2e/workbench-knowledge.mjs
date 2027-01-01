import assert from 'node:assert/strict'
import { workbenchResponse } from './workbench-fixture.mjs'

// A second, unmastered term proves the scan has painted even when the target is gone.
async function waitForHighlights(page, expected, name = 'knowledge-term') {
  await page.waitForFunction(({ terms, name }) => {
    const ranges = Array.from(CSS.highlights.get(name) ?? [])
    return (
      ranges.length === terms.length &&
      terms.every((term) =>
        ranges.some((range) => range.toString() === term && range.getBoundingClientRect().width > 0),
      )
    )
  }, { terms: expected, name })
}

// The same thresholds as backend app/learning/mastery.py.
const masteryLevel = (mastery) => (mastery < 60 ? 'low' : mastery < 100 ? 'partial' : 'mastered')
// The same rule as backend app/learning/scheduling.py.
const needsAttention = ({ mastery, next_review_at }) =>
  mastery < 100 || (next_review_at != null && Date.parse(next_review_at) <= Date.now())
const withLevel = (point) => ({
  ...point,
  mastery_level: masteryLevel(point.mastery),
  needs_attention: needsAttention(point),
})

const term = 'MedianQA52'
const id = '00000000-0000-4000-8000-000000000052'
const points = '/api/knowledge/points'
const endpoint = `${points}/${id}`
const definition = [
  'The median is the middle value in sorted order.',
  'When the number of observations is even, take the arithmetic mean of the two middle values.',
  'Changing the largest observation to a larger value usually leaves the median unchanged.',
].join(' ')
const edited = 'The middle value of an ordered sample.'
const explanation = {
  id: '00000000-0000-4000-8000-000000000053',
  text: 'Sorting 9, 3 and 7 gives 3, 7 and 9. The median is 7.',
  summary: 'Sorting 9, 3 and 7 gives 3, 7 and 9.',
  created_at: '2026-01-01T00:00:00Z',
  stale: false,
  has_previous: false,
}
const stem = 'What is the median of 8, 1 and 3?'
const answer = 'Sort the values first. The middle of 1, 3 and 8 is 3.'
const control = {
  id: '00000000-0000-4000-8000-000000000051',
  term: 'QuartileQA52',
  kind: 'concept',
  mastery: 0,
}

function knowledgeApi(note) {
  let point
  let answers = []
  let stored = null
  let undo
  const generation = Promise.withResolvers()
  const posted = Promise.withResolvers()
  const posts = []
  const overrides = []
  const listQueries = []
  const handle = async ({ path, method, request }) => {
    if (method === 'POST' && path === `/api/knowledge/notes/${note.taskId}/suggestions`) {
      return { json: { state: 'idle', job_id: null } }
    }
    if (method === 'POST' && path === points) {
      assert.equal(point, undefined, 'Only one knowledge point should be added')
      const { submission_id, ...draft } = request.postDataJSON()
      assert.ok(typeof submission_id === 'string' && submission_id, 'Creating carries a submission id')
      assert.deepEqual(draft, { term, definition, kind: 'concept', source_task_id: note.taskId })
      point = {
        id,
        ...draft,
        course_id: null,
        version: 'v1',
        mastery: 0,
        mastery_source: 'computed',
        review_step: 0,
        next_review_at: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      }
      return { status: 201, json: withLevel(point) }
    }
    if (method === 'POST' && path === '/api/knowledge/match') {
      const { text, task_id } = request.postDataJSON()
      assert.equal(task_id, note.taskId)
      const known = point ? [control, point] : [control]
      const matches = known.flatMap((knownPoint) => {
        const { id, term, kind, mastery } = knownPoint
        const start = text.indexOf(term)
        if (start < 0) return []
        return [
          {
            point: { id, term, kind, mastery, needs_attention: needsAttention(knownPoint) },
            occurrences: [{ start, end: start + term.length }],
          },
        ]
      })
      return { json: { point_count: known.length, matches, suggestion_count: 0, suggestions: [] } }
    }
    if (method === 'GET' && path === points) {
      listQueries.push(Object.fromEntries(new URL(request.url()).searchParams))
      return {
        json: {
          items: [{ ...withLevel(point), definition_excerpt: point.definition, last_answered_at: null }],
          total: 1,
          limit: 25,
          offset: 0,
        },
      }
    }
    if (method === 'GET' && path === `/api/knowledge-map/points/${id}/notes`) {
      const source = { task_id: note.taskId, title: note.title, is_source: true, count: 1, sections: [] }
      return { json: { notes: [source], truncated: false, index_building: false } }
    }
    if (method === 'GET' && path === endpoint) {
      return {
        json: {
          ...withLevel(point),
          answers,
          answers_truncated: false,
          explanation: stored,
          explanation_unavailable: false,
          explaining: false,
          changes: [],
        },
      }
    }
    if (method === 'PATCH' && path === endpoint) {
      const changes = request.postDataJSON()
      assert.deepEqual(changes, { base_version: point.version, definition: edited })
      point = { ...point, definition: changes.definition, version: 'v2' }
      if (stored) stored = { ...stored, stale: true }
      return { json: { ...withLevel(point), change_id: 'change52' } }
    }
    if (method === 'POST' && path === endpoint + '/explanation') {
      posts.push(request.postDataJSON())
      posted.resolve()
      await generation.promise
      stored = explanation
      return { json: stored }
    }
    if (method === 'GET' && path === '/api/knowledge/reviews/due') {
      const card = point && {
        review_id: 'review52',
        card_version: point.version,
        is_new: false,
        point: withLevel(point),
      }
      return { json: { items: card ? [card] : [], course_id: null, limit: 50 } }
    }
    if (method === 'GET' && path === '/api/knowledge/reviews/stats') {
      return {
        json: {
          timezone: 'UTC',
          today: new Date().toISOString().slice(0, 10),
          current_streak: 0,
          longest_streak: 0,
          total_reviews: 1,
          days: [],
        },
      }
    }
    if (method === 'GET' && path === `/api/vibe-study/points/${id}/tree`) {
      const root = {
        id: 'median52',
        parent_id: null,
        anchor_text: term,
        answer,
        model: 'smoke',
        diagram: null,
        created_at: '2026-01-01T00:00:00Z',
      }
      return { json: { point_id: id, version: 1, nodes: [root] } }
    }
    if (method === 'POST' && path === endpoint + '/mastery') {
      const { action } = request.postDataJSON()
      overrides.push(action)
      if (overrides.length === 1) return { status: 503, json: { detail: 'Mastery temporarily unavailable' } }
      if (action === 'reset') answers = answers.map((a) => ({ ...a, counts_toward_mastery: false }))
      const mastered = action === 'mark_mastered'
      const { mastery, mastery_source, reset_at = null, review_step, next_review_at } = point
      undo = {
        before: { mastery, mastery_source, reset_at, review_step, next_review_at },
        after: {
          mastery: mastered ? 100 : 0,
          mastery_source: mastered ? 'manual' : 'computed',
          reset_at: mastered ? reset_at : '2026-01-02T00:00:00.123456Z',
          review_step: mastered ? 1 : 0,
          next_review_at: mastered ? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString() : null,
        },
      }
      point = { ...point, ...undo.after }
      return { json: { ...withLevel(point), undo } }
    }
    if (method === 'POST' && path === endpoint + '/mastery/undo') {
      assert.deepEqual(request.postDataJSON(), undo)
      overrides.push('undo')
      point = { ...point, ...undo.before }
      return { json: withLevel(point) }
    }
  }
  return {
    handle,
    posts,
    posted: posted.promise,
    finish: generation.resolve,
    overrides,
    listQueries,
    seedAnswers: () => {
      const mistake = {
        id: 'answer52',
        question_type: 'numeric',
        stem,
        expected_answer: '3',
        user_answer: '8',
        correct: false,
        grade: 'again',
        error_cause: 'misunderstanding',
        answered_at: '2026-01-01T00:00:00Z',
        voided_at: null,
        counts_toward_mastery: true,
      }
      const correct = {
        ...mistake,
        id: 'answer53',
        stem: 'Median of 2, 5 and 9?',
        expected_answer: '5',
        user_answer: '5',
        correct: true,
        grade: 'good',
        error_cause: null,
      }
      answers = [correct, mistake]
      point.mastery = 70
    },
    markDue() {
      point = {
        ...point,
        mastery: 100,
        review_step: 1,
        next_review_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      }
    },
  }
}

const button = (root, name) => root.getByRole('button', { name, exact: true })
const termWord = (page) => page.locator('.tiptap').getByText(term, { exact: true })
const termCard = (page) => page.getByRole('dialog', { name: term, exact: true })
const both = [control.term, term]

async function assertAnswerLines(scope) {
  const yours = scope.getByText('Your answer: 8', { exact: true })
  const correct = scope.getByText('Correct answer: 3', { exact: true })
  await yours.waitFor()
  await correct.waitFor()
  const [first, second] = await Promise.all([yours.boundingBox(), correct.boundingBox()])
  assert.ok(second.y > first.y + 4, 'Your answer and the correct answer are on separate lines')
  assert.ok(Math.abs(second.x - first.x) < 2, 'Both answer lines share the left edge')
}

async function clickTerm(page, offset = 0.25) {
  await waitForHighlights(page, both)
  const word = termWord(page)
  // Alternate hit positions so rapid visits stay single clicks in ProseMirror.
  const { width, height } = await word.boundingBox()
  await word.click({ position: { x: width * offset, y: height / 2 } })
  await termCard(page).getByText(definition, { exact: true }).waitFor()
}

async function hoverTerm(page, checkpoint) {
  const word = termWord(page)
  const card = termCard(page)
  const editor = page.locator('.tiptap')
  await editor.focus()
  await page.keyboard.press('Control+Home')
  await word.hover()
  await page.mouse.move(1, 1)
  // Watch longer than the 300 ms hover delay for both a stray open and a premature close.
  await assert.rejects(card.waitFor({ state: 'visible', timeout: 550 }), { name: 'TimeoutError' })
  await word.hover()
  await card.getByText(definition).waitFor()
  await card.getByText('0%', { exact: true }).waitFor()
  await card.getByText('This action calls a model and generates usage.').waitFor()
  assert.ok(await editor.evaluate((el) => document.activeElement === el), 'Hover preserves the editing focus')
  await card.hover()
  await assert.rejects(card.waitFor({ state: 'hidden', timeout: 550 }), { name: 'TimeoutError' })
  await checkpoint('knowledge-hover')
  await page.mouse.move(1, 1)
  await card.waitFor({ state: 'hidden' })
}

async function touchTerm({ context, baseURL, note, open, checkpoint }, handle) {
  const touch = await context.browser().newContext({
    baseURL, hasTouch: true, viewport: { width: 390, height: 844 }, locale: 'en-US', serviceWorkers: 'block',
  })
  touch.setDefaultTimeout(12_000)
  const errors = []
  const posts = []
  touch.on('weberror', (event) => errors.push(event.error()))
  try {
    await touch.route('**/*', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const path = url.pathname
      const method = request.method()
      try {
        assert.equal(url.origin, baseURL)
        if (!path.startsWith('/api/')) return await route.continue()
        if (method === 'POST' && path === endpoint + '/explanation') {
          posts.push(request.postDataJSON())
          return await route.fulfill(posts.length === 1
            ? { status: 503, json: { detail: 'Explanation storage unavailable' } }
            : { json: explanation })
        }
        const input = { path, method, request, url }
        const response = (await handle(input)) ?? workbenchResponse(note, input)
        assert.ok(response, 'Unexpected touch request: ' + method + ' ' + path)
        await route.fulfill(response)
      } catch (error) {
        errors.push(error)
        await route.abort()
      }
    })
    const page = await touch.newPage()
    await open(page)
    await waitForHighlights(page, both)
    await termWord(page).tap()
    const card = termCard(page)
    const definitionText = card.getByText(definition, { exact: true })
    await definitionText.waitFor()
    const alert = card.getByRole('alert').filter({ hasText: 'Explanation storage unavailable' })
    await alert.waitFor()
    await definitionText.waitFor()
    const retry = button(card, 'Retry')
    await retry.waitFor()
    await button(card, 'Vibe Study').waitFor()
    assert.equal(posts.length, 1, 'Tapping a low-mastery term writes one explanation')
    assert.deepEqual(posts[0], { replaces: null, task_id: note.taskId, language: 'en' })
    assert.ok(await card.evaluate((el) => {
      const { left, top, right, bottom } = el.getBoundingClientRect()
      const root = document.documentElement
      return left >= 0 && top >= 0 && right <= root.clientWidth && bottom <= root.clientHeight &&
        el.scrollWidth <= el.clientWidth && root.scrollWidth <= root.clientWidth
    }), 'The tapped card fits the 390px viewport without horizontal scrolling')
    await checkpoint('knowledge-touch-390', page)
    await checkpoint('knowledge-explanation-503', page)

    // Tap another line to close, so the next tap on the term is a single tap instead of a word selection.
    await page.locator('.tiptap h1').tap()
    await card.waitFor({ state: 'hidden' })
    await termWord(page).tap()
    await definitionText.waitFor()
    await alert.waitFor()
    await retry.waitFor()
    await page.waitForTimeout(500)
    assert.equal(posts.length, 1, 'Reopening after a failed write does not send another request')
    await retry.tap()
    await card.getByText(explanation.text).waitFor()
    assert.equal(await card.getByRole('alert').count(), 0)
    assert.equal(posts.length, 2)
    assert.deepEqual(posts[1], posts[0])
    if (errors.length) throw errors[0]
  } finally {
    await touch.close()
  }
}

async function writeOnce({ page, reload, checkpoint, note }, fixture) {
  const card = termCard(page)
  const running = button(card, 'Explaining…')
  const result = card.getByText(explanation.text)
  const status = card.getByText('Writing a detailed explanation…', { exact: true })
  const definitionText = card.getByText(definition, { exact: true })
  const request = page.waitForRequest(
    (r) => r.method() === 'POST' && new URL(r.url()).pathname === endpoint + '/explanation',
  )
  await clickTerm(page)
  try {
    await request
    await fixture.posted
    await status.waitFor()
    await running.waitFor()
    assert.ok(await running.isDisabled(), 'The action stays disabled while the explanation is written')
    assert.equal(await button(card, 'Show full definition').count(), 0, 'A low-mastery term shows the whole definition')
    const lines = await definitionText.evaluate((el) => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight))
    assert.ok(lines > 2.1, `Expected the full definition, got ${lines} lines`)
    assert.ok(
      await definitionText.evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
      'No part of the definition is clipped',
    )
    await running.dblclick({ force: true })
    await page.waitForTimeout(300)
    assert.equal(fixture.posts.length, 1, 'A double click does not write again')
    await checkpoint('knowledge-created')

    await page.keyboard.press('Escape')
    await card.waitFor({ state: 'hidden' })
    await clickTerm(page, 0.75)
    await status.waitFor()
    await page.waitForTimeout(500)
    assert.equal(fixture.posts.length, 1, 'Reopening during the write does not send another request')
  } finally {
    fixture.finish()
  }
  await result.waitFor()
  assert.equal(await button(card, 'Hide explanation').getAttribute('aria-expanded'), 'true')
  assert.deepEqual(fixture.posts, [{ replaces: null, task_id: note.taskId, language: 'en' }])
  await checkpoint('knowledge-explanation')
  await reload(page)
  await clickTerm(page)
  await result.waitFor()
  assert.equal(await status.count(), 0, 'A stored explanation opens without writing again')
  assert.equal(fixture.posts.length, 1, 'Opening the stored explanation reuses the paid result')
  await checkpoint('knowledge-explanation-reloaded')
  await page.keyboard.press('Escape')
  await card.waitFor({ state: 'hidden' })
}

async function resetDuePoint(page) {
  await page.goto('/knowledge?point=' + id)
  await page.getByText('Time to review', { exact: true }).waitFor()
  await button(page, 'Review now').waitFor()
  const evidence = page.locator('details').filter({ hasText: 'Mastery and mistakes' })
  await evidence.locator('summary').click()
  const reset = button(page, 'Reset to not mastered')
  await reset.click()
  const error = page.getByRole('alert').filter({ hasText: 'Mastery temporarily unavailable' })
  await error.waitFor()
  const progress = evidence.getByRole('progressbar', { name: 'Mastery' })
  assert.equal(await progress.getAttribute('aria-valuenow'), '100')
  const mistake = evidence.getByText(stem)
  await mistake.waitFor()

  await reset.click()
  await button(page, 'Mark as mastered').waitFor()
  assert.equal(await progress.getAttribute('aria-valuenow'), '0')
  await mistake.waitFor({ state: 'detached' })
  assert.equal(await error.count(), 0)
}

async function markMastered(card) {
  await button(card, 'More actions').click()
  const action = card.getByRole('menuitem', { name: /Mark as mastered|Reset to not mastered/ })
  assert.equal(await action.innerText(), 'Mark as mastered')
  await action.click()
}

async function keyboardAndNavigation({ page, note, api, checkpoint }) {
  const editor = page.locator('.tiptap')
  const card = termCard(page)
  const paragraph = editor.locator('p').filter({ hasText: term })
  await paragraph.click({ position: { x: 10, y: 10 } })
  await page.keyboard.press('Home')
  await page.keyboard.press('Alt+k')
  await card.getByText(edited).waitFor()
  assert.ok(await card.evaluate((el) => el.contains(document.activeElement)), 'Alt+K focuses the card')
  await checkpoint('knowledge-keyboard')
  await page.keyboard.press('Escape')
  await card.waitFor({ state: 'hidden' })
  assert.ok(await editor.evaluate((el) => document.activeElement === el), 'Escape restores editing focus')

  const save = Promise.withResolvers()
  const path = '/api/html_notes/task/' + note.taskId + '/note'
  api(async (input) => {
    if (input.method === 'PUT' && input.path === path) await save.promise
  })
  async function editAndOpen() {
    await page.keyboard.type('Now ')
    assert.equal(await paragraph.innerText(), `Now Compare ${term} with ${control.term}.`)
    await page.keyboard.press('Alt+k')
    await button(card, 'More actions').click()
    await card.getByRole('menuitem', { name: 'Open in Knowledge points' }).click()
  }
  try {
    await Promise.all([
      page.waitForRequest((r) => r.method() === 'PUT' && new URL(r.url()).pathname === path),
      editAndOpen(),
    ])
    await card.getByRole('menu').waitFor({ state: 'hidden' })
    assert.equal(new URL(page.url()).pathname, '/html-notes', 'The note stays open while saving')
  } finally {
    save.resolve()
  }
  await page.waitForURL('/knowledge?point=' + id)
  assert.match(note.content, /Now Compare/)
  await page.getByText(edited, { exact: true }).waitFor()
  await page.getByText(explanation.text).waitFor()
  await checkpoint('knowledge-open')
}

async function suggestedTerms({ page, note, api, open, checkpoint }) {
  const first = {
    id, term, kind: 'concept', definition, aliases: [], definition_source: 'wikipedia',
    source_url: 'https://en.wikipedia.org/wiki/Median',
  }
  const second = {
    ...first, id: control.id, term: control.term, definition: 'A cut point for quarters of a data set.',
    definition_source: 'note', source_url: null,
  }
  const accepted = {
    ...first,
    course_id: null,
    version: 'v1',
    mastery: 0,
    mastery_level: 'low',
    mastery_source: 'computed',
    needs_attention: true,
    review_step: 0,
    next_review_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    source_task_id: note.taskId,
  }
  let active = true
  let ready = false
  let added = false
  let ignored = false
  const decisions = []
  const explanationRequests = []
  api(({ path, method, request }) => {
    if (!active) return
    if (method === 'POST' && path === endpoint + '/explanation') {
      explanationRequests.push(request.postDataJSON())
      return { json: explanation }
    }
    if (method === 'POST' && path === `/api/knowledge/notes/${note.taskId}/suggestions`) {
      assert.deepEqual(request.postDataJSON(), { changed: false })
      return { json: ready ? { state: 'idle', job_id: null } : { state: 'running', job_id: 'scan52' } }
    }
    if (path === '/api/file_parser/task/scan52') {
      ready = true
      return { json: { status: 'completed', progress: 100, current_step: 'done' } }
    }
    if (method === 'POST' && path === '/api/knowledge/match') {
      const { text, task_id } = request.postDataJSON()
      assert.equal(task_id, note.taskId)
      const occurrences = ({ term }) => {
        const start = text.indexOf(term)
        assert.ok(start >= 0)
        return [{ start, end: start + term.length }]
      }
      const matches = added ? [{ point: accepted, occurrences: occurrences(first) }] : []
      const suggestions = ready
        ? [first, second].filter((item) => item === first ? !added : !ignored)
            .map((suggestion) => ({ suggestion, occurrences: occurrences(suggestion) }))
        : []
      return { json: { point_count: matches.length, matches, suggestion_count: suggestions.length, suggestions } }
    }
    if (method === 'POST' && path.endsWith('/decision')) {
      const { decision } = request.postDataJSON()
      const suggestion_id = decision === 'accept' ? first.id : second.id
      assert.equal(path, `/api/knowledge/suggestions/${suggestion_id}/decision`)
      decisions.push(decision)
      if (decision === 'accept') added = true
      else ignored = decision === 'ignore'
      const state = { accept: 'accepted', ignore: 'ignored', restore: 'suggested' }[decision]
      return { json: { suggestion_id, state, point: decision === 'accept' ? accepted : null } }
    }
    if (path === endpoint) {
      assert.ok(added)
      return {
        json: { ...accepted, answers: [], explanation: null, explanation_unavailable: false, explaining: false, changes: [] },
      }
    }
    if (method === 'GET' && path === '/api/knowledge-map/relation-suggestions') {
      return { json: { suggestions: [], running_task_id: null } }
    }
    if (method === 'GET' && path === `/api/knowledge-map/notes/${note.taskId}`) {
      const occurrences = () => [{ task_id: note.taskId, section_id: null, count: 1 }]
      return {
        json: {
          task_id: note.taskId,
          title: note.title,
          course_id: null,
          sections: [],
          points: added
            ? [{
                id: accepted.id,
                term: accepted.term,
                kind: accepted.kind,
                mastery: accepted.mastery,
                needs_attention: accepted.needs_attention,
                definition: accepted.definition,
                definition_source: accepted.definition_source,
                source_url: accepted.source_url,
                in_note: true,
                status: 'new',
                occurrences: occurrences(),
                learned_in: null,
              }]
            : [],
          suggestions: [first, second]
            .filter((item) => item === first ? !added : !ignored)
            .map((suggestion) => ({ ...suggestion, occurrences: occurrences() })),
          suggestions_enabled: true,
          edges: [],
          earlier_truncated: false,
        },
      }
    }
  })
  note.content = `# ${note.title}\n\nCompare **${term}** with **${control.term}**.\n`
  await open(page)
  const suggestions = (terms) => waitForHighlights(page, terms, 'knowledge-suggestion')
  await suggestions(both)
  const styles = await termWord(page).evaluate((element) => {
    const root = document.documentElement
    const initial = root.classList.contains('dark')
    try {
      return [false, true].map((dark) => {
        root.classList.toggle('dark', dark)
        const suggestion = getComputedStyle(element, '::highlight(knowledge-suggestion)')
        const point = getComputedStyle(element, '::highlight(knowledge-term)')
        return {
          decoration: suggestion.textDecorationStyle,
          line: suggestion.textDecorationLine,
          transparent: suggestion.backgroundColor === 'rgba(0, 0, 0, 0)',
          distinct: suggestion.textDecorationColor !== point.textDecorationColor,
        }
      })
    } finally {
      root.classList.toggle('dark', initial)
    }
  })
  for (const style of styles) {
    assert.deepEqual(style, { decoration: 'dotted', line: 'underline', transparent: true, distinct: true })
  }
  // A click opens a pinned suggestion card, so the same card keeps a non-hover opener after accepting.
  await termWord(page).click()
  const card = termCard(page)
  await card.getByRole('link', { name: 'Wikipedia · CC BY-SA 4.0' }).waitFor()
  await checkpoint('knowledge-suggestion')
  await button(card, 'Add to knowledge points').click()
  await waitForHighlights(page, [term])
  await suggestions([control.term])
  await button(card, 'Edit knowledge point').waitFor()
  assert.ok(await card.evaluate((el) => el.contains(document.activeElement)))
  await page.waitForTimeout(700)
  assert.equal(explanationRequests.length, 0, 'Adding a suggested term does not write an explanation')
  await page.keyboard.press('Escape')
  await page.locator('.tiptap').getByText(control.term, { exact: true }).click()
  const next = page.getByRole('dialog', { name: control.term })
  await next.getByText('Definition from your notes').waitFor()
  await button(next, 'Ignore').click()
  await next.waitFor({ state: 'hidden' })
  await suggestions([])
  await page.getByText('Ignored', { exact: true }).waitFor()
  await button(page, 'Undo').click()
  await suggestions([control.term])
  assert.deepEqual(decisions, ['accept', 'ignore', 'restore'])
  await page.locator('[data-panel-icon="map"]').click()
  const mapNode = page.getByRole('treeitem', { name: control.term, exact: true })
  await mapNode.waitFor()
  assert.equal(await mapNode.getAttribute('data-tone'), 'suggested')
  const mapCard = page.getByRole('dialog', { name: control.term, exact: true })
  await mapNode.hover()
  await mapCard.getByText(second.definition).waitFor()
  await checkpoint('knowledge-map-suggestion')
  await button(mapCard, 'Ignore').click()
  await mapNode.waitFor({ state: 'detached' })
  await page.getByText('Ignored', { exact: true }).waitFor()
  await button(page, 'Undo').click()
  await mapNode.waitFor()
  assert.equal(await mapNode.getAttribute('data-tone'), 'suggested')
  assert.deepEqual(decisions, ['accept', 'ignore', 'restore', 'ignore', 'restore'])
  await page.locator('[data-panel-icon="map"]').click()
  await page.locator('[data-panel="map"]').waitFor({ state: 'hidden' })
  active = false
}

async function listView({ page }, fixture) {
  const listQueries = fixture.listQueries
  const filteredQuery = { kind: 'concept', sort: 'term', limit: '25', offset: '0' }
  const waitForList = async (afterCount, predicate, label) => {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const last = listQueries.at(-1)
      if (listQueries.length > afterCount && last && predicate(last)) return last
      await page.waitForTimeout(50)
    }
    throw new Error(`No point list request ${label}: ${JSON.stringify(listQueries.slice(-3))}`)
  }
  const horizontalScroll = () => page.evaluate(() => {
    const main = document.querySelector('main')
    return {
      document: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
      main: main.scrollWidth - main.clientWidth,
    }
  })
  const assertNoHorizontalScroll = async (label) => {
    const widths = await horizontalScroll()
    assert.ok(
      Object.values(widths).every((width) => width <= 0),
      `No horizontal scroll ${label}: ${JSON.stringify(widths)}`,
    )
  }

  const startCount = listQueries.length
  await page.goto('/knowledge')
  await page.getByRole('button', { name: term, exact: true }).waitFor()
  const initial = await waitForList(startCount, (query) => query.kind === undefined, 'for the unfiltered list')
  assert.deepEqual(initial, { sort: 'term', limit: '25', offset: '0' })
  await assertNoHorizontalScroll('at 1440px')

  const beforeFilter = listQueries.length
  await page.getByRole('button', { name: 'Concept', exact: true }).click()
  await page.waitForURL((url) => url.pathname === '/knowledge' && url.searchParams.get('kind') === 'concept')
  await waitForList(beforeFilter, (query) => query.kind === 'concept', 'for the kind filter')
  assert.deepEqual(listQueries.at(-1), filteredQuery)
  const conceptFilter = page.getByRole('button', { name: 'Concept', exact: true })
  assert.equal(await conceptFilter.getAttribute('aria-pressed'), 'true')
  await page.getByRole('button', { name: 'Clear filters', exact: true }).waitFor()

  const beforeReload = listQueries.length
  await page.reload()
  await page.getByRole('button', { name: term, exact: true }).waitFor()
  await waitForList(beforeReload, (query) => query.kind === 'concept', 'after reloading the filtered list')
  assert.equal(new URL(page.url()).search, '?kind=concept')
  assert.equal(await conceptFilter.getAttribute('aria-pressed'), 'true')
  await page.getByRole('button', { name: 'Clear filters', exact: true }).waitFor()
  assert.deepEqual(listQueries.at(-1), filteredQuery, 'Reloading keeps the filter and request parameters')
  await assertNoHorizontalScroll('after reloading at 1440px')

  assert.equal(await page.getByText('1 selected', { exact: true }).count(), 0)
  await page.getByRole('checkbox', { name: `Select: ${term}`, exact: true }).click()
  const selectedText = page.getByText('1 selected', { exact: true })
  await selectedText.waitFor()
  const bar = selectedText.locator('..')
  assert.deepEqual(
    await bar.getByRole('button').evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute('aria-label') || button.textContent.trim()),
    ),
    ['Change kind', 'Move to course', 'Export selected', 'Delete selected', 'Done selecting'],
  )
  await assertNoHorizontalScroll('with the selection bar at 1440px')

  const desktop = page.viewportSize()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForFunction(() => {
    const appBar = document.querySelector('[data-testid="app-bar"]')
    const main = document.querySelector('main')
    if (!appBar || !main) return false
    const app = appBar.getBoundingClientRect()
    const mainRect = main.getBoundingClientRect()
    return app.height > 0 && app.top >= mainRect.bottom - 1
  })
  await selectedText.waitFor()
  const narrow = await page.evaluate(() => {
    const main = document.querySelector('main')
    const appBar = document.querySelector('[data-testid="app-bar"]')
    const status = Array.from(document.querySelectorAll('[role="status"]')).find(
      (element) => element.textContent.trim() === '1 selected',
    )
    if (!main || !appBar || !status) return null
    const barElement = status.parentElement
    const app = appBar.getBoundingClientRect()
    const barRect = barElement.getBoundingClientRect()
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: {
        document: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        body: document.body.scrollWidth - document.body.clientWidth,
        main: main.scrollWidth - main.clientWidth,
      },
      appBar: { top: app.top, bottom: app.bottom, height: app.height },
      bar: {
        position: getComputedStyle(barElement).position,
        left: barRect.left,
        top: barRect.top,
        right: barRect.right,
        bottom: barRect.bottom,
      },
      buttons: Array.from(barElement.querySelectorAll('button')).map((button) => {
        const rect = button.getBoundingClientRect()
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        return {
          name: button.getAttribute('aria-label') || button.textContent.trim(),
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          hit: Boolean(hit && (hit === button || button.contains(hit))),
        }
      }),
    }
  })
  assert.ok(narrow, 'The selection bar is present at 390px')
  assert.ok(
    Object.values(narrow.scroll).every((width) => width <= 0),
    `No horizontal scroll at 390px: ${JSON.stringify(narrow.scroll)}`,
  )
  assert.ok(
    narrow.appBar.bottom >= narrow.viewport.height - 0.5 && narrow.appBar.top >= narrow.viewport.height / 2,
    `The bottom navigation bar sits at the bottom of the 390px viewport: ${JSON.stringify(narrow)}`,
  )
  assert.equal(narrow.bar.position, 'sticky')
  assert.ok(
    narrow.bar.left >= 0 &&
      narrow.bar.right <= narrow.viewport.width &&
      narrow.bar.top >= 0 &&
      narrow.bar.bottom <= narrow.appBar.top + 0.5,
    `The selection bar stays in the viewport above the bottom navigation bar: ${JSON.stringify(narrow)}`,
  )
  assert.deepEqual(
    narrow.buttons.map(({ name }) => name),
    ['Change kind', 'Move to course', 'Export selected', 'Delete selected', 'Done selecting'],
  )
  for (const control of narrow.buttons) {
    assert.ok(
      control.left >= 0 && control.right <= narrow.viewport.width,
      `${control.name} fits the 390px viewport width: ${JSON.stringify(control)}`,
    )
    assert.ok(
      control.top >= 0 && control.bottom <= narrow.appBar.top + 0.5,
      `${control.name} sits inside the viewport above the bottom navigation bar: ${JSON.stringify(control)}`,
    )
    assert.ok(
      control.hit,
      `${control.name} receives the click at its center: ${JSON.stringify(control)}`,
    )
  }
  await page.setViewportSize(desktop)
}

export default async function knowledge(scenario) {
  const { page, open, reload, api, note, checkpoint } = scenario
  await suggestedTerms(scenario)
  const fixture = knowledgeApi(note)
  api(fixture.handle)
  note.content = `# ${note.title}\n\nCompare **${term}** with ${control.term}.\n`
  await page.goto('about:blank')
  await open(page, 'vibe')
  await waitForHighlights(page, [control.term])
  const word = termWord(page)
  await word.dblclick()
  assert.equal(await page.evaluate(() => window.getSelection().toString().trim()), term)
  await page.getByRole('button', { name: 'Save as knowledge point' }).click()
  const form = page.getByRole('dialog', { name: 'Add knowledge point' })
  assert.equal(await form.getByLabel('Term').inputValue(), term)
  await form.getByLabel('Definition').fill(definition)
  await form.getByRole('button', { name: 'Add', exact: true }).click()

  const card = termCard(page)
  const summary = card.locator('summary').filter({ hasText: 'Mastery and mistakes' })
  const evidence = card.locator('details').filter({ hasText: 'Mastery and mistakes' })
  const progress = card.getByRole('progressbar', { name: 'Mastery' })
  await waitForHighlights(page, both)

  await hoverTerm(page, checkpoint)
  assert.equal(fixture.posts.length, 0, 'Hovering a low-mastery term does not write an explanation')

  await touchTerm(scenario, fixture.handle)
  await writeOnce(scenario, fixture)

  fixture.seedAnswers()
  await reload(page)
  await clickTerm(page)
  const preview = card.getByText(definition)
  const lines = await preview.evaluate((el) => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight))
  assert.ok(Math.abs(lines - 2) < 0.1, `Expected a two-line preview, got ${lines}`)
  await button(card, 'Show full definition').waitFor()
  const lastMistake = card.locator('section[aria-label="Last mistake"]')
  await lastMistake.waitFor()
  await lastMistake.getByText(stem).waitFor()
  await assertAnswerLines(lastMistake)
  await lastMistake.getByText('Misunderstanding').waitFor()
  assert.equal(await card.getByText(explanation.text).count(), 0, 'The explanation starts collapsed for partial mastery')
  assert.equal(await button(card, 'Explain in detail').getAttribute('aria-expanded'), 'false')
  await summary.getByText('70%', { exact: true }).waitFor()
  assert.equal(await progress.isVisible(), false)
  assert.equal(await evidence.getByText(stem).isVisible(), false)
  await summary.click()
  assert.equal(await progress.getAttribute('aria-valuenow'), '70')
  assert.ok(await progress.isVisible())
  assert.equal(
    await word.evaluate((el) => getComputedStyle(el, '::highlight(knowledge-term)').textDecorationLine),
    'underline',
  )
  const mistake = evidence.getByRole('listitem')
  await mistake.getByText(stem).waitFor()
  await assertAnswerLines(mistake)
  await mistake.getByText('Misunderstanding').waitFor()
  await checkpoint('knowledge-mistake')
  await button(card, 'Explain in detail').click()
  await card.getByText(explanation.text).waitFor()
  assert.equal(await button(card, 'Hide explanation').getAttribute('aria-expanded'), 'true')
  assert.equal(fixture.posts.length, 1, 'Showing the stored explanation does not call the model')
  await button(card, 'Vibe Study').click()
  await page.getByRole('tab', { name: 'Deep dive', selected: true }).waitFor()
  const panel = page.getByRole('tabpanel')
  await panel.getByRole('button', { name: term, pressed: true }).waitFor()
  await panel.getByText(answer).waitFor()
  await checkpoint('knowledge-branch')

  fixture.markDue()
  await reload(page)
  await waitForHighlights(page, both)
  await clickTerm(page)
  await card.getByText('Time to review', { exact: true }).waitFor()
  await button(card, 'Review now').waitFor()
  await button(card, 'Show full definition').waitFor()
  assert.equal(await card.getByText(explanation.text).count(), 0, 'The explanation starts collapsed for a mastered term')
  assert.equal(await card.locator('section[aria-label="Last mistake"]').count(), 0, 'Only partial mastery shows the last mistake')
  assert.equal(await button(card, 'Explain in detail').getAttribute('aria-expanded'), 'false')
  await checkpoint('knowledge-review-due')
  await Promise.all([
    page.waitForURL('/review'),
    button(card, 'Review now').click(),
  ])
  await page.getByRole('heading', { name: term, exact: true }).waitFor()
  await resetDuePoint(page)
  await open(page, 'vibe')
  await clickTerm(page, 0.75)
  await summary.getByText('0%', { exact: true }).waitFor()
  await summary.click()
  await progress.waitFor()
  assert.equal(await mistake.count(), 0)
  await reload(page)
  await clickTerm(page)
  await markMastered(card)
  await card.waitFor({ state: 'hidden' })
  await waitForHighlights(page, [control.term])
  await page.getByText('Marked as mastered', { exact: true }).waitFor()
  await checkpoint('knowledge-mastered')
  await button(page, 'Undo').click()
  await waitForHighlights(page, both)
  assert.deepEqual(fixture.overrides, ['reset', 'reset', 'mark_mastered', 'undo'])
  await checkpoint('knowledge-undo')
  await clickTerm(page, 0.75)
  await card.getByText(explanation.text).waitFor()
  assert.equal(fixture.posts.length, 1, 'Opening the stored explanation reuses the paid result')
  await button(card, 'Edit knowledge point').click()
  const edit = page.getByRole('dialog', { name: 'Edit knowledge point' })
  await edit.getByLabel('Definition').fill(edited)
  await button(edit, 'Save').click()
  await card.getByText(edited, { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await card.waitFor({ state: 'hidden' })
  await waitForHighlights(page, both)
  await keyboardAndNavigation(scenario)
  assert.equal(fixture.posts.length, 1)
  await listView(scenario, fixture)
}
