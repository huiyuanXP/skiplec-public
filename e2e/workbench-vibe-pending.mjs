import assert from 'node:assert/strict'
import { createNote, modelCatalogFor, workbenchResponse } from './workbench-fixture.mjs'
import { installVibeModel, reply } from './workbench-vibe-model.mjs'

const MODELS = [
  { id: 'smoke-model', name: 'Smoke model' },
  { id: 'second-model', name: 'Second model' },
]
const TERM = 'MedianQA257'
const POINT = {
  id: '00000000-0000-4000-8000-000000000257',
  term: TERM,
  kind: 'concept',
  mastery: 0,
  needs_attention: true,
  definition: 'The middle value in sorted order.',
  version: 'v1',
}
const QUESTION = 'Why does QA257 sort the values first?'
const ANSWER = 'Sorting puts the middle value in the middle place.'
const box = (x, label) =>
  `<g><rect x="${x}" y="30" width="120" height="60" fill="none" stroke="currentColor"/>` +
  `<text x="${x + 60}" y="66" text-anchor="middle" font-size="20">${label}</text></g>`
const EXPLANATION = {
  mode: 'draw',
  summary: 'The TLB caches recent page translations.',
  diagram: {
    title: 'Address translation',
    alt: 'CPU → TLB',
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120">${box(20, 'CPU')}${box(180, 'TLB')}</svg>`,
  },
  steps: [],
  model: MODELS[0].id,
  created_at: '2026-01-01T00:00:00Z',
  stale: false,
}

/** A response held back until `release`; `arrived` resolves when the page asks for it. */
function hold() {
  const held = {}
  held.arrived = new Promise((resolve) => (held.arrive = resolve))
  held.released = new Promise((resolve) => (held.release = resolve))
  held.pass = () => {
    held.arrive()
    return held.released
  }
  return held
}

/** The API of the notes this scenario studies. `reads` decides how a tree is read, by note or point id. */
function studyApi(api, notes) {
  const reads = new Map()
  const trees = new Map()
  const explanations = new Map()
  const deleted = []
  api(async (input) => {
    const { method, path, request } = input
    if (method === 'GET' && path === '/api/html_notes/list') {
      const listed = notes.filter((entry) => !deleted.includes(entry.taskId))
      return { json: listed.flatMap((entry) => workbenchResponse(entry, input).json) }
    }
    if (method === 'GET' && path === '/api/config/endpoints') {
      const { json } = workbenchResponse(notes[0], input)
      const model_ids = MODELS.map((model) => model.id)
      return { json: { ...json, endpoints: json.endpoints.map((endpoint) => ({ ...endpoint, model_ids })) } }
    }
    if (method === 'GET' && path === '/api/config/endpoints/smoke/models') return { json: { models: MODELS } }
    if (method === 'GET' && path === '/api/settings/model-catalog') {
      const { json } = workbenchResponse(notes[0], { ...input, path: '/api/config/endpoints' })
      const model_ids = MODELS.map((model) => model.id)
      return { json: modelCatalogFor(json.endpoints.map((endpoint) => ({ ...endpoint, model_ids }))) }
    }
    if (method === 'POST' && path === '/api/knowledge/match') {
      const start = request.postDataJSON().text.indexOf(TERM)
      const matches = start < 0 ? [] : [{ point: POINT, occurrences: [{ start, end: start + TERM.length }] }]
      return { json: { point_count: 1, matches } }
    }
    if (method === 'GET' && path === '/api/knowledge/points/' + POINT.id) return { json: { ...POINT, answers: [] } }
    if (method === 'POST' && path === '/api/operations/source.document_context') {
      const content = 'A TLB caches page translations.'
      return {
        json: {
          content,
          items: [{ source: 'markdown', label: 'note.md', text: content, page: null, block_id: null }],
          truncated: false,
          next_offset: null,
        },
      }
    }
    if (method === 'GET' && path === '/api/paper_reader/list') return { json: [] }
    if (method === 'GET' && path === '/api/paper_reader/settings/translation-options') {
      return {
        json: {
          translate_tables: true,
          translate_mineru_non_translatable_text: true,
          table_skip_word_threshold: 3,
          force_translate_table_header_edges: true,
        },
      }
    }
    const [, kind, id] = /^\/api\/vibe-study\/(notes|points)\/([^/]+)\/tree$/.exec(path) ?? []
    if (id) {
      const owner = kind === 'notes' ? { task_id: id } : { point_id: id }
      if (method === 'PUT') {
        const { base_version, nodes } = request.postDataJSON()
        trees.set(id, { version: base_version + 1, nodes })
      } else {
        const refusal = await reads.get(id)?.()
        if (refusal) return refusal
      }
      return { json: { ...owner, ...(trees.get(id) ?? { version: 0, nodes: [] }) } }
    }
    const entry = notes.find((candidate) => path.split('/').includes(candidate.taskId))
    if (!entry) return
    if (method === 'DELETE' && path === '/api/html_notes/task/' + entry.taskId) {
      deleted.push(entry.taskId)
      return { json: { success: true, restorable: true } }
    }
    if (method === 'GET' && path.endsWith('/retell')) return { json: { task_id: entry.taskId, entries: [] } }
    if (method === 'GET' && path.endsWith('/explanation') && explanations.has(entry.taskId)) {
      return { json: explanations.get(entry.taskId) }
    }
    return workbenchResponse(entry, input)
  })
  return { reads, trees, explanations }
}

/** Requests made while Vibe Study is still waiting for something, and quick trips to another page and back. */
export default async function vibePending({ page, api, navigate, checkpoint }) {
  const [learned, asking, drawn, trip, removed] = ['learn', 'ask', 'diagram', 'trip', 'delete'].map((name) =>
    createNote('pending-' + name),
  )
  learned.content = `# ${learned.title}\n\nLearn **${TERM}** here.\n`
  const { reads, trees, explanations } = studyApi(api, [learned, asking, drawn, trip, removed])
  explanations.set(drawn.taskId, EXPLANATION)
  const model = await installVibeModel(page)

  const panel = page.getByRole('region', { name: 'Vibe Study', exact: true })
  const notesPanel = page.getByRole('region', { name: 'Notes', exact: true })
  const tab = (id) => page.getByRole('navigation', { name: 'Workspace' }).locator(`[data-app-tab="${id}"]`)
  /** A fresh page load, so each step starts with an empty Vibe Study runtime. */
  const openNote = async ({ taskId }) => {
    await navigate(page, () => page.goto('/html-notes?note=' + taskId + '&panel=vibe'))
    await panel.waitFor()
  }
  const leave = async () => {
    await tab('paper-reader').click()
    await page.waitForURL('**/paper-reader**')
    await panel.waitFor({ state: 'detached' })
    await page.getByText('No papers yet. Upload a PDF to start reading here.').waitFor()
  }
  const comeBack = async ({ taskId }) => {
    await tab('html-notes').click()
    await page.waitForURL((url) => url.pathname === '/html-notes' && url.searchParams.get('note') === taskId)
    await panel.waitFor()
  }
  /** Finishes the only run and checks that its answer is the only card kept. */
  const finishOnlyRun = async (treeId, title) => {
    const card = panel.getByRole('article', { name: title, exact: true })
    await card.waitFor()
    await model.send(0, reply('<answer>' + ANSWER + '</answer>'), true)
    await card.getByText(ANSWER).waitFor()
    await card.getByRole('button', { name: 'Delete branch' }).waitFor()
    assert.equal(await model.requests(), 1, 'the request runs once')
    assert.deepEqual(trees.get(treeId)?.nodes.map((node) => node.answer), [ANSWER])
  }

  async function deepLearnKeepsItsModel() {
    const read = hold()
    reads.set(POINT.id, read.pass)
    await openNote(learned)
    await page.waitForFunction(
      (term) => [...(CSS.highlights.get('knowledge-term') ?? [])].some((range) => range.toString() === term),
      TERM,
    )
    await page.locator('.tiptap').getByText(TERM, { exact: true }).click()
    await page.getByRole('dialog', { name: TERM }).getByRole('button', { name: 'Vibe Study' }).click()
    await read.arrived
    await panel.getByRole('button', { name: /^smoke-model/ }).click()
    await page.getByRole('combobox', { name: 'Search models' }).waitFor()
    await page.getByRole('option', { name: 'second-model', exact: true }).click()
    await panel.getByRole('button', { name: /^second-model/ }).waitFor()
    await checkpoint('vibe-pending-model-switched')
    read.release()
    await model.asked(1)
    assert.equal((await model.body(0)).model.id, MODELS[0].id, 'the run uses the model chosen when it was asked for')
    await finishOnlyRun(POINT.id, TERM)
    await checkpoint('vibe-pending-model-kept')
  }

  async function questionOutlivesFailedRead() {
    reads.set(asking.taskId, () => ({ status: 503, json: { detail: 'Study tree unavailable' } }))
    await openNote(asking)
    await panel.getByRole('tab', { name: 'Deep dive' }).click()
    await panel.getByRole('button', { name: 'Reload', exact: true }).waitFor()
    await panel.getByRole('tab', { name: 'Explain' }).click()
    const question = panel.getByRole('textbox', { name: 'Ask about this note' })
    await question.fill(QUESTION)
    await question.press('Enter')
    await panel.getByRole('button', { name: 'Reload', exact: true }).waitFor()
    await checkpoint('vibe-pending-question-unsent')
    assert.equal(await panel.getByText(QUESTION, { exact: true }).count(), 1, 'the unsent question stays in view')
    assert.equal(await panel.getByText('Reload to send this question.', { exact: true }).count(), 1)
    assert.equal(await model.requests(), 0)
    await leave()
    reads.delete(asking.taskId)
    await comeBack(asking)
    await model.asked(1, 'the question is sent once the tree can be read')
    assert.ok(JSON.stringify((await model.body(0)).context).includes(QUESTION), 'the run answers the question')
    await finishOnlyRun(asking.taskId, QUESTION)
    await checkpoint('vibe-pending-question-sent')
  }

  async function diagramClickOutlivesPanel() {
    const read = hold()
    reads.set(drawn.taskId, read.pass)
    await openNote(drawn)
    await read.arrived
    await panel.getByRole('button', { name: 'Explore TLB' }).first().click()
    await panel.getByRole('tab', { name: 'Deep dive', selected: true }).waitFor()
    await checkpoint('vibe-pending-diagram-clicked')
    await leave()
    const answered = page.waitForResponse((response) => response.url().endsWith(`/notes/${drawn.taskId}/tree`))
    read.release()
    await answered
    await comeBack(drawn)
    await model.asked(1, 'the click on the diagram runs once')
    await finishOnlyRun(drawn.taskId, 'TLB')
    await checkpoint('vibe-pending-diagram-answered')
  }

  async function quickTripKeepsPanelOpen() {
    const stillOpen = async (when) => {
      await page
        .waitForURL((url) => url.pathname === '/html-notes' && url.searchParams.get('panel') === 'vibe')
        .catch((error) => {
          if (error.name !== 'TimeoutError') throw error
        })
      const shown = { panel: new URL(page.url()).searchParams.get('panel'), visible: await panel.isVisible() }
      assert.deepEqual(shown, { panel: 'vibe', visible: true }, when + ': ' + page.url())
    }
    const pageScript = /\/frontend\/pages\/PaperReader\/index\.ts/
    const script = hold()
    await page.route(pageScript, async (route) => {
      await script.pass()
      await route.continue()
    })
    await openNote(trip)
    await tab('paper-reader').click()
    // The notes page stays mounted, hidden, until the script of the papers page is there.
    await script.arrived
    await checkpoint('vibe-pending-papers-loading')
    await tab('html-notes').click()
    await stillOpen('back before the papers page loaded')
    await checkpoint('vibe-pending-quick-return')

    const entries = await page.evaluate(() => history.length)
    await tab('html-notes').click()
    await page.waitForFunction((before) => history.length > before, entries)
    await stillOpen('Notes chosen on the notes page')
    const loaded = page.waitForResponse((response) => pageScript.test(response.url()))
    script.release()
    await loaded
    await stillOpen('after the papers page loaded')
    await page.unroute(pageScript)
    await checkpoint('vibe-pending-notes-again')
  }

  async function deletedNoteStopsItsRun() {
    await openNote(removed)
    await panel.getByRole('button', { name: 'Explain this note' }).click()
    await model.asked(1)
    await model.send(0, reply('<summary>' + EXPLANATION.summary + '</summary>').slice(0, 3))
    await panel.getByText(EXPLANATION.summary).waitFor()
    assert.equal(await model.aborted(0), false)
    await checkpoint('vibe-pending-before-delete')
    const row = notesPanel.getByRole('button', { name: removed.title, exact: true })
    await row.hover()
    await notesPanel.getByRole('button', { name: 'More actions for ' + removed.title, exact: true }).click()
    await page.getByRole('menuitem', { name: 'Delete Note: ' + removed.title, exact: true }).click()
    await page.getByRole('button', { name: 'Delete', exact: true }).click()
    await row.waitFor({ state: 'detached' })
    await checkpoint('vibe-pending-deleted')
    assert.equal(await model.aborted(0), true, 'deleting the note stops its run')
    assert.equal(await model.requests(), 1)
  }

  for (const step of [
    deepLearnKeepsItsModel,
    questionOutlivesFailedRead,
    diagramClickOutlivesPanel,
    quickTripKeepsPanelOpen,
    deletedNoteStopsItsRun,
  ]) {
    await step()
  }
}
