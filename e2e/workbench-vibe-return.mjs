import assert from 'node:assert/strict'
import { createNote } from './workbench-fixture.mjs'
import { expect } from './workbench-wait.mjs'
import { vibeTurns } from './workbench-vibe-turns.mjs'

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
const ANSWER = 'Sorting the values puts the middle one in place.'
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

export default async function vibeReturn({ page, api, checkpoint }) {
  const returned = createNote('302-return')
  const left = createNote('302-left')
  const cards = createNote('302-cards')
  left.content = `# ${left.title}\n\nLeaving this note starts the papers page.\n`
  cards.content = `# ${cards.title}\n\nStudy **${TERM}** with the middle value.\n`
  const vibe = vibeTurns(api, { notes: [returned, left, cards], points: [POINT] })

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

  async function twoTabsShareOneCard() {
    const other = await page.context().newPage()
    other.setDefaultTimeout(12_000)
    try {
      const openPoint = async (target) => {
        await target.locator('.tiptap').waitFor()
        await target.waitForFunction(
          (term) => [...(CSS.highlights.get('knowledge-term') ?? [])].some((range) => range.toString() === term),
          TERM,
        )
        await target.locator('.tiptap').getByText(TERM, { exact: true }).click()
        await target.getByRole('dialog', { name: TERM }).getByRole('button', { name: 'Vibe Study' }).click()
      }
      const start = async (target) => {
        await target.goto(`/html-notes?note=${cards.taskId}&panel=vibe`)
        await target.locator('.tiptap').waitFor()
        await expect(panelOf(target), 'opened Vibe Study').toBeVisible()
      }
      const cardOf = (target) => panelOf(target).getByRole('article', { name: TERM, exact: true })
      const cardIds = (target) =>
        panelOf(target)
          .locator('article[data-question-id]')
          .evaluateAll((articles) => articles.map((article) => article.getAttribute('data-question-id')))

      await start(page)
      await start(other)
      // Both tabs read the empty tree and no open turns before either asks for the concept.
      for (const target of [page, other]) {
        await panelOf(target).getByRole('button', { name: 'Explain this note' }).waitFor()
      }
      await openPoint(page)
      await vibe.waitFor(() => vibe.created.length >= 1, 'opening the concept starts one turn')
      const turn = vibe.created[0]
      await openPoint(other)
      for (const target of [page, other]) {
        await cardOf(target).waitFor()
        await cardOf(target).getByRole('button', { name: 'Stop' }).waitFor()
      }
      assert.equal(vibe.created.length, 1, 'the same operation runs once across both tabs')
      assert.ok(
        vibe.submissions.every((submission) => submission.turn.id === turn.id),
        'every submission belongs to that one turn',
      )
      assert.ok(vibe.submissions.length <= 2, 'the other tab either joins through sync or resubmits the turn')

      turn.push('<answer>' + ANSWER + '</answer>')
      for (const target of [page, other]) await cardOf(target).getByText(ANSWER).waitFor()
      await checkpoint('vibe-return-cards-before-reload-1', page)
      await checkpoint('vibe-return-cards-before-reload-2', other)

      turn.reply({ answer: ANSWER, diagram: null })
      for (const target of [page, other]) {
        const card = cardOf(target)
        await card.getByText(ANSWER).waitFor()
        await card.getByRole('button', { name: 'Delete branch' }).waitFor()
        assert.equal(await cardIds(target).then((ids) => ids.length), 1, 'the answer is one card')
      }
      const firstIds = await cardIds(page)
      const secondIds = await cardIds(other)
      assert.deepEqual(secondIds, firstIds, 'both tabs show the same card')
      assert.equal(vibe.tree('point', POINT.id).version, 1)
      assert.deepEqual(
        vibe.tree('point', POINT.id).nodes.map((node) => node.answer),
        [ANSWER],
      )

      const reopen = async (target) => {
        await target.reload()
        await target.locator('.tiptap').waitFor()
        await openPoint(target)
        await expect(panelOf(target), 'reopened Vibe Study').toBeVisible()
        await target.getByRole('tab', { name: 'Deep dive', selected: true }).waitFor()
        const card = cardOf(target)
        await card.getByText(ANSWER).waitFor()
        assert.equal((await cardIds(target)).length, 1, 'the reopened tree shows one card')
      }
      const submissionsBeforeReload = vibe.submissions.length
      await reopen(page)
      await reopen(other)
      assert.equal(vibe.created.length, 1, 'reopening a stored tree starts no turn')
      assert.equal(vibe.submissions.length, submissionsBeforeReload, 'reopening sends no submission')
      assert.deepEqual(await cardIds(other), await cardIds(page))
      await checkpoint('vibe-return-cards-tab-1', page)
      await checkpoint('vibe-return-cards-tab-2', other)
    } finally {
      await other.close()
    }
  }

  for (const step of [returnKeepsPanel, leavingStaysLeft, twoTabsShareOneCard]) {
    await step()
  }
}
