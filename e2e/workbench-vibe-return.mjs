import assert from 'node:assert/strict'
import { createNote, workbenchResponse } from './workbench-fixture.mjs'
import { expect } from './workbench-wait.mjs'
import { installVibeModel, reply } from './workbench-vibe-model.mjs'

const MODELS = [{ id: 'smoke-model', name: 'Smoke model' }]
const TERM = 'MedianQA302'
const POINT = {
  id: '00000000-0000-4000-8000-000000000302',
  term: TERM,
  kind: 'concept',
  mastery: 0,
  needs_attention: true,
  definition: 'The middle value in sorted order.',
  version: 'v1',
}
const ANSWER_A = 'Sorting the values puts the middle one in place.'
const ANSWER_B = 'Halving the sorted list finds its two sides.'
const EMPTY_PAPERS = 'No papers yet. Upload a PDF to start reading here.'
const PAPER_SCRIPT = /\/frontend\/pages\/PaperReader\/index\.ts/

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

/** The API of the notes and one point tree; point writes validate roots before the version, as the server does. */
function fixtureApi(api, notes, point) {
  api(async (input) => {
    const { method, path, request } = input
    if (method === 'GET' && path === '/api/html_notes/list') {
      return { json: notes.flatMap((entry) => workbenchResponse(entry, input).json) }
    }
    if (method === 'GET' && path === '/api/config/endpoints') {
      const { json } = workbenchResponse(notes[0], input)
      const model_ids = MODELS.map((model) => model.id)
      return { json: { ...json, endpoints: json.endpoints.map((endpoint) => ({ ...endpoint, model_ids })) } }
    }
    if (method === 'GET' && path === '/api/config/endpoints/smoke/models') return { json: { models: MODELS } }
    if (method === 'POST' && path === '/api/knowledge/match') {
      const start = request.postDataJSON().text.indexOf(TERM)
      const matches = start < 0 ? [] : [{ point: POINT, occurrences: [{ start, end: start + TERM.length }] }]
      return { json: { point_count: start < 0 ? 0 : 1, matches } }
    }
    if (method === 'GET' && path === '/api/knowledge/points/' + POINT.id) return { json: { ...POINT, answers: [] } }
    if (method === 'POST' && path === '/api/operations/source.document_context') {
      const content = 'A sorted middle value.'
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
    if (path === `/api/vibe-study/points/${POINT.id}/tree`) {
      if (method === 'GET') return { json: { point_id: POINT.id, ...point } }
      const { base_version, nodes } = request.postDataJSON()
      const parents = new Set(nodes.map((node) => node.id))
      const invalid =
        nodes.filter((node) => node.parent_id === null).length !== 1 ||
        nodes.some((node) => node.parent_id !== null && !parents.has(node.parent_id))
      if (invalid) return { status: 422, json: { detail: 'The tree has one root, listed first' } }
      if (base_version !== point.version) {
        return { status: 409, json: { detail: 'The study tree changed since it was loaded' } }
      }
      point.version = base_version + 1
      point.nodes = nodes
      return { json: { point_id: POINT.id, version: point.version, nodes } }
    }
    const entry = notes.find((candidate) => path.split('/').includes(candidate.taskId))
    if (!entry) return workbenchResponse(notes[0], input)
    if (method === 'GET' && path.endsWith('/retell')) return { json: { task_id: entry.taskId, entries: [] } }
    return workbenchResponse(entry, input)
  })
}

export default async function vibeReturn({ page, api, checkpoint }) {
  const returned = createNote('302-return')
  const left = createNote('302-left')
  const cards = createNote('302-cards')
  left.content = `# ${left.title}\n\nLeaving this note starts the papers page.\n`
  cards.content = `# ${cards.title}\n\nStudy **${TERM}** with the middle value.\n`
  const point = { version: 0, nodes: [] }
  fixtureApi(api, [returned, left, cards], point)

  const panelOf = (target) => target.getByRole('region', { name: 'Vibe Study', exact: true })
  const tab = (target, id) => target.getByRole('navigation', { name: 'Workspace' }).locator(`[data-app-tab="${id}"]`)
  const notesUrl = (target, taskId) =>
    target.waitForURL((url) => url.pathname === '/html-notes' && url.searchParams.get('note') === taskId)
  const papers = async (target) => {
    await tab(target, 'paper-reader').click()
    await target.waitForURL('**/paper-reader**')
    await target.getByText(EMPTY_PAPERS).waitFor()
  }
  const backToNotes = async (target, taskId) => {
    await tab(target, 'html-notes').click()
    await notesUrl(target, taskId)
    await target.locator('.tiptap').waitFor()
  }
  const panelShown = async (target, label) => {
    await expect(panelOf(target), label).toBeVisible()
    assert.equal(new URL(target.url()).searchParams.get('panel'), 'vibe', label + ': ' + target.url())
  }

  async function returnKeepsPanel() {
    await page.goto(`/html-notes?note=${returned.taskId}&panel=vibe`)
    await page.locator('.tiptap').waitFor()
    await panelShown(page, 'opening the link')
    for (let attempt = 1; attempt <= 3; attempt++) {
      await papers(page)
      await backToNotes(page, returned.taskId)
      await panelShown(page, `returning from the papers page ${attempt}`)
    }

    await page.reload()
    await page.locator('.tiptap').waitFor()
    await panelShown(page, 'after a full reload')
    await checkpoint('vibe-return-panel-kept')

    const script = hold()
    await page.route(PAPER_SCRIPT, async (route) => {
      await script.pass()
      await route.continue()
    })
    await page.reload()
    await page.locator('.tiptap').waitFor()
    await panelShown(page, 'reloaded before the papers page is opened')
    await tab(page, 'paper-reader').click()
    await script.arrived
    await backToNotes(page, returned.taskId)
    await panelShown(page, 'returning while the papers script is loading')
    const loaded = page.waitForResponse((response) => PAPER_SCRIPT.test(response.url()))
    script.release()
    await loaded
    await panelShown(page, 'after the papers script loaded')
    await page.unroute(PAPER_SCRIPT)

    await page.getByRole('button', { name: 'Collapse right panel' }).click()
    await page.getByRole('button', { name: 'Expand right panel' }).waitFor()
    const right = page.locator('[data-slot="right"]')
    const collapsed = async (label) => {
      await expect(right, label).toBeHidden()
      assert.equal(new URL(page.url()).searchParams.get('panel'), null, label + ': ' + page.url())
    }
    await collapsed('after collapsing the right panel')
    await papers(page)
    await backToNotes(page, returned.taskId)
    await collapsed('returning with the right panel collapsed')
    await page.reload()
    await page.locator('.tiptap').waitFor()
    await collapsed('reloading with the right panel collapsed')
    await checkpoint('vibe-return-panel-collapsed')
    await page.evaluate(() => localStorage.removeItem('skiplec.workbench.layout'))
  }

  async function leavingStaysLeft() {
    const leaving = await page.context().newPage()
    leaving.setDefaultTimeout(12_000)
    const script = hold()
    try {
      await leaving.addInitScript(() => {
        const state = { clicked: false }
        window.__leaveLeft = state
        window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
          renderers: new Map(),
          supportsFiber: true,
          inject: () => 1,
          onCommitFiberRoot() {
            if (state.clicked || location.pathname !== '/html-notes') return
            if (!new URLSearchParams(location.search).has('sec')) return
            if (!document.querySelector('.tiptap h1')) return
            const button = document.querySelector('[data-app-tab="paper-reader"]')
            if (!button) return
            state.clicked = true
            button.click()
          },
          onCommitFiberUnmount: () => undefined,
          onScheduleFiberRoot: () => undefined,
          checkDCE: () => undefined,
        }
      })
      await leaving.route(PAPER_SCRIPT, async (route) => {
        await script.pass()
        await route.continue()
      })
      await leaving.goto(`/html-notes?note=${left.taskId}`)
      await leaving.locator('.tiptap h1').waitFor()
      const clicked = await leaving
        .waitForFunction(() => window.__leaveLeft.clicked, null, { timeout: 4000 })
        .then(() => true)
        .catch(() => false)
      if (!clicked) {
        await leaving.locator('.tiptap').hover()
        await leaving.mouse.wheel(0, 400)
        await leaving.waitForFunction(() => window.__leaveLeft.clicked)
      }
      // The click lands between the commit of the `sec` write and its passive effects. An address sent
      // back to the note may never ask for the papers script, so the address is checked first.
      await leaving.waitForTimeout(1500)
      assert.equal(new URL(leaving.url()).pathname, '/paper-reader', 'the address stays on the papers page: ' + leaving.url())
      await script.arrived
      await checkpoint('vibe-return-leaving-left', leaving)
      const loaded = leaving.waitForResponse((response) => PAPER_SCRIPT.test(response.url()))
      script.release()
      await loaded
      await leaving.getByText(EMPTY_PAPERS).waitFor()
      assert.equal(new URL(leaving.url()).pathname, '/paper-reader', 'the papers page opens once its script is there')
    } finally {
      // Closing the page waits for its held request.
      script.release()
      await leaving.close()
    }
  }

  async function twoTabsKeepBothFirstCards() {
    const other = await page.context().newPage()
    other.setDefaultTimeout(12_000)
    try {
      const firstModel = await installVibeModel(page)
      const secondModel = await installVibeModel(other)
      const openPoint = async (target) => {
        await target.locator('.tiptap').waitFor()
        await target.waitForFunction(
          (term) => [...(CSS.highlights.get('knowledge-term') ?? [])].some((range) => range.toString() === term),
          TERM,
        )
        await target.locator('.tiptap').getByText(TERM, { exact: true }).click()
        await target.getByRole('dialog', { name: TERM }).getByRole('button', { name: 'Vibe Study' }).click()
      }
      const panel = panelOf(page)
      const otherPanel = panelOf(other)
      const start = async (target) => {
        await target.goto(`/html-notes?note=${cards.taskId}&panel=vibe`)
        await target.locator('.tiptap').waitFor()
      }
      await start(page)
      await openPoint(page)
      await firstModel.asked(1)
      await start(other)
      await openPoint(other)
      await secondModel.asked(1)
      assert.deepEqual(point, { version: 0, nodes: [] }, 'both tabs read the empty tree before either answer is released')

      await firstModel.send(0, reply('<answer>' + ANSWER_A + '</answer>'), true)
      await expect.poll(() => point.version, 'the first tab stores its first card').toBe(1)
      assert.deepEqual(point.nodes.map((node) => node.answer), [ANSWER_A])
      await secondModel.send(0, reply('<answer>' + ANSWER_B + '</answer>'), true)
      await other.waitForFunction(
        (answer) => document.body.textContent.includes(answer) || document.querySelector('[role="alert"]'),
        ANSWER_A,
      )
      await expect(panel.getByRole('alert'), 'the first tab keeps its answer without an error').toHaveCount(0)
      await expect(panel.getByRole('button', { name: 'Retry save' }), 'the first tab needs no save retry').toHaveCount(0)
      await expect(otherPanel.getByRole('alert'), 'the later tab merges its first card without an error').toHaveCount(0)
      await expect(otherPanel.getByRole('button', { name: 'Retry save' }), 'the later tab needs no save retry').toHaveCount(0)
      assert.equal(point.nodes.filter((node) => node.parent_id === null).length, 1, 'the server keeps one root')
      assert.deepEqual(point.nodes.map((node) => node.answer).sort(), [ANSWER_A, ANSWER_B].sort())
      assert.equal(point.version, 2, 'both answers are saved in two writes')
      await checkpoint('vibe-return-cards-before-reload-1', page)
      await checkpoint('vibe-return-cards-before-reload-2', other)

      const reopen = async (target, model) => {
        await target.reload()
        await target.locator('.tiptap').waitFor()
        await openPoint(target)
        await expect(panelOf(target), 'reopened Vibe Study').toBeVisible()
        await target.getByRole('tab', { name: 'Deep dive', selected: true }).waitFor()
        assert.equal(await model.requests(), 0, 'reopening a stored tree asks no model')
      }
      await reopen(page, firstModel)
      await reopen(other, secondModel)
      const cardIds = async (target) =>
        panelOf(target)
          .locator('article[data-question-id]')
          .evaluateAll((articles) => articles.map((article) => article.getAttribute('data-question-id')).sort())
      for (const target of [page, other]) {
        const shown = panelOf(target)
        await expect(shown.getByText(ANSWER_A), 'the reopened tree shows the first answer').toBeVisible()
        await expect(shown.getByText(ANSWER_B), 'the reopened tree shows the second answer').toBeVisible()
      }
      const firstIds = await cardIds(page)
      const secondIds = await cardIds(other)
      assert.equal(firstIds.length, 2, 'the reopened tree shows two cards')
      assert.deepEqual(secondIds, firstIds, 'both tabs see the same card set')
      await checkpoint('vibe-return-cards-tab-1', page)
      await checkpoint('vibe-return-cards-tab-2', other)
    } finally {
      await other.close()
    }
  }

  for (const step of [returnKeepsPanel, leavingStaysLeft, twoTabsKeepBothFirstCards]) {
    await step()
  }
}
