import assert from 'node:assert/strict'
import { createNote, workbenchResponse } from './workbench-fixture.mjs'
import { installVibeModel, usage } from './workbench-vibe-model.mjs'

const DRAFT = 'The TLB caches recent page translations.'
const DIAGRAM =
  '<diagram_title>Address translation</diagram_title><diagram><box id="cpu">CPU</box>' +
  '<box id="tlb">TLB</box><arrow from="cpu" to="tlb"/></diagram>'

/** The model reads the note first, so the panel has a step to show. */
const readNote = [
  { type: 'start' },
  { type: 'toolcall_start', contentIndex: 0, id: 'call-1', toolName: 'read_current_document' },
  { type: 'toolcall_delta', contentIndex: 0, delta: '{"query":"TLB"}' },
  { type: 'toolcall_end', contentIndex: 0 },
  { type: 'done', reason: 'toolUse', usage },
]
const summaryOnly = [
  { type: 'start' },
  { type: 'text_start', contentIndex: 0 },
  { type: 'text_delta', contentIndex: 0, delta: '<summary>' + DRAFT + '</summary>' },
]
const rest = [
  { type: 'text_delta', contentIndex: 0, delta: DIAGRAM },
  { type: 'text_end', contentIndex: 0 },
  { type: 'done', reason: 'stop', usage },
]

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
}

/**
 * An explanation started on a note goes on while the reader is on another page or note, and the
 * sidebar brings the reader back to that note.
 */
export default async function vibeRun({ page, api, note, open, checkpoint }) {
  let stored = null
  const saves = []
  const other = createNote('linked branch')
  other.taskId = 'smoke-linked-branch'
  other.content = '# ' + other.title + '\n\nThe kernel uses PagingQA252 for memory.\n'
  api((input) => {
    const { method, path, request } = input
    if (method === 'GET' && path === '/api/html_notes/list') {
      // The explained note is not the first one, which the page opens when it knows no better.
      return { json: [other, note].flatMap((entry) => workbenchResponse(entry, input).json) }
    }
    if (method === 'GET' && path === `/api/vibe-study/notes/${other.taskId}/tree`) {
      return { json: { task_id: other.taskId, nodes: [branch], version: 1 } }
    }
    if (path.includes(other.taskId)) return workbenchResponse(other, input)
    const explanation = `/api/vibe-study/notes/${note.taskId}/explanation`
    if (method === 'PUT' && path === explanation) {
      stored = { ...request.postDataJSON(), created_at: '2026-01-01T00:00:00Z', stale: false }
      saves.push(stored)
      return { json: stored }
    }
    if (method === 'GET' && path === explanation && stored) return { json: stored }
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
    if (method === 'GET' && path === `/api/vibe-study/notes/${note.taskId}/retell`) {
      return { json: { task_id: note.taskId, entries: [] } }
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
  })
  const { asked, requests, send } = await installVibeModel(page)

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
  await asked(1)
  await send(0, readNote, true)
  await asked(2)
  await send(1, summaryOnly)
  await inProgress()
  await checkpoint('vibe-run-generating')

  await leave()
  await checkpoint('vibe-run-on-papers')
  await comeBack()
  await inProgress()
  assert.equal(await requests(), 2, 'returning starts no second run')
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
  assert.equal(await requests(), 2, 'switching notes starts no second run')
  await checkpoint('vibe-run-returned-after-switch')

  // The run finishes with the reader away, and is saved to the note it was started on.
  await leave()
  const saved = page.waitForResponse(
    (response) => response.request().method() === 'PUT' && response.url().includes('/explanation'),
  )
  await send(1, rest, true)
  await saved
  assert.equal(saves.length, 1)
  assert.equal(saves[0].summary, DRAFT)
  await comeBack()
  await panel.getByRole('button', { name: 'Regenerate' }).waitFor()
  await panel.getByRole('img', { name: 'CPU → TLB' }).waitFor()
  assert.equal(await requests(), 2)
  await checkpoint('vibe-run-done')

  // An open retelling box comes back with its words, and leaves the focus where the reader has it.
  const box = panel.getByRole('textbox', { name: 'Your retelling' })
  const focused = () => box.evaluate((element) => element === document.activeElement)
  await panel.getByRole('button', { name: 'Retell', exact: true }).click()
  await box.fill('draft')
  assert.equal(await focused(), true, 'opening the box focuses it')
  await leave()
  await comeBack()
  await box.waitFor()
  assert.equal(await box.inputValue(), 'draft')
  assert.equal(await focused(), false, 'returning leaves the focus alone')
}
