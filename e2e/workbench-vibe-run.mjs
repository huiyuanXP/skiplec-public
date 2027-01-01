import assert from 'node:assert/strict'
import { createNote } from './workbench-fixture.mjs'
import { vibeTurns } from './workbench-vibe-turns.mjs'

const DRAFT = 'The TLB caches recent page translations.'
const svgBox = (x, label) =>
  `<g><rect x="${x}" y="30" width="120" height="60" fill="none" stroke="currentColor"/>` +
  `<text x="${x + 60}" y="66" text-anchor="middle" font-size="20">${label}</text></g>`
const DIAGRAM = {
  title: 'Address translation',
  alt: 'CPU → TLB',
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120">${svgBox(20, 'CPU')}${svgBox(180, 'TLB')}</svg>`,
}
const EXPLANATION = {
  mode: 'draw',
  summary: DRAFT,
  diagram: DIAGRAM,
  steps: [],
  model: 'smoke-model',
}

/** A branch another note keeps on a word of its text. */
const branch = {
  id: 'paging01',
  parent_id: null,
  anchor_text: 'PagingQA252',
  anchor_source: 'note',
  anchor_start: null,
  anchor_turn_id: null,
  question: null,
  answer: 'Paging maps virtual pages to frames.',
  diagram: null,
  model: 'smoke-model',
  created_at: '2026-01-01T00:00:00Z',
  follow_ups: [],
}

/**
 * An explanation started on a note goes on while the reader is on another page or note, and the
 * sidebar brings the reader back to that note.
 */
export default async function vibeRun({ page, api, note, open, checkpoint }) {
  const other = createNote('linked-branch')
  other.taskId = 'smoke-linked-branch'
  other.content = '# ' + other.title + '\n\nThe kernel uses PagingQA252 for memory.\n'
  const vibe = vibeTurns(api, { notes: [other, note] })
  vibe.seedTree('note', other.taskId, { version: 1, nodes: [branch] })

  const panel = page.getByRole('region', { name: 'Vibe Study', exact: true })
  const rail = page.getByRole('navigation', { name: 'Workspace' })
  const leave = async () => {
    await rail.locator('[data-app-tab="paper-reader"]').click()
    await page.waitForURL('**/paper-reader**')
    await panel.waitFor({ state: 'detached' })
    await page.getByText('No papers yet. Upload a PDF to start reading here.').waitFor()
  }
  const comeBack = async () => {
    await rail.locator('[data-app-tab="html-notes"]').click()
    await page.waitForURL((url) => url.pathname === '/html-notes' && url.searchParams.has('note'))
    assert.equal(new URL(page.url()).searchParams.get('note'), note.taskId, 'the sidebar returns to the note left open')
    await panel.waitFor()
  }
  const inProgress = async () => {
    await panel.getByText(DRAFT).waitFor()
    await panel.getByText('Read current document').waitFor()
    await panel.getByRole('button', { name: 'Stop' }).waitFor()
    assert.equal(await panel.getByRole('button', { name: 'Explain this note' }).count(), 0)
  }

  await open(page)
  await panel.getByRole('button', { name: 'Explain this note' }).click()
  const turn = await vibe.asked(1, 'explaining starts one turn')
  turn.push({ type: 'step', step: { kind: 'tool', id: 'call-1', tool: 'read_current_document', status: 'done' } })
  turn.push('<summary>' + DRAFT + '</summary>')
  await inProgress()
  await checkpoint('vibe-run-generating')

  await leave()
  await checkpoint('vibe-run-on-papers')
  await comeBack()
  await inProgress()
  assert.equal(vibe.createdFor(note.taskId).length, 1, 'returning starts no second turn')
  await checkpoint('vibe-run-returned')

  // A branch opened on another note stays with that note, at the switch and after leaving the page.
  const openNote = async ({ title, taskId }) => {
    await page.getByRole('region', { name: 'Notes', exact: true }).getByRole('button', { name: title, exact: true }).click()
    await page.waitForURL((url) => url.searchParams.get('note') === taskId)
    await page.locator('.tiptap').getByRole('heading', { name: title }).waitFor()
  }
  const branchOpen = async () => {
    await page.waitForURL((url) => url.searchParams.get('node') === 'note.' + branch.id)
    await panel.getByText(branch.answer).waitFor()
  }
  await openNote(other)
  await page.waitForFunction(
    (text) =>
      [...CSS.highlights].some(([name, ranges]) => name.startsWith('study') && [...ranges].some((r) => r.toString() === text)),
    branch.anchor_text,
  )
  const anchor = await page.locator('.tiptap p').evaluate((paragraph, text) => {
    const range = document.createRange()
    const start = paragraph.firstChild.data.indexOf(text)
    range.setStart(paragraph.firstChild, start)
    range.setEnd(paragraph.firstChild, start + text.length)
    const { x, y, width, height } = range.getBoundingClientRect()
    return { x: x + width / 2, y: y + height / 2 }
  }, branch.anchor_text)
  await page.mouse.click(anchor.x, anchor.y)
  await branchOpen()
  await checkpoint('vibe-run-other-branch')
  await openNote(note)
  await inProgress()
  assert.equal(new URL(page.url()).searchParams.get('node'), null)
  await checkpoint('vibe-run-switched-back')
  await page.goBack()
  await branchOpen()
  await page.goForward()
  await inProgress()
  await leave()
  await comeBack()
  await inProgress()
  assert.equal(vibe.createdFor(note.taskId).length, 1, 'switching notes starts no second turn')
  await checkpoint('vibe-run-returned-after-switch')

  // The turn finishes with the reader away, and its explanation is stored on the note it was started on.
  await leave()
  turn.push(
    '<diagram_title>Address translation</diagram_title><diagram><box id="cpu">CPU</box>' +
      '<box id="tlb">TLB</box><arrow from="cpu" to="tlb"/></diagram>',
  )
  turn.reply(EXPLANATION)
  await comeBack()
  await panel.getByRole('button', { name: 'Regenerate' }).waitFor()
  await panel.getByRole('img', { name: 'CPU → TLB' }).waitFor()
  assert.equal(vibe.explanation(note.taskId)?.summary, DRAFT)
  assert.equal(vibe.explanation(note.taskId)?.diagram?.alt, 'CPU → TLB')
  assert.equal(vibe.createdFor(note.taskId).length, 1)
  await checkpoint('vibe-run-done')

  // An open retelling box comes back with its words, and leaves the focus where the reader has it.
  const retellBox = panel.getByRole('textbox', { name: 'Your retelling' })
  const focused = () => retellBox.evaluate((element) => element === document.activeElement)
  await panel.getByRole('button', { name: 'Retell', exact: true }).click()
  await retellBox.fill('draft')
  assert.equal(await focused(), true, 'opening the box focuses it')
  await leave()
  await comeBack()
  await retellBox.waitFor()
  assert.equal(await retellBox.inputValue(), 'draft')
  assert.equal(await focused(), false, 'returning leaves the focus alone')
}
