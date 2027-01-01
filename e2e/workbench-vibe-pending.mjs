import assert from 'node:assert/strict'
import { createNote } from './workbench-fixture.mjs'
import { vibeTurns } from './workbench-vibe-turns.mjs'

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
const svgBox = (x, label) =>
  `<g><rect x="${x}" y="30" width="120" height="60" fill="none" stroke="currentColor"/>` +
  `<text x="${x + 60}" y="66" text-anchor="middle" font-size="20">${label}</text></g>`
const EXPLANATION = {
  mode: 'draw',
  summary: 'The TLB caches recent page translations.',
  diagram: {
    title: 'Address translation',
    alt: 'CPU → TLB',
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120">${svgBox(20, 'CPU')}${svgBox(180, 'TLB')}</svg>`,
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

/** Requests made while Vibe Study is still waiting for something, and quick trips to another page and back. */
export default async function vibePending({ page, api, navigate, checkpoint }) {
  const [learned, asking, drawn, trip, removed] = ['learn', 'ask', 'diagram', 'trip', 'delete'].map((name) =>
    createNote('pending-' + name),
  )
  learned.content = `# ${learned.title}\n\nLearn **${TERM}** here.\n`
  const vibe = vibeTurns(api, { notes: [learned, asking, drawn, trip, removed], points: [POINT], models: MODELS })
  vibe.seedExplanation(drawn.taskId, EXPLANATION)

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
  const treeOf = (id) => (id === POINT.id ? vibe.tree('point', POINT.id) : vibe.tree('note', id))
  /** Finishes the only turn and checks that its answer is the only card kept. */
  const finishOnlyRun = async (treeId, title, turn, taskId) => {
    const card = panel.getByRole('article', { name: title, exact: true })
    await card.waitFor()
    turn.push('<answer>' + ANSWER + '</answer>')
    turn.reply({ answer: ANSWER, diagram: null })
    await card.getByText(ANSWER).waitFor()
    await card.getByRole('button', { name: 'Delete branch' }).waitFor()
    assert.equal(vibe.createdFor(taskId).length, 1, 'the operation runs once')
    assert.deepEqual(treeOf(treeId).nodes.map((node) => node.answer), [ANSWER])
    assert.equal(treeOf(treeId).version, 1)
  }

  async function deepLearnKeepsItsModel() {
    const read = hold()
    vibe.reads.set(POINT.id, read.pass)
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
    const before = vibe.submissions.length
    read.release()
    const turn = await vibe.asked(before + 1, 'deep learning starts one turn')
    assert.equal(turn.model, MODELS[0].id, 'the turn uses the model chosen when it was asked for')
    await finishOnlyRun(POINT.id, TERM, turn, learned.taskId)
    await checkpoint('vibe-pending-model-kept')
  }

  async function questionOutlivesFailedRead() {
    vibe.reads.set(asking.taskId, () => ({ status: 503, json: { detail: 'Study tree unavailable' } }))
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
    assert.equal(vibe.submissionsFor(asking.taskId).length, 0, 'no turn is created while the tree cannot be read')
    const before = vibe.submissions.length
    await leave()
    vibe.reads.delete(asking.taskId)
    await comeBack(asking)
    const turn = await vibe.asked(before + 1, 'the question is sent once the tree can be read')
    assert.equal(turn.input.kind, 'branch')
    assert.equal(turn.model, MODELS[0].id)
    assert.ok(JSON.stringify(turn.input).includes(QUESTION), 'the turn answers the question')
    await finishOnlyRun(asking.taskId, QUESTION, turn, asking.taskId)
    await checkpoint('vibe-pending-question-sent')
  }

  async function diagramClickOutlivesPanel() {
    const read = hold()
    vibe.reads.set(drawn.taskId, read.pass)
    await openNote(drawn)
    await read.arrived
    await panel.getByRole('button', { name: 'Explore TLB' }).first().click()
    await panel.getByRole('tab', { name: 'Deep dive', selected: true }).waitFor()
    await checkpoint('vibe-pending-diagram-clicked')
    await leave()
    const before = vibe.submissions.length
    const answered = page.waitForResponse((response) => response.url().endsWith(`/notes/${drawn.taskId}/tree`))
    read.release()
    await answered
    await comeBack(drawn)
    const turn = await vibe.asked(before + 1, 'the click on the diagram runs once')
    assert.equal(turn.input.kind, 'branch')
    assert.equal(turn.input.anchor.text, 'TLB')
    assert.equal(turn.input.anchor.source, 'diagram')
    await finishOnlyRun(drawn.taskId, 'TLB', turn, drawn.taskId)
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
    const before = vibe.submissions.length
    await panel.getByRole('button', { name: 'Explain this note' }).click()
    const turn = await vibe.asked(before + 1, 'explaining starts one turn')
    turn.push('<summary>' + EXPLANATION.summary + '</summary>')
    await panel.getByText(EXPLANATION.summary).waitFor()
    assert.equal(turn.status, 'running')
    await checkpoint('vibe-pending-before-delete')
    const row = notesPanel.getByRole('button', { name: removed.title, exact: true })
    await row.hover()
    await notesPanel.getByRole('button', { name: 'More actions for ' + removed.title, exact: true }).click()
    await page.getByRole('menuitem', { name: 'Delete Note: ' + removed.title, exact: true }).click()
    await page.getByRole('button', { name: 'Delete', exact: true }).click()
    await row.waitFor({ state: 'detached' })
    await checkpoint('vibe-pending-deleted')
    assert.equal(turn.status, 'stopped', 'deleting the note stops its turn')
    assert.deepEqual(
      vibe.stops.filter((id) => id === turn.id),
      [turn.id],
      'the server stopped the turn once',
    )
    assert.equal(vibe.createdFor(removed.taskId).length, 1)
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
