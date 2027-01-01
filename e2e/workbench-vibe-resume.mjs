import assert from 'node:assert/strict'
import { createNote } from './workbench-fixture.mjs'
import { expect } from './workbench-wait.mjs'
import { vibeTurns } from './workbench-vibe-turns.mjs'

const DRAFT = 'The TLB caches recent page translations.'
const svgBox = (x, label) =>
  `<g><rect x="${x}" y="30" width="120" height="60" fill="none" stroke="currentColor"/>` +
  `<text x="${x + 60}" y="66" text-anchor="middle" font-size="20">${label}</text></g>`
const EXPLANATION = {
  mode: 'draw',
  summary: DRAFT,
  diagram: {
    title: 'Address translation',
    alt: 'CPU → TLB',
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120">${svgBox(20, 'CPU')}${svgBox(180, 'TLB')}</svg>`,
  },
  steps: [],
  model: 'smoke-model',
}
const FAILURE = 'The explanation failed while writing.'
const QUESTION = 'Why does the TLB sit beside the CPU?'
const ANSWER = 'The TLB maps virtual page numbers to physical frame numbers.'
const FOLLOW_QUESTION = 'Why keep only recent translations?'
const FOLLOW_ANSWER = 'Recent translations are reused, so keeping them avoids a page walk.'
const RETOLD = 'The TLB remembers recent page translations.'
const RETOLD_UNSAVED = 'The TLB keeps page translations close at hand.'
const FEEDBACK = 'Clear and correct.'
const SAVE_FAILURE = 'Save failed'

/**
 * Vibe Study turns are read from the server, so a page that opens or refreshes midway picks up the
 * draft, the steps and the controls of the turn already running.
 */
export default async function vibeResume({ page, api, navigate, checkpoint }) {
  const names = [
    'resume-explain',
    'resume-closed',
    'resume-second-tab',
    'resume-failed',
    'resume-branch-follow',
    'resume-retell',
    'resume-retell-unsaved',
    'resume-source',
  ]
  const [explainNote, closedNote, stopNote, failedNote, treeNote, retellNote, unsavedNote, sourceNote] = names.map(
    createNote,
  )
  const vibe = vibeTurns(api, {
    notes: [explainNote, closedNote, stopNote, failedNote, treeNote, retellNote, unsavedNote, sourceNote],
    agents: [
      {
        source: 'agent:claude',
        provider_id: 'claude',
        label: 'Claude Code',
        models: [
          {
            id: 'claude-opus',
            label: 'Claude Opus',
            thinking_options: [{ id: 'high', label: 'High' }],
          },
        ],
      },
    ],
  })

  const panel = page.getByRole('region', { name: 'Vibe Study', exact: true })
  const openNote = async ({ taskId }) => {
    await navigate(page, () => page.goto('/html-notes?note=' + taskId + '&panel=vibe'))
    await panel.waitFor()
  }
  const reloadNote = async () => {
    await navigate(page, () => page.reload())
    await panel.waitFor()
  }

  async function explainResumesAfterRefresh() {
    const { taskId } = explainNote
    await openNote(explainNote)
    const before = vibe.submissions.length
    await panel.getByRole('button', { name: 'Explain this note' }).click()
    const turn = await vibe.asked(before + 1, 'explaining starts one turn')
    turn.push({ type: 'step', step: { kind: 'tool', id: 'call-1', tool: 'read_current_document', status: 'done' } })
    turn.push('<summary>' + DRAFT + '</summary>')
    await expect(panel.getByText(DRAFT), 'the draft summary').toBeVisible()
    await expect(panel.getByText('Read current document'), 'the step trail').toBeVisible()
    await expect(panel.getByRole('button', { name: 'Stop' }), 'the Stop control').toBeVisible()

    await reloadNote()
    await expect(panel.getByText(DRAFT), 'the draft summary after refresh').toBeVisible()
    await expect(panel.getByText('Read current document'), 'the step trail after refresh').toBeVisible()
    await expect(panel.getByRole('button', { name: 'Stop' }), 'the Stop control after refresh').toBeVisible()
    await expect(panel.getByRole('button', { name: 'Explain this note' }), 'no start button while running').toHaveCount(0)
    assert.equal(vibe.createdFor(taskId).length, 1, 'refreshing joins the running turn')
    await checkpoint('vibe-resume-explain-refreshed')

    turn.push(
      '<diagram_title>Address translation</diagram_title><diagram><box id="cpu">CPU</box>' +
        '<box id="tlb">TLB</box><arrow from="cpu" to="tlb"/></diagram>',
    )
    turn.reply(EXPLANATION)
    await panel.getByRole('button', { name: 'Regenerate' }).waitFor()
    await panel.getByRole('img', { name: 'CPU → TLB' }).waitFor()
    await expect(panel.getByText(DRAFT), 'the stored explanation summary').toBeVisible()
    assert.equal(vibe.explanation(taskId)?.summary, DRAFT)
    assert.equal(vibe.createdFor(taskId).length, 1, 'the turn that was joined stores the explanation')
    assert.equal(vibe.submissionsFor(taskId).length, 1)
  }

  async function completesWhilePageClosed() {
    const { taskId } = closedNote
    const closed = await page.context().newPage()
    closed.setDefaultTimeout(12_000)
    try {
      await closed.goto('/html-notes?note=' + taskId + '&panel=vibe')
      await closed.locator('.tiptap').waitFor()
      const closedPanel = closed.getByRole('region', { name: 'Vibe Study', exact: true })
      await closedPanel.waitFor()
      const before = vibe.submissions.length
      await closedPanel.getByRole('button', { name: 'Explain this note' }).click()
      const turn = await vibe.asked(before + 1, 'explaining starts one turn')
      assert.equal(turn.status, 'running')
      await closed.close()
      assert.equal(turn.status, 'running', 'closing the page leaves the turn running')
      assert.ok(!vibe.stops.includes(turn.id), 'closing the page does not stop the turn')
      turn.reply(EXPLANATION)
      await openNote(closedNote)
      await panel.getByRole('button', { name: 'Regenerate' }).waitFor()
      await expect(panel.getByText(DRAFT), 'the explanation finished while the page was closed').toBeVisible()
      await panel.getByRole('img', { name: 'CPU → TLB' }).waitFor()
      assert.equal(vibe.explanation(taskId)?.summary, DRAFT)
      assert.equal(vibe.createdFor(taskId).length, 1)
      assert.equal(vibe.submissionsFor(taskId).length, 1)
      await checkpoint('vibe-resume-completed-while-closed')
    } finally {
      if (!closed.isClosed()) await closed.close()
    }
  }

  async function secondTabStopsTheRun() {
    const { taskId } = stopNote
    await openNote(stopNote)
    const before = vibe.submissions.length
    await panel.getByRole('button', { name: 'Explain this note' }).click()
    const turn = await vibe.asked(before + 1, 'explaining starts one turn')
    turn.push('<summary>' + DRAFT + '</summary>')
    await expect(panel.getByText(DRAFT), 'the first tab shows the draft').toBeVisible()

    const other = await page.context().newPage()
    other.setDefaultTimeout(12_000)
    try {
      await other.goto('/html-notes?note=' + taskId + '&panel=vibe')
      await other.locator('.tiptap').waitFor()
      const otherPanel = other.getByRole('region', { name: 'Vibe Study', exact: true })
      await expect(otherPanel.getByText(DRAFT), 'the second tab shows the same draft').toBeVisible()
      await expect(otherPanel.getByRole('button', { name: 'Stop' }), 'the second tab can stop it').toBeVisible()
      assert.equal(vibe.createdFor(taskId).length, 1)
      assert.equal(vibe.submissionsFor(taskId).length, 1, 'the second tab follows the same turn')
      await checkpoint('vibe-resume-second-tab')

      await otherPanel.getByRole('button', { name: 'Stop' }).click()
      for (const shown of [panel, otherPanel]) {
        await shown.getByRole('button', { name: 'Explain this note' }).waitFor()
        await expect(shown.getByRole('button', { name: 'Stop' }), 'the stopped turn is gone').toHaveCount(0)
        await expect(shown.getByText(DRAFT), 'the stopped draft is gone').toHaveCount(0)
      }
      assert.equal(turn.status, 'stopped')
      assert.deepEqual(
        vibe.stops.filter((id) => id === turn.id),
        [turn.id],
        'the second tab stops the turn once',
      )
      assert.equal(vibe.createdFor(taskId).length, 1)
      assert.equal(vibe.submissionsFor(taskId).length, 1)
    } finally {
      if (!other.isClosed()) await other.close()
    }
  }

  async function failedExplanationResumes() {
    const { taskId } = failedNote
    await openNote(failedNote)
    const before = vibe.submissions.length
    await panel.getByRole('button', { name: 'Explain this note' }).click()
    const turn = await vibe.asked(before + 1, 'explaining starts one turn')
    turn.finish('failed', FAILURE)
    await reloadNote()
    await expect(panel.getByRole('alert'), 'the failed explanation says why').toContainText(FAILURE)
    await panel.getByRole('button', { name: 'Explain this note' }).waitFor()
    assert.equal(vibe.createdFor(taskId).length, 1)
    await checkpoint('vibe-resume-explain-failed')

    const retryBefore = vibe.submissions.length
    await panel.getByRole('button', { name: 'Explain this note' }).click()
    const retry = await vibe.asked(retryBefore + 1, 'asking again starts a new turn')
    assert.equal(retry.status, 'running')
    retry.reply(EXPLANATION)
    await panel.getByRole('button', { name: 'Regenerate' }).waitFor()
    await expect(panel.getByText(DRAFT), 'the retried explanation').toBeVisible()
    assert.equal(vibe.explanation(taskId)?.summary, DRAFT)
    assert.equal(vibe.createdFor(taskId).length, 2, 'the retry is a new turn after the failure')
  }

  async function branchAndFollowResume() {
    const { taskId } = treeNote
    await openNote(treeNote)
    await panel.getByRole('tab', { name: 'Deep dive' }).click()
    const question = panel.getByRole('textbox', { name: 'Ask about this note' })
    await question.fill(QUESTION)
    const before = vibe.submissions.length
    await question.press('Enter')
    const branch = await vibe.asked(before + 1, 'asking starts a branch turn')
    assert.equal(branch.input.kind, 'branch')
    assert.equal(branch.input.question, QUESTION)
    branch.push('A page walk')
    const pending = panel.getByRole('article', { name: QUESTION, exact: true })
    await pending.getByText('A page walk').waitFor()
    await pending.getByRole('button', { name: 'Stop' }).waitFor()
    assert.equal(vibe.createdFor(taskId).length, 1)

    await reloadNote()
    await panel.getByRole('tab', { name: 'Deep dive', selected: true }).waitFor()
    const resumed = panel.getByRole('article', { name: QUESTION, exact: true })
    await resumed.getByText('A page walk').waitFor()
    await resumed.getByRole('button', { name: 'Stop' }).waitFor()
    assert.equal(vibe.createdFor(taskId).length, 1, 'refreshing joins the branch turn')
    branch.push(' walks the page tables.')
    branch.reply({ answer: ANSWER, diagram: null })
    await resumed.getByText(ANSWER).waitFor()
    await resumed.getByRole('button', { name: 'Delete branch' }).waitFor()
    assert.deepEqual(
      vibe.tree('note', taskId).nodes.map((node) => node.answer),
      [ANSWER],
    )

    const followBefore = vibe.submissions.length
    const followComposer = resumed.getByRole('textbox', { name: 'Follow up' })
    await followComposer.fill(FOLLOW_QUESTION)
    await followComposer.press('Enter')
    const follow = await vibe.asked(followBefore + 1, 'a follow-up starts a turn')
    assert.equal(follow.input.kind, 'follow')
    assert.equal(follow.input.card_id, branch.input.reply_id)
    assert.equal(follow.input.question, FOLLOW_QUESTION)
    follow.push('Caching')
    await resumed.getByText('Caching').waitFor()
    await resumed.getByRole('button', { name: 'Stop' }).waitFor()
    assert.equal(vibe.createdFor(taskId).length, 2, 'the follow-up is its own turn')

    await reloadNote()
    await panel.getByRole('tab', { name: 'Deep dive', selected: true }).waitFor()
    const resumedAgain = panel.getByRole('article', { name: QUESTION, exact: true })
    await resumedAgain.getByText(ANSWER).waitFor()
    await resumedAgain.getByText('Caching').waitFor()
    await resumedAgain.getByRole('button', { name: 'Stop' }).waitFor()
    assert.equal(vibe.createdFor(taskId).length, 2, 'refreshing joins the follow-up turn')
    follow.push(' recent translations.')
    follow.reply({ answer: FOLLOW_ANSWER, diagram: null })
    await resumedAgain.getByText(FOLLOW_ANSWER).waitFor()
    assert.deepEqual(
      vibe.tree('note', taskId).nodes[0].follow_ups.map((reply) => reply.answer),
      [FOLLOW_ANSWER],
    )
    await checkpoint('vibe-resume-branch-follow')
  }

  async function retellResumesWhileChecking() {
    const { taskId } = retellNote
    const seeded = vibe.seedExplanation(taskId, EXPLANATION)
    await openNote(retellNote)
    await panel.getByRole('button', { name: 'Retell', exact: true }).click()
    const field = panel.getByRole('textbox', { name: 'Your retelling' })
    await field.fill(RETOLD)
    const before = vibe.submissions.length
    await panel.getByRole('button', { name: 'Check my retelling' }).click()
    const turn = await vibe.asked(before + 1, 'checking a retelling starts one turn')
    assert.equal(turn.input.kind, 'retell')
    assert.deepEqual(turn.input.target, { kind: 'explanation', created_at: seeded.created_at })
    assert.equal(turn.input.retelling, RETOLD)
    await expect(panel.getByRole('button', { name: 'Checking...' }), 'the checking state').toBeVisible()

    await reloadNote()
    const resumed = panel.getByRole('textbox', { name: 'Your retelling' })
    await expect(resumed, 'the reopened box keeps the words').toHaveValue(RETOLD)
    await expect(resumed, 'the reopened box is checking').toBeDisabled()
    await expect(panel.getByRole('button', { name: 'Checking...' }), 'the reopened checking state').toBeVisible()
    assert.equal(vibe.createdFor(taskId).length, 1, 'refreshing joins the retell turn')
    assert.equal(vibe.submissionsFor(taskId).length, 1)
    await checkpoint('vibe-resume-retell-checking')

    turn.reply({ verdict: { correct: true, error_cause: null, feedback: FEEDBACK } })
    await panel.getByText('You got the idea.').waitFor()
    await expect(panel.getByText(FEEDBACK), 'the feedback').toBeVisible()
    await expect(panel.getByText(RETOLD, { exact: true }).first(), 'the judged retelling').toBeVisible()
    assert.equal(vibe.retellEntries(taskId).length, 1)
    assert.equal(vibe.retellEntries(taskId)[0].retelling, RETOLD)
  }

  async function retellSaveResumes() {
    const { taskId } = unsavedNote
    vibe.seedExplanation(taskId, EXPLANATION)
    await openNote(unsavedNote)
    await panel.getByRole('button', { name: 'Retell', exact: true }).click()
    const field = panel.getByRole('textbox', { name: 'Your retelling' })
    await field.fill(RETOLD_UNSAVED)
    const before = vibe.submissions.length
    await panel.getByRole('button', { name: 'Check my retelling' }).click()
    const turn = await vibe.asked(before + 1, 'checking a retelling starts one turn')
    assert.equal(turn.input.kind, 'retell')
    turn.failSave(SAVE_FAILURE, { verdict: { correct: true, error_cause: null, feedback: FEEDBACK } })

    await reloadNote()
    await expect(panel.getByRole('alert'), 'the unsaved retelling says why').toContainText(SAVE_FAILURE)
    const resumed = panel.getByRole('textbox', { name: 'Your retelling' })
    await expect(resumed, 'the unsaved words stay in the box').toHaveValue(RETOLD_UNSAVED)
    await expect(resumed, 'the learner can submit the words again').toBeEnabled()
    await panel.getByRole('button', { name: 'Check my retelling' }).waitFor()
    assert.equal(vibe.createdFor(taskId).length, 1, 'the failed save belongs to the first turn')
    assert.equal(vibe.retellEntries(taskId).length, 0, 'the retelling stays unsaved on the server')
    await checkpoint('vibe-resume-retell-unsaved')

    const retryBefore = vibe.submissions.length
    await panel.getByRole('button', { name: 'Check my retelling' }).click()
    const retry = await vibe.asked(retryBefore + 1, 'checking again saves the unsaved turn')
    assert.equal(retry.id, turn.id, 'the server saves the kept result on the same turn')
    assert.equal(vibe.createdFor(taskId).length, 1, 'checking again starts no new turn')
    await panel.getByText('You got the idea.').waitFor()
    await expect(panel.getByText(RETOLD_UNSAVED, { exact: true }).first(), 'the judged retelling').toBeVisible()
    assert.equal(vibe.retellEntries(taskId).length, 1)
    assert.equal(vibe.retellEntries(taskId)[0].retelling, RETOLD_UNSAVED)
    assert.equal(vibe.submissionsFor(taskId).length, 2)
  }

  async function externalAgentBranchRetryKeepsSource() {
    const { taskId } = sourceNote
    await openNote(sourceNote)
    await panel.getByRole('tab', { name: 'Deep dive' }).click()
    await panel.getByRole('button', { name: /^smoke-model/ }).click()
    await page.getByRole('combobox', { name: 'Search models' }).waitFor()
    await page.getByRole('option', { name: 'Claude Opus', exact: true }).click()
    await panel.getByRole('button', { name: /Claude Opus/ }).waitFor()
    await panel.getByRole('button', { name: 'Thinking: Default' }).click()
    await page.getByRole('menuitemradio', { name: 'High', exact: true }).click()
    await panel.getByRole('button', { name: 'Thinking: High' }).waitFor()

    const question = panel.getByRole('textbox', { name: 'Ask about this note' })
    await question.fill(QUESTION)
    const before = vibe.submissions.length
    await question.press('Enter')
    const turn = await vibe.asked(before + 1, 'asking starts an external-agent branch turn')
    assert.equal(turn.input.kind, 'branch')
    assert.equal(turn.provider, 'agent:claude')
    assert.equal(turn.model, 'claude-opus')
    assert.equal(turn.thinking, 'high')
    turn.finish('failed', 'Claude Code is not signed in. Run `claude login`.')
    const pending = panel.getByRole('article', { name: QUESTION, exact: true })
    await expect(pending.getByRole('alert'), 'the failed branch says why').toContainText(
      'Claude Code is not signed in',
    )
    await checkpoint('vibe-resume-external-failed')

    await reloadNote()
    await panel.getByRole('tab', { name: 'Deep dive' }).click()
    const failed = panel.getByRole('article', { name: QUESTION, exact: true })
    await expect(failed.getByRole('alert'), 'the failed branch returns after refresh').toContainText(
      'Claude Code is not signed in',
    )
    await expect(
      failed.getByText('Retry uses Claude Opus from Claude Code.', { exact: true }),
      'the failed branch names the source the retry uses',
    ).toBeVisible()
    const retryBefore = vibe.submissions.length
    await failed.getByRole('button', { name: 'Try again' }).click()
    const retry = await vibe.asked(retryBefore + 1, 'retrying starts a new branch turn')
    assert.equal(retry.provider, 'agent:claude')
    assert.equal(retry.model, 'claude-opus')
    assert.equal(retry.thinking, 'high')
    assert.equal(
      vibe.submissions.slice(retryBefore).filter((submission) => submission.provider === 'smoke').length,
      0,
      'retrying after refresh does not use the default Endpoint',
    )
    retry.reply({ answer: ANSWER, diagram: null })
    await failed.getByText(ANSWER).waitFor()
    assert.equal(vibe.createdFor(taskId).length, 2)
  }

  for (const step of [
    explainResumesAfterRefresh,
    completesWhilePageClosed,
    secondTabStopsTheRun,
    failedExplanationResumes,
    branchAndFollowResume,
    retellResumesWhileChecking,
    retellSaveResumes,
    externalAgentBranchRetryKeepsSource,
  ]) {
    await step()
  }
}
