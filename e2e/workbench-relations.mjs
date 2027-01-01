import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

const COURSE_ID = 'course-relations'
const TERMS = {
  'p-vector': 'Vector',
  'p-tensor': 'Tensor',
  'p-matrix': 'Matrix',
  'p-determinant': 'Determinant',
  'p-eigenvalue': 'Eigenvalue',
}
const SECTION_OF = {
  'p-vector': 'vectors',
  'p-tensor': 'vectors',
  'p-matrix': 'matrices',
  'p-determinant': 'matrices',
  'p-eigenvalue': 'spectra',
}

const prerequisite = (from_id, to_id) => ({
  kind: 'prerequisite',
  from_id,
  to_id,
  source: 'manual',
  confidence: null,
  quote: null,
})

const keyOf = ({ kind, from_id, to_id }) => `${kind}:${from_id}:${to_id}`
/** Fingerprint of a suggestion's evidence, which a decision sends back. */
const versionOf = ({ confidence, quote }) => `${confidence}:${quote}`

const candidate = (kind, from_id, to_id, confidence, quote, blocked_reason = null) => ({
  kind,
  from_id,
  to_id,
  confidence,
  quote,
  blocked_reason,
})

/** What a search of each scope finds; relations the reader already decided on are left out. */
const CANDIDATES = {
  note: [
    candidate('prerequisite', 'p-matrix', 'p-eigenvalue', 92, 'An Eigenvalue belongs to a Matrix.'),
    candidate('similar', 'p-eigenvalue', 'p-matrix', 64, 'An Eigenvalue summarises what a Matrix does.'),
    candidate('prerequisite', 'p-matrix', 'p-vector', 58, 'A Matrix maps a Vector to a Vector.', 'cycle'),
    candidate('contains', 'p-vector', 'p-determinant', 40, 'Each Vector carries a Determinant.'),
  ],
  course: [
    candidate('prerequisite', 'p-vector', 'p-tensor', 83, 'A Tensor generalises a Vector.'),
    candidate('similar', 'p-determinant', 'p-eigenvalue', 71, 'The Determinant is the product of the Eigenvalue list.'),
  ],
}

/** A stateful stand-in for the map, relation and search endpoints. */
async function relationsApi(page, api, note) {
  const source = { quote_task_id: note.taskId }
  const state = {
    accepted: [
      prerequisite('p-vector', 'p-matrix'),
      {
        kind: 'contains',
        from_id: 'p-matrix',
        to_id: 'p-determinant',
        source: 'model',
        confidence: 88,
        quote: 'Its Determinant is a scalar.',
        ...source,
      },
    ],
    rejected: new Set(),
    /** Removed relations by Trash id. */
    trash: new Map(),
    pending: { note: [], course: [] },
    tasks: [],
    decisions: [],
    prerequisiteWrites: [],
    /** Note map reads answer 503; the client repeats a failed read once, so one failure would not show. */
    mapDown: false,
    /** Suggestion reads answer 503, likewise on every attempt. */
    suggestionsDown: false,
  }
  const decided = (item) => state.rejected.has(keyOf(item)) || state.accepted.some((row) => keyOf(row) === keyOf(item))
  const end = (id) => ({ id, term: TERMS[id] })
  const edges = () =>
    state.accepted.map(({ kind, from_id, to_id, source: by, confidence }) => ({
      kind,
      from_id,
      to_id,
      source: by,
      confidence,
    }))
  const point = (id) => ({
    id,
    term: TERMS[id],
    kind: 'concept',
    course_id: null,
    version: 'v1',
    mastery: 40,
    needs_attention: true,
  })
  const occurrence = (id) => ({ task_id: note.taskId, section_id: SECTION_OF[id], count: 1 })

  const moveToTrash = (row) => {
    const id = `trash-${state.trash.size + 1}`
    state.trash.set(id, row)
    state.accepted = state.accepted.filter((item) => item !== row)
    return id
  }

  // The first write reaches storage but loses its response on the way back to the browser.
  await page.route('**/api/knowledge/points/p-matrix/prerequisites', (route) => {
    const point_id = 'p-matrix'
    const incoming = (row) => row.kind === 'prerequisite' && row.to_id === point_id
    const rows = state.accepted.filter(incoming)
    const current = new Set(rows.map((row) => row.from_id))
    const request = route.request()
    if (request.method() === 'GET') return route.fulfill({ json: { point_id, prerequisite_ids: [...current] } })
    if (request.method() !== 'PUT') return route.fallback()
    const body = request.postDataJSON()
    state.prerequisiteWrites.push(body)
    const base = new Set(body.base_prerequisite_ids)
    const chosen = new Set(body.prerequisite_ids)
    if (!isDeepStrictEqual(current, chosen)) {
      if (!isDeepStrictEqual(current, base)) {
        return route.fulfill({ status: 409, json: { detail: 'The prerequisites changed since they were loaded' } })
      }
      for (const row of rows) if (!chosen.has(row.from_id)) moveToTrash(row)
      for (const from_id of chosen) {
        if (!current.has(from_id)) state.accepted.push(prerequisite(from_id, point_id))
      }
    }
    if (state.prerequisiteWrites.length === 1) return route.abort()
    const trash_ids = [...state.trash]
      .filter(([, row]) => incoming(row) && base.has(row.from_id) && !chosen.has(row.from_id))
      .map(([id]) => id)
    return route.fulfill({ json: { point_id, prerequisite_ids: [...chosen], trash_ids } })
  })

  api(({ path, method, request, url }) => {
    if (method === 'GET' && path === '/api/knowledge/points/p-vector') return { json: point('p-vector') }
    if (method === 'GET' && path === `/api/knowledge-map/notes/${note.taskId}`) {
      if (state.mapDown) return { status: 503, json: { detail: 'Service unavailable' } }
      return {
        json: {
          task_id: note.taskId,
          title: note.title,
          course_id: COURSE_ID,
          sections: ['Vectors', 'Matrices', 'Spectra'].map((title) => ({
            id: title.toLowerCase(),
            title,
            level: 2,
            parent_id: null,
          })),
          points: Object.keys(TERMS).map((id) => ({
            ...point(id),
            definition: `${TERMS[id]} in linear algebra.`,
            definition_source: 'user',
            source_url: null,
            in_note: true,
            status: id === 'p-vector' ? 'reviewed' : 'new',
            occurrences: [occurrence(id)],
            learned_in: null,
          })),
          suggestions: [],
          suggestions_enabled: true,
          edges: edges(),
          earlier_truncated: false,
        },
      }
    }
    if (method === 'GET' && path === `/api/knowledge-map/courses/${COURSE_ID}`) {
      return {
        json: {
          course_id: COURSE_ID,
          name: 'Linear algebra',
          notes: [{ task_id: note.taskId, title: note.title, point_count: 5 }],
          points: Object.keys(TERMS).map((id) => ({
            ...point(id),
            first_task_id: note.taskId,
            occurrences: [occurrence(id)],
          })),
          edges: edges(),
          notes_truncated: false,
        },
      }
    }
    if (method === 'POST' && path === '/api/knowledge-map/relation-searches') {
      const { scope_type } = request.postDataJSON()
      const task = { id: `relation-task-${state.tasks.length + 1}`, scope: scope_type, outcome: null }
      state.tasks.push(task)
      return { status: 202, json: { task_id: task.id, status: 'pending', existing: false } }
    }
    if (method === 'GET' && path === '/api/knowledge-map/relation-suggestions') {
      if (state.suggestionsDown) return { status: 503, json: { detail: 'Service unavailable' } }
      const scope = url.searchParams.get('scope_type')
      const running = state.tasks.find((task) => task.scope === scope && task.outcome === null)
      const suggestions = state.pending[scope].map(({ kind, from_id, to_id, confidence, quote, blocked_reason }) => ({
        kind,
        from: end(from_id),
        to: end(to_id),
        confidence,
        quote,
        note: { task_id: note.taskId, title: note.title },
        blocked_reason,
        version: versionOf({ confidence, quote }),
      }))
      return { json: { suggestions, running_task_id: running?.id ?? null } }
    }
    const cancel = path.match(/^\/api\/file_parser\/task\/(relation-task-\d+)\/cancel$/)
    if (method === 'POST' && cancel) {
      const task = state.tasks.find((item) => item.id === cancel[1])
      task.outcome = 'cancelled'
      return { json: { message: 'Task cancelled' } }
    }
    if (method === 'GET' && path.startsWith('/api/file_parser/task/relation-task-')) {
      const task = state.tasks.find((item) => path.endsWith('/' + item.id))
      const base = { task_id: task.id, type: 'relation_extraction' }
      if (task.outcome === 'cancelled') return { json: { ...base, status: 'cancelled', progress: 0 } }
      if (task.outcome === null) {
        if (task === state.tasks[0]) return { json: { ...base, status: 'pending', progress: 0 } }
        return { json: { ...base, status: 'processing', current_step: 'finding', progress: 45 } }
      }
      if (task.outcome === 'fail') {
        return { json: { ...base, status: 'failed', progress: 45, error_message: 'The model did not answer' } }
      }
      state.pending[task.scope] = CANDIDATES[task.scope].filter((item) => !decided(item))
      return {
        json: {
          ...base,
          status: 'completed',
          current_step: 'completed',
          progress: 100,
          result: { point_count: 5, suggested: state.pending[task.scope].length, sources_truncated: false },
        },
      }
    }
    if (method === 'POST' && path === '/api/knowledge/relations/decisions') {
      const { accept, reject } = request.postDataJSON()
      state.decisions.push({ accept, reject })
      const result = { accepted: [], rejected: [], blocked: [], stale: [] }
      const settle = (ref, outcome, apply) => {
        const { version, ...relation } = ref
        const scopes = Object.values(state.pending)
        const item = scopes.flat().find((row) => keyOf(row) === keyOf(ref) && versionOf(row) === version)
        if (!item) return result.stale.push(relation)
        apply(item)
        result[outcome].push(relation)
        for (const scope of ['note', 'course']) {
          state.pending[scope] = state.pending[scope].filter((row) => !decided(row))
        }
      }
      for (const ref of accept) {
        settle(ref, 'accepted', (item) => state.accepted.push({ ...item, source: 'model', ...source }))
      }
      for (const ref of reject) settle(ref, 'rejected', (item) => state.rejected.add(keyOf(item)))
      return { json: result }
    }
    const relationsOf = path.match(/^\/api\/knowledge\/points\/([^/]+)\/relations$/)
    if (method === 'GET' && relationsOf) {
      const id = relationsOf[1]
      return {
        json: {
          point_id: id,
          relations: state.accepted
            .filter((row) => row.from_id === id || row.to_id === id)
            .map(({ kind, from_id, to_id, source: by, confidence, quote, quote_task_id }) => ({
              kind,
              from: end(from_id),
              to: end(to_id),
              source: by,
              confidence,
              quote,
              quote_task_id: quote_task_id ?? null,
            })),
        },
      }
    }
    const removal = path.match(/^\/api\/knowledge\/relations\/([^/]+)\/([^/]+)\/([^/]+)$/)
    if (method === 'DELETE' && removal) {
      const [, kind, from_id, to_id] = removal
      const key = keyOf({ kind, from_id, to_id })
      const row = state.accepted.find((item) => keyOf(item) === key)
      if (!row) return { status: 404, json: { detail: 'Relation not found' } }
      const trashId = moveToTrash(row)
      return { json: { deleted: true, trash_id: trashId } }
    }
    const restore = path.match(/^\/api\/html_notes\/trash\/knowledge_relation\/([^/]+)\/restore$/)
    if (method === 'POST' && restore) {
      const row = state.trash.get(restore[1])
      if (!row) return { status: 404, json: { detail: 'Trash item not found' } }
      state.trash.delete(restore[1])
      state.accepted.push(row)
      return { json: { success: true } }
    }
    if (method === 'GET' && path === '/api/knowledge/points') {
      const items = Object.keys(TERMS).map((id) => ({
        id,
        term: TERMS[id],
        kind: 'concept',
        definition_excerpt: `${TERMS[id]} in linear algebra.`,
        course_id: null,
        mastery: 40,
        mastery_source: 'computed',
        needs_attention: true,
        review_step: 1,
        next_review_at: null,
        last_answered_at: null,
        updated_at: '2026-01-01T00:00:00Z',
      }))
      return { json: { items, total: items.length, limit: 25, offset: 0 } }
    }
  })

  return {
    state,
    /** End the running search of the newest task. */
    finish: (outcome = 'done') => {
      state.tasks.at(-1).outcome = outcome
    },
  }
}

const line = (page, kind, from, to) => page.locator(`path[data-edge="${kind}"][data-from="${from}"][data-to="${to}"]`)
const mapPoints = ['Vector', 'Tensor', 'Matrix', 'Determinant', 'Eigenvalue']

/** Show every point node: a short panel folds sections, while a taller one already shows them. */
async function expandMap(page) {
  await page.waitForFunction((labels) => {
    if (document.querySelector('button[aria-label="Expand all"]')) return true
    const shown = Array.from(document.querySelectorAll('svg[role="tree"] [role="treeitem"]'))
      .map((node) => node.getAttribute('aria-label'))
    return labels.every((label) => shown.includes(label))
  }, mapPoints)
  const expand = page.getByRole('button', { name: 'Expand all' })
  if (await expand.count()) await expand.click()
}

/** Move off the map so an open node card does not cover the next control. */
async function clearMapCard(page) {
  await page.mouse.move(1, 1)
  await page.waitForFunction(() => document.querySelector('[role="dialog"]') === null)
}

async function toggleTheme(page, dark) {
  await page.getByRole('button', { name: dark ? 'Light' : 'Dark', exact: true }).click()
  await page.waitForFunction((expected) => document.documentElement.classList.contains('dark') === expected, dark)
  // Controls fade to the new colors; a screenshot waits for that.
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => null))))
}

export default async function relations({ page, open, reload, api, note, checkpoint }) {
  const { state, finish } = await relationsApi(page, api, note)
  note.content = [
    `# ${note.title}`,
    '## Vectors',
    'A Vector is an ordered list. A Tensor generalises it.',
    '## Matrices',
    'A Matrix maps a Vector to a Vector. Its Determinant is a scalar.',
    '## Spectra',
    'An Eigenvalue belongs to a Matrix.',
  ].join('\n\n')

  // Note map: search, review, and see the accepted lines. A short panel folds sections to stay
  // readable, so expand them before checking lines between their points.
  await open(page, 'map')
  await expandMap(page)
  const trigger = page.getByRole('button', { name: /^Find relations/ })
  await line(page, 'prerequisite', 'p-vector', 'p-matrix').waitFor({ state: 'attached' })
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: 'Find relations' })
  await dialog.getByText('No suggestions are waiting for your review.').waitFor()
  assert.equal(state.tasks.length, 0, 'Opening the dialog must not call the model')
  await dialog.getByRole('button', { name: 'Find relations' }).click()
  await dialog.getByText('Waiting in line. The search starts when earlier tasks finish.').waitFor()
  await dialog.getByRole('button', { name: 'Cancel search' }).click()
  await dialog.getByText('The search was cancelled.').waitFor()
  assert.equal(state.tasks[0].outcome, 'cancelled')
  await dialog.getByRole('button', { name: 'Search again' }).click()
  await dialog.getByRole('progressbar', { name: 'Looking for relations' }).waitFor()
  await checkpoint('relations-note-progress')

  // A reload while the task runs picks it up again.
  await reload(page)
  await expandMap(page)
  await trigger.click()
  await dialog.getByRole('progressbar', { name: 'Looking for relations' }).waitFor()
  assert.equal(state.tasks.length, 2)
  finish()
  const cycle = dialog.getByRole('button', { name: 'Accept: Matrix is a prerequisite of Vector' })
  await cycle.waitFor()
  assert.equal(await cycle.isDisabled(), true)
  await dialog.getByText('Cannot be accepted: it would create a cycle.').waitFor()
  await checkpoint('relations-note-suggestions')

  // A list that cannot be read again stays on screen, marked as possibly outdated, and takes no decision.
  await page.keyboard.press('Escape')
  await clearMapCard(page)
  state.suggestionsDown = true
  await trigger.click()
  const listOutdated = dialog.getByText('The list could not be updated. It may be out of date.')
  await listOutdated.waitFor()
  for (const name of ['Accept all', 'Accept: Vector contains Determinant', 'Reject: Vector contains Determinant']) {
    assert.equal(await dialog.getByRole('button', { name }).isDisabled(), true, `${name} takes no click`)
  }
  await checkpoint('relations-suggestions-outdated')
  state.suggestionsDown = false
  await dialog.getByRole('button', { name: 'Retry' }).click()
  await listOutdated.waitFor({ state: 'detached' })
  assert.equal(await dialog.getByRole('button', { name: 'Accept all' }).isEnabled(), true)

  // The map cannot be read again after an acceptance: the old map and the open dialog stay.
  state.mapDown = true
  await dialog.getByRole('button', { name: 'Accept: Matrix is a prerequisite of Eigenvalue' }).click()
  const outdated = page.getByText('The map could not be updated. It may be out of date.')
  await outdated.waitFor()
  await dialog.getByRole('button', { name: 'Reject: Vector contains Determinant' }).waitFor()
  assert.equal(await line(page, 'prerequisite', 'p-vector', 'p-matrix').count(), 1)
  await checkpoint('relations-map-refresh-failed-dialog')
  await page.keyboard.press('Escape')
  await checkpoint('relations-map-refresh-failed')
  // The server recovers once Retry has asked: a background re-read that succeeds earlier removes the bar.
  await Promise.all([
    page.waitForRequest((request) => request.url().endsWith(`/api/knowledge-map/notes/${note.taskId}`)),
    page.getByRole('button', { name: 'Retry' }).click(),
  ])
  state.mapDown = false
  await line(page, 'prerequisite', 'p-matrix', 'p-eigenvalue').waitFor({ state: 'attached' })
  assert.equal(await outdated.count(), 0)
  await clearMapCard(page)
  await trigger.click()
  await dialog.getByRole('button', { name: 'Reject: Vector contains Determinant' }).click()
  await dialog.getByText('Vector contains Determinant').waitFor({ state: 'detached' })
  await dialog.getByRole('button', { name: 'Accept: Eigenvalue is similar to Matrix' }).click()
  await line(page, 'similar', 'p-eigenvalue', 'p-matrix').waitFor({ state: 'attached' })
  assert.equal(await cycle.isDisabled(), true)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await trigger.evaluate((element) => element === document.activeElement), true)

  await reload(page)
  await expandMap(page)
  for (const [kind, from, to] of [
    ['prerequisite', 'p-matrix', 'p-eigenvalue'],
    ['similar', 'p-eigenvalue', 'p-matrix'],
    ['contains', 'p-matrix', 'p-determinant'],
  ]) {
    await line(page, kind, from, to).waitFor({ state: 'attached' })
  }
  assert.equal(await line(page, 'contains', 'p-vector', 'p-determinant').count(), 0)
  // Two relations of one pair run apart.
  assert.notEqual(
    await line(page, 'prerequisite', 'p-matrix', 'p-eigenvalue').getAttribute('d'),
    await line(page, 'similar', 'p-eigenvalue', 'p-matrix').getAttribute('d'),
  )
  const legend = page.getByRole('list', { name: 'Legend' })
  await legend.getByText('Similar (dotted line)').waitFor()
  await page.getByRole('treeitem', { name: 'Matrix', exact: true }).click()
  await page.getByRole('list', { name: 'Relations on this map' }).getByText('Contains Determinant').waitFor()
  await clearMapCard(page)
  // The default panel is short; the graph still gets at least half of it. The SVG is scaled by the
  // pan/zoom canvas, so measure the viewport element that holds it.
  const graph = await page.getByRole('tree', { name: `Knowledge map of ${note.title}` }).evaluate((svg) => {
    const viewport = svg.parentElement.parentElement
    return { graph: viewport.clientHeight, panel: viewport.parentElement.parentElement.clientHeight }
  })
  assert.ok(graph.graph >= graph.panel / 2, `The graph is ${graph.graph}px of a ${graph.panel}px panel`)
  await checkpoint('relations-note-map-detail')
  // A taller panel puts every new line in one picture.
  const viewport = page.viewportSize()
  await page.setViewportSize({ width: viewport.width, height: 1200 })
  const resize = await page.getByRole('separator', { name: 'Resize top panel' }).boundingBox()
  await page.mouse.move(resize.x + resize.width / 2, resize.y + resize.height / 2)
  await page.mouse.down()
  await page.mouse.move(resize.x + resize.width / 2, resize.y + 480, { steps: 10 })
  await page.mouse.up()
  await checkpoint('relations-note-map-updated')
  await toggleTheme(page, true)
  await checkpoint('relations-note-map-dark')
  await page.setViewportSize(viewport)
  await clearMapCard(page)
  await trigger.click()
  await dialog.getByRole('button', { name: 'Accept: Matrix is a prerequisite of Vector' }).waitFor()
  assert.equal(await dialog.getByText('Vector contains Determinant').count(), 0)

  // A failed search shows why, and Retry runs another one; the rejected relation stays away.
  await dialog.getByRole('button', { name: 'Find relations' }).click()
  await dialog.getByRole('progressbar').waitFor()
  finish('fail')
  await dialog.getByText('The model did not answer').waitFor()
  await checkpoint('relations-search-failed-dark')
  await dialog.getByRole('button', { name: 'Retry' }).click()
  await dialog.getByRole('progressbar').waitFor()
  finish()
  await dialog.getByText('The search finished.').waitFor()
  assert.equal(await dialog.getByText('Vector contains Determinant').count(), 0)
  assert.equal(state.tasks.length, 4)
  await page.keyboard.press('Escape')
  await clearMapCard(page)
  await toggleTheme(page, false)

  // Course map: the same flow, accepting everything at once.
  await page.goto(`/courses/${COURSE_ID}/map`)
  await line(page, 'contains', 'p-matrix', 'p-determinant').waitFor({ state: 'attached' })
  await trigger.click()
  await dialog.getByRole('button', { name: 'Find relations' }).click()
  await dialog.getByRole('progressbar').waitFor()
  finish()
  await dialog.getByRole('button', { name: 'Accept all' }).click()
  await line(page, 'prerequisite', 'p-vector', 'p-tensor').waitFor({ state: 'attached' })
  await line(page, 'similar', 'p-determinant', 'p-eigenvalue').waitFor({ state: 'attached' })
  await dialog.getByRole('list', { name: 'Suggested relations' }).waitFor({ state: 'detached' })
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Matrix', exact: true }).click()
  await page.getByTestId('course-point-detail').getByText('Requires Vector').waitFor()
  await checkpoint('relations-course-map')
  await toggleTheme(page, true)
  await checkpoint('relations-course-map-dark')
  await toggleTheme(page, false)

  // Removing a relation takes its line off the map; Undo in the same dialog brings it back.
  const detail = page.getByRole('dialog', { name: 'Relations: Matrix' })
  const contains = line(page, 'contains', 'p-matrix', 'p-determinant')
  await page.getByTestId('course-point-detail').getByRole('button', { name: 'Relations', exact: true }).click()
  await detail.getByRole('button', { name: 'Remove: Matrix contains Determinant' }).click()
  await contains.waitFor({ state: 'detached' })
  await checkpoint('relations-removed-undo')
  await detail.getByRole('button', { name: 'Undo: Removed: Matrix contains Determinant' }).click()
  await contains.waitFor({ state: 'attached' })
  await detail.getByText('Matrix contains Determinant', { exact: true }).waitFor()
  assert.equal(state.trash.size, 0)

  const prerequisiteLine = line(page, 'prerequisite', 'p-vector', 'p-matrix')
  const vector = detail.getByText('Vector is a prerequisite of Matrix', { exact: true })
  await vector.waitFor()
  await detail.getByRole('button', { name: 'Edit prerequisites' }).click()
  const editor = page.getByRole('dialog', { name: 'Prerequisites: Matrix' })
  await editor.getByRole('button', { name: 'Remove prerequisite: Vector' }).click()
  await editor.getByRole('button', { name: 'Save' }).click()
  await detail.getByText('Matrix contains Determinant', { exact: true }).waitFor()
  assert.equal(await vector.count(), 0)
  await prerequisiteLine.waitFor({ state: 'detached' })
  const write = { base_prerequisite_ids: ['p-vector'], prerequisite_ids: [] }
  assert.deepEqual(state.prerequisiteWrites, [write, write])
  assert.equal(state.trash.size, 1)
  await detail.getByRole('button', { name: 'Undo: Removed prerequisites: Vector' }).click()
  await vector.waitFor()
  await prerequisiteLine.waitFor({ state: 'attached' })
  assert.equal(state.trash.size, 0)
  await page.keyboard.press('Escape')

  // Knowledge page: every relation of a point, and removing one.
  const openRelations = async (name) => {
    await page.getByRole('button', { name: `More actions: ${name}`, exact: true }).click()
    await page.getByRole('menuitem', { name: 'Relations', exact: true }).click()
  }
  await page.goto('/knowledge')
  await openRelations('Matrix')
  await detail.getByText('Matrix contains Determinant').waitFor()
  await detail.getByText('Suggested by the model, confidence 92%').waitFor()
  await checkpoint('relations-knowledge-detail')
  await detail.getByRole('button', { name: 'Remove: Matrix contains Determinant' }).click()
  await detail.getByText('Matrix contains Determinant', { exact: true }).waitFor({ state: 'detached' })
  assert.equal(state.accepted.some((row) => row.kind === 'contains'), false)
  await page.keyboard.press('Escape')
  await toggleTheme(page, true)
  await openRelations('Matrix')
  await detail.getByText('Eigenvalue is similar to Matrix').waitFor()
  await checkpoint('relations-knowledge-detail-dark')
}
