import assert from 'node:assert/strict'

const original = 'Original phrase here.'
const edited = original + ' Added later.'
const restoredKeyword = 'Restored word alpha.'

const paragraph = (page, text) => page.locator('.tiptap').getByText(text, { exact: true })

/** Search mirrors the current server note, so a restored version changes what the switcher finds. */
function historyApi(api, note) {
  const groups = ['note', 'folder', 'knowledge', 'conversation', 'paper', 'course']
  api(({ method, path, url }) => {
    if (method === 'GET' && path === '/api/search') {
      const query = url.searchParams.get('q') ?? ''
      const line = note.content.split('\n').find((entry) => entry.includes(query)) ?? ''
      const items =
        query && line
          ? [
              {
                type: 'note',
                id: note.taskId,
                title: note.title,
                snippet: line,
                task_id: note.taskId,
                file_name: note.fileName,
                note_type: 'markdown',
              },
            ]
          : []
      return {
        json: {
          query,
          limit: 20,
          groups: groups.map((type) => ({
            type,
            status: 'ok',
            items: type === 'note' ? items : [],
            next_cursor: null,
          })),
        },
      }
    }
  })
}

async function searchSwitcher(page, query) {
  await page.keyboard.press('Control+k')
  const dialog = page.getByRole('dialog', { name: 'Quick switcher' })
  await dialog.waitFor()
  await page.keyboard.type(query)
  return dialog
}

export default async function history({ page, open, api, note, checkpoint }) {
  note.content = ['# Smoke history', original, restoredKeyword].join('\n\n')
  historyApi(api, note)
  await open(page, 'chat')

  const save = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/note'))
  await paragraph(page, original).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' Added later.')
  const saved = await save
  assert.equal(saved.status(), 200)
  await page.locator('button[aria-description^="Saved ·"]').waitFor()
  await paragraph(page, edited).waitFor()
  assert.equal(note.version, 2)
  assert.equal(note.history.length, 1)

  const before = await searchSwitcher(page, 'Added')
  await before.getByRole('option').filter({ hasText: edited }).waitFor()
  await page.keyboard.press('Escape')
  await before.waitFor({ state: 'hidden' })

  await page.getByTestId('note-title-row').getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Version history' }).click()
  const list = page.getByRole('dialog', { name: 'Version history' })
  await list.waitFor()
  const version = list.getByRole('button').filter({ hasText: 'Edit' })
  await version.waitFor()
  await checkpoint('history-list')
  await version.click()

  const diff = page.getByRole('dialog', { name: 'Restore this version?' })
  await diff.waitFor()
  const removed = (await diff.locator('del').allTextContents()).join('')
  assert.ok(removed.includes('Added later.'), 'The diff shows the current text that the restore replaces')
  await checkpoint('history-diff')
  await page.keyboard.press('Escape')
  await diff.waitFor({ state: 'hidden' })
  await list.waitFor()

  await version.click()
  await diff.waitFor()
  const restore = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/restore'),
  )
  const listRefresh = page.waitForResponse((r) => r.url().endsWith('/api/html_notes/list'))
  await diff.getByRole('button', { name: 'Restore version', exact: true }).click()
  assert.equal((await restore).status(), 200)
  await listRefresh
  await page.getByText('Version restored', { exact: true }).waitFor()
  await diff.waitFor({ state: 'hidden' })
  await list.waitFor({ state: 'hidden' })
  await paragraph(page, original).waitFor()
  assert.equal(note.version, 3)
  assert.equal(note.content, ['# Smoke history', original, restoredKeyword].join('\n\n'))
  assert.equal(await page.locator('.tiptap').textContent().then((text) => text.includes('Added later.')), false)
  await checkpoint('history-restored')

  const after = await searchSwitcher(page, 'Added')
  await after.getByText('No matching notes').waitFor()
  await checkpoint('history-search-after')
  await page.keyboard.press('Escape')
  await after.waitFor({ state: 'hidden' })
}
