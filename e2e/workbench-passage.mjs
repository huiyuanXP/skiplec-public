import assert from 'node:assert/strict'

// A passage reveal highlights through the CSS Custom Highlights registry of the note document.
const waitForPassage = (page, present) =>
  page.waitForFunction(
    (expected) => !!CSS.highlights.get('note-search-all') === expected,
    present,
    { timeout: 5000 },
  )

const matchText = (page) =>
  page.evaluate(() => {
    const match = CSS.highlights.get('note-search-match')
    return match ? Array.from(match, (range) => range.toString()).join('|') : ''
  })

const root = {
  id: 'passage-root',
  answer: 'The passage describes a quick animal.',
  diagram: null,
  model: 'smoke-model',
  created_at: '2026-01-01T00:00:00Z',
  parent_id: null,
  anchor_text: 'brown fox jumps',
  anchor_source: 'note',
  anchor_start: null,
  anchor_turn_id: null,
  question: null,
}

/** Only a trusted pointer or key event on the note surface dismisses a revealed passage. */
export default async function passage({ page, open, api, note, checkpoint }) {
  note.content = '# Smoke passage\n\nThe quick brown fox jumps over the lazy dog.\n'
  api(async ({ method, path }) => {
    if (method === 'GET' && path === '/api/vibe-study/notes/' + note.taskId + '/tree')
      return { json: { task_id: note.taskId, nodes: [root], version: 1 } }
  })

  await open(page, 'vibe')
  await page.getByRole('tab', { name: 'Deep dive' }).click()
  const reveal = page.getByRole('button', { name: 'Back to passage' })
  await reveal.click()
  await waitForPassage(page, true)
  assert.equal(await matchText(page), root.anchor_text)
  await checkpoint('passage-revealed')

  // A real click on the note prose dismisses the highlight.
  const paragraph = page.locator('.tiptap p')
  await paragraph.click({ position: { x: 2, y: 8 } })
  await waitForPassage(page, false)
  await checkpoint('passage-cleared-by-click')

  // Real keystrokes into the note dismiss it too.
  await reveal.click()
  await waitForPassage(page, true)
  await page.locator('.tiptap').focus()
  await page.keyboard.type('very ')
  await waitForPassage(page, false)
  await checkpoint('passage-cleared-by-typing')

  // Typing in the Vibe Study panel keeps the highlight.
  await reveal.click()
  await waitForPassage(page, true)
  const composer = page.getByRole('textbox', { name: 'Ask about this note' })
  await composer.click()
  await page.keyboard.type('why so quick?')
  await page.waitForTimeout(400)
  assert.ok(await page.evaluate(() => !!CSS.highlights.get('note-search-all')))
  await checkpoint('passage-kept-while-studying')
}
