import assert from 'node:assert/strict'
import { highlightApi } from './workbench-highlight.mjs'
import { expect } from './workbench-wait.mjs'
import { buildPaperMarkdown } from './workbench-paper-fixture.mjs'

const PAPER_TASK = 'paper-toolbar-settings'
const PAPER_TITLE = 'Smoke Paper'
const PAPER_FILE = 'paper.md'
const PAPER_BLOCK_TEXT = 'Cellular respiration releases energy.'
const PAPER_BLOCKS = [
  {
    id: 'p1-b1',
    pageIndex: 0,
    type: 'text',
    bbox: [40, 80, 540, 120],
    text: PAPER_BLOCK_TEXT,
    isTranslatableText: true,
  },
]
const PAPER_MARKDOWN = buildPaperMarkdown(PAPER_TITLE, PAPER_BLOCKS)

const emptyWorkspace = {
  notes: {},
  annotations: [],
  board: [],
  handoff: { tags: [], remarks: '' },
}

function emptyGroupResponse() {
  const groups = ['note', 'folder', 'knowledge', 'conversation', 'paper', 'course']
  return {
    json: {
      query: '',
      limit: 20,
      groups: groups.map((type) => ({ type, status: 'ok', items: [], next_cursor: null })),
    },
  }
}

function preferenceHandler(saved) {
  return ({ method, path, request }) => {
    if (path !== '/api/settings/toolbar-preferences') return null
    if (method === 'GET') return { json: { preferences: saved.value } }
    if (method === 'PUT') {
      const body = request.postDataJSON()
      saved.value = body
      return { json: { preferences: body } }
    }
    return null
  }
}

function paperApi(api, writes) {
  api(({ method, path, request }) => {
    if (method === 'GET' && path === '/api/search') return emptyGroupResponse()
    if (method === 'GET' && path === '/api/paper_reader/list') {
      return {
        json: [
          {
            task_id: PAPER_TASK,
            file_name: PAPER_FILE,
            display_name: PAPER_TITLE,
            mtime: 1,
            created_at: '',
            course_id: null,
          },
        ],
      }
    }
    if (method === 'GET' && path === `/api/paper_reader/task/${PAPER_TASK}/markdown/${PAPER_FILE}`) {
      return { contentType: 'text/markdown', body: PAPER_MARKDOWN }
    }
    if (method === 'GET' && path === `/api/paper_reader/task/${PAPER_TASK}/pdf-manifest`) return { json: {} }
    if (method === 'GET' && path === `/api/paper_reader/task/${PAPER_TASK}/mineru-layout`) {
      return {
        json: {
          pages: [
            {
              pageIndex: 0,
              width: 600,
              height: 800,
              blocks: PAPER_BLOCKS,
            },
          ],
          source_file: null,
        },
      }
    }
    if (method === 'GET' && path === `/api/paper_reader/task/${PAPER_TASK}/translations`) {
      return { json: { task_id: PAPER_TASK, file_name: PAPER_FILE, target_language: 'zh-CN', translations: {} } }
    }
    if (method === 'GET' && path === `/api/paper_reader/task/${PAPER_TASK}/lens-workspace`) {
      return { json: { task_id: PAPER_TASK, version: 0, workspace: emptyWorkspace, paper_created_at: '' } }
    }
    if (method === 'PUT' && path === `/api/paper_reader/task/${PAPER_TASK}/lens-workspace`) {
      const body = request.postDataJSON()
      return {
        json: {
          task_id: PAPER_TASK,
          version: Number(body?.base_version ?? 0) + 1,
          workspace: body?.workspace ?? emptyWorkspace,
          paper_created_at: body?.paper_created_at ?? '',
        },
      }
    }
    if (method === 'POST' && path === `/api/paper_reader/task/${PAPER_TASK}/translations/generate`) {
      writes.translations += 1
      const blocks = request.postDataJSON()?.blocks ?? []
      return {
        json: {
          task_id: PAPER_TASK,
          file_name: PAPER_FILE,
          target_language: 'zh-CN',
          translations: Object.fromEntries(blocks.map((block) => [block.id, 'Translated block'])),
        },
      }
    }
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
    return null
  })
}

const clearToolbarCache = (page) =>
  page.evaluate(() => {
    for (const key of Object.keys(window.localStorage)) {
      if (key.startsWith('skiplec.toolbar.preferences:')) window.localStorage.removeItem(key)
    }
  })

const waitForPut = (page) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/settings/toolbar-preferences',
  )

async function selectWordNearRight(page) {
  const point = await page.evaluate(() => {
    const root = document.querySelector('.markdown-renderer, .tiptap')
    if (!root) return null
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const pattern = /[A-Za-z]+/g
    let best = null
    while (walker.nextNode()) {
      const node = walker.currentNode
      if (node.parentElement?.closest('[data-note-overlay]')) continue
      const text = node.textContent ?? ''
      pattern.lastIndex = 0
      let match
      while ((match = pattern.exec(text))) {
        const range = document.createRange()
        range.setStart(node, match.index)
        range.setEnd(node, match.index + match[0].length)
        const rect = range.getBoundingClientRect()
        if (!rect.width || !rect.height) continue
        const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
        if (center.x <= window.innerWidth - 8 && (!best || center.x > best.x)) {
          best = { ...center, word: match[0] }
        }
      }
    }
    return best
  })
  assert.ok(point && point.x > 260, 'Found a word near the right edge of the narrow reading page')
  await page.mouse.dblclick(point.x, point.y)
  return point.word
}

async function assertMoreInsideViewport(page, message) {
  await page.waitForFunction(() => {
    const button = document.querySelector('[aria-label="More toolbar actions"]')
    const rect = button?.getBoundingClientRect()
    return Boolean(
      rect &&
      rect.width > 0 &&
      rect.left >= 0 &&
      rect.right <= window.innerWidth &&
      rect.top >= 0 &&
      rect.bottom <= window.innerHeight,
    )
  })
  const box = await page
    .getByRole('toolbar', { name: 'Selection toolbar' })
    .getByRole('button', { name: 'More toolbar actions' })
    .boundingBox()
  assert.ok(box && box.x >= 0 && box.x + box.width <= 390, message)
}

// Once a drag starts, @dnd-kit swallows clicks in a capture listener on document and removes it 50 ms after
// pointerup. The drag is over when a probe click reaches its own element again.
const waitForClicksAfterDrag = (page) =>
  page.waitForFunction(() => {
    const probe = document.createElement('span')
    let received = false
    probe.addEventListener('click', () => {
      received = true
    })
    document.body.append(probe)
    probe.click()
    probe.remove()
    return received
  })

async function assertFixedRowReadable(page) {
  const fullTextRow = page
    .getByRole('list', { name: 'Top toolbar' })
    .getByRole('listitem')
    .filter({ hasText: 'Full-text translation' })
  const layout = await fullTextRow.getByText('Position fixed', { exact: true }).evaluate((hint) => {
    const label = hint.previousElementSibling
    const row = hint.closest('li')
    const box = (element) => {
      const { top, bottom, left, right } = element.getBoundingClientRect()
      return { top, bottom, left, right }
    }
    return {
      name: label.textContent,
      clipped: label.scrollWidth > label.clientWidth && getComputedStyle(label).overflowX !== 'visible',
      label: box(label),
      hint: box(hint),
      checkbox: box(row.querySelector('input[type="checkbox"]')),
    }
  })
  assert.equal(layout.name, 'Full-text translation')
  assert.equal(layout.clipped, false, 'The action name is fully visible at 320px')
  assert.ok(layout.label.right <= layout.checkbox.left, 'The action name stays clear of the checkbox at 320px')
  assert.ok(
    layout.label.right <= layout.hint.left || layout.label.bottom <= layout.hint.top,
    'The action name does not overlap the Position fixed hint',
  )
  assert.ok(
    layout.hint.right <= layout.checkbox.left || layout.hint.bottom <= layout.checkbox.top,
    'Position fixed stays clear of the checkbox',
  )
}

async function dragRowToRow(page, source, targetRow) {
  await source.scrollIntoViewIfNeeded()
  const from = await source.boundingBox()
  const row = await targetRow.boundingBox()
  assert.ok(from && row, 'The dragged row and target row are laid out')
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2, { steps: 8 })
  await page.mouse.up()
  await waitForClicksAfterDrag(page)
}

export default async function toolbarSettings({ context, api, note, open, openReading, checkpoint }) {
  assert.ok(openReading, 'toolbar-settings scenario needs the reading-mode Vite server')
  note.content =
    '# Smoke toolbar settings\n\nThe median of 1, 3, 20 is **alpha**.\n\nOne two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen.'
  const saved = { value: null }
  const writes = { translations: 0 }
  api(preferenceHandler(saved))
  const highlights = highlightApi(api, note)
  paperApi(api, writes)

  // Floating selection toolbar More menu opens the reading and toolbar settings section.
  const readingPage = await context.newPage()
  await openReading(readingPage)
  await readingPage.locator('.markdown-renderer strong').filter({ hasText: 'alpha' }).dblclick()
  const selectionToolbar = readingPage.getByRole('toolbar', { name: 'Selection toolbar' })
  await selectionToolbar.waitFor()
  await selectionToolbar.getByRole('button', { name: 'More toolbar actions' }).click()
  const menu = readingPage.getByRole('menu', { name: 'More toolbar actions' })
  await menu.waitFor()
  assert.equal(await menu.getByRole('menuitem', { name: 'Customize toolbar…' }).count(), 1)
  await checkpoint('floating-more', readingPage)
  await menu.getByRole('menuitem', { name: 'Customize toolbar…' }).click()
  await readingPage.waitForURL(/\/setting\?section=reading#toolbars$/)
  await readingPage.getByRole('heading', { name: 'Toolbars', exact: true }).waitFor()
  await checkpoint('settings-toolbar-from-more', readingPage)
  await readingPage.close()

  // Open the settings page, the note panel and the paper panel on one origin.
  const settingsPage = await context.newPage()
  await settingsPage.goto('/setting?section=reading')
  await settingsPage.getByRole('heading', { name: 'Toolbars', exact: true }).waitFor()
  await settingsPage.getByRole('button', { name: 'Restore defaults' }).waitFor()
  await settingsPage.waitForFunction(() => {
    const checkbox = document.querySelector('input[aria-label="Show Highlight on the top toolbar"]')
    return checkbox instanceof HTMLInputElement && !checkbox.disabled
  })
  assert.equal(await settingsPage.getByRole('button', { name: 'Reorder Full-text translation' }).count(), 0)
  const topToolbarList = settingsPage.getByRole('list', { name: 'Top toolbar' })
  assert.equal(await topToolbarList.getByText('Position fixed', { exact: true }).count(), 2)
  await expect(
    topToolbarList.getByRole('listitem').filter({ hasText: 'Full-text translation' }),
    'Full-text translation row is marked fixed in place',
  ).toContainText('Position fixed')

  const notePage = await context.newPage()
  await open(notePage)
  const noteTools = notePage.getByRole('toolbar', { name: 'Note tools' })
  await noteTools.waitFor()
  await noteTools.getByRole('button', { name: 'Highlight', exact: true }).waitFor()

  const paperPage = await context.newPage()
  await paperPage.goto('/paper-reader?paper=' + PAPER_TASK)
  await paperPage.locator('.markdown-renderer').waitFor()
  await paperPage.getByText(PAPER_BLOCK_TEXT).waitFor()
  const paperTools = paperPage.getByRole('toolbar', { name: 'Paper tools' })
  await paperTools.waitFor()
  await paperTools.getByRole('button', { name: 'Highlight', exact: true }).waitFor()

  // Activate Highlight in the note panel; the paper panel opens with Translate active.
  await notePage.bringToFront()
  const noteHighlight = noteTools.getByRole('button', { name: 'Highlight', exact: true })
  await noteHighlight.click()
  assert.equal(await noteHighlight.getAttribute('aria-pressed'), 'true')

  await paperPage.bringToFront()
  const paperStatusbar = paperPage.getByTestId('paper-reader-markdown-statusbar')
  const paperTranslate = paperStatusbar.getByRole('button', { name: 'Translate', exact: true })
  await paperTranslate.waitFor()
  assert.equal(await paperTranslate.getAttribute('aria-pressed'), 'true')

  // Turn off the active top actions; both already-open panels return to Select without a reload.
  await settingsPage.bringToFront()
  const topHighlight = settingsPage.getByRole('checkbox', { name: 'Show Highlight on the top toolbar' })
  const topTranslate = settingsPage.getByRole('checkbox', { name: 'Show Translate on the top toolbar' })
  assert.equal(await topHighlight.isChecked(), true)
  assert.equal(await topTranslate.isChecked(), true)
  const highlightPut = waitForPut(settingsPage)
  await topHighlight.click()
  assert.equal((await highlightPut).status(), 200)
  assert.equal(await topHighlight.isChecked(), false)
  assert.equal(saved.value.top.includes('highlight'), false)
  const translatePut = waitForPut(settingsPage)
  await topTranslate.click()
  assert.equal((await translatePut).status(), 200)
  assert.equal(await topTranslate.isChecked(), false)
  assert.equal(saved.value.top.includes('translate-selection'), false)

  await notePage.bringToFront()
  await noteTools.getByRole('button', { name: 'Highlight', exact: true }).waitFor({ state: 'detached' })
  await notePage.waitForFunction(
    () => document.querySelectorAll('[aria-label="Note tools"] button[data-reading-action][aria-pressed="true"]').length === 0,
  )
  await notePage.locator('.tiptap strong').filter({ hasText: 'alpha' }).dblclick()
  await notePage.waitForTimeout(500)
  assert.equal(
    highlights.creates.length,
    0,
    'A disabled highlight tool must not write after the panel returns to Select',
  )

  await paperPage.bringToFront()
  await paperStatusbar.getByRole('button', { name: 'Translation menu', exact: true }).waitFor()
  await paperPage.waitForFunction(() => {
    const button = document.querySelector(
      '[data-testid="paper-reader-markdown-statusbar"] button[aria-label="Translate"]',
    )
    return Boolean(button) && button.getAttribute('aria-pressed') === 'false'
  })
  assert.equal(await paperTools.locator('button[aria-pressed="true"]').count(), 0, 'paper tools have no active tool')
  await paperPage.locator('[data-mineru-block-id="p1-b1"]').click()
  await paperPage.waitForTimeout(500)
  assert.equal(
    writes.translations,
    0,
    'A disabled translate tool must not request translations after it returns to the plain state',
  )

  // Reorder floating actions with Alt+Arrow, then by dragging the whole row.
  await settingsPage.bringToFront()
  const floatingList = settingsPage.getByRole('list', { name: 'Floating toolbar' })
  const copyCheckbox = floatingList.getByRole('checkbox', { name: 'Show Copy in the floating toolbar' })
  await copyCheckbox.scrollIntoViewIfNeeded()
  await copyCheckbox.focus()
  const keyboardPut = waitForPut(settingsPage)
  await settingsPage.keyboard.press('Alt+ArrowUp')
  assert.equal((await keyboardPut).status(), 200)
  assert.deepEqual(saved.value.floating.slice(-2), ['copy', 'format'])
  await settingsPage.waitForFunction(() => document.body.textContent?.includes('Moved Copy to position 7 of 8'))
  const copyRow = floatingList.getByRole('listitem').filter({ hasText: 'Copy' }).first()
  assert.ok(await copyRow.count())

  const dragPut = waitForPut(settingsPage)
  await dragRowToRow(
    settingsPage,
    copyRow.getByText('Copy', { exact: true }),
    floatingList.getByRole('listitem').first(),
  )
  assert.equal((await dragPut).status(), 200)
  await floatingList.getByRole('listitem').first().getByText('Copy', { exact: true }).waitFor()
  assert.equal(saved.value.floating[0], 'copy')

  // Hide one floating action and capture the saved custom layout.
  const formatCheckbox = settingsPage.getByRole('checkbox', { name: 'Show Format in the floating toolbar' })
  assert.equal(await formatCheckbox.isChecked(), true)
  const formatPut = waitForPut(settingsPage)
  await formatCheckbox.click()
  assert.equal((await formatPut).status(), 200)
  assert.equal(await formatCheckbox.isChecked(), false)
  assert.equal(saved.value.floating.includes('format'), false)
  await settingsPage.getByText('Saved', { exact: true }).waitFor()
  await checkpoint('settings-toolbar-custom', settingsPage)

  // Reload the settings page and verify the server copy reads back into the UI.
  await clearToolbarCache(settingsPage)
  await settingsPage.reload()
  await settingsPage.getByRole('heading', { name: 'Toolbars', exact: true }).waitFor()
  await settingsPage.waitForFunction(() => {
    const checkbox = document.querySelector('input[aria-label="Show Highlight on the top toolbar"]')
    return checkbox instanceof HTMLInputElement && !checkbox.disabled
  })
  assert.equal(
    await settingsPage.getByRole('checkbox', { name: 'Show Highlight on the top toolbar' }).isChecked(),
    false,
  )
  const reloadedFloating = settingsPage.getByRole('list', { name: 'Floating toolbar' })
  await reloadedFloating.getByRole('listitem').first().getByText('Copy', { exact: true }).waitFor()
  assert.equal(
    await settingsPage.getByRole('checkbox', { name: 'Show Format in the floating toolbar' }).isChecked(),
    false,
  )
  assert.deepEqual(saved.value.top.includes('highlight'), false)
  assert.equal(saved.value.floating[0], 'copy')
  assert.equal(saved.value.floating.includes('format'), false)

  // Hide every floating action, then select a word near the right edge on a narrow page.
  const floatingColumn = settingsPage.getByRole('list', { name: 'Floating toolbar' })
  while ((await floatingColumn.getByRole('checkbox', { checked: true }).count()) > 0) {
    const put = waitForPut(settingsPage)
    await floatingColumn.getByRole('checkbox', { checked: true }).first().click()
    assert.equal((await put).status(), 200)
  }
  assert.deepEqual(saved.value.floating, [])
  await settingsPage.getByText('Saved', { exact: true }).waitFor()

  const narrowPage = await context.newPage()
  await narrowPage.setViewportSize({ width: 390, height: 900 })
  await open(narrowPage)
  const selectedWord = await selectWordNearRight(narrowPage)
  const narrowToolbar = narrowPage.getByRole('toolbar', { name: 'Selection toolbar' })
  await narrowToolbar.waitFor()
  assert.equal(await narrowToolbar.getByRole('button', { name: 'Ask Vibe' }).count(), 0)
  await assertMoreInsideViewport(narrowPage, 'More stays inside the viewport before restoring defaults')
  const selectionBefore = await narrowPage.evaluate(() => window.getSelection()?.toString() ?? '')
  assert.equal(selectionBefore.trim(), selectedWord)

  // Restore defaults from another tab, verify the narrow selection keeps its word and fits the viewport,
  // and the live panels recover Highlight and the defaults persist.
  await settingsPage.bringToFront()
  const restorePut = waitForPut(settingsPage)
  await settingsPage.getByRole('button', { name: 'Restore defaults' }).click()
  assert.equal((await restorePut).status(), 200)
  assert.equal(saved.value.top.includes('highlight'), true)
  assert.equal(saved.value.floating.includes('format'), true)
  assert.equal(saved.value.floating[0], 'highlight')
  await narrowPage.bringToFront()
  await narrowToolbar.getByRole('button', { name: 'Ask Vibe' }).waitFor()
  const selectionAfter = await narrowPage.evaluate(() => window.getSelection()?.toString() ?? '')
  assert.equal(selectionAfter.trim(), selectedWord)
  await assertMoreInsideViewport(narrowPage, 'More stays inside the viewport after restoring defaults')
  await settingsPage.bringToFront()
  await notePage.bringToFront()
  await noteTools.getByRole('button', { name: 'Highlight', exact: true }).waitFor()
  await paperPage.bringToFront()
  await paperTools.getByRole('button', { name: 'Highlight', exact: true }).waitFor()
  await settingsPage.bringToFront()
  await clearToolbarCache(settingsPage)
  await settingsPage.reload()
  await settingsPage.getByRole('heading', { name: 'Toolbars', exact: true }).waitFor()
  await settingsPage.waitForFunction(() => {
    const checkbox = document.querySelector('input[aria-label="Show Highlight on the top toolbar"]')
    return checkbox instanceof HTMLInputElement && !checkbox.disabled
  })
  assert.equal(
    await settingsPage.getByRole('checkbox', { name: 'Show Highlight on the top toolbar' }).isChecked(),
    true,
  )
  assert.equal(
    await settingsPage.getByRole('checkbox', { name: 'Show Format in the floating toolbar' }).isChecked(),
    true,
  )
  await checkpoint('settings-toolbar-restored', settingsPage)

  await settingsPage.evaluate(() => localStorage.setItem('theme', 'dark'))
  await settingsPage.reload()
  await settingsPage.getByRole('heading', { name: 'Toolbars', exact: true }).waitFor()
  await settingsPage.getByRole('list', { name: 'Floating toolbar' }).waitFor()
  await checkpoint('settings-toolbar-dark', settingsPage)
  await settingsPage.setViewportSize({ width: 390, height: 900 })
  await checkpoint('settings-toolbar-narrow', settingsPage)
  await settingsPage.setViewportSize({ width: 320, height: 900 })
  await settingsPage
    .getByRole('list', { name: 'Top toolbar' })
    .getByRole('listitem')
    .filter({ hasText: 'Full-text translation' })
    .scrollIntoViewIfNeeded()
  await assertFixedRowReadable(settingsPage)
  await checkpoint('settings-toolbar-320', settingsPage)
  await settingsPage.close()
  await narrowPage.close()
  await notePage.close()
  await paperPage.close()
}
