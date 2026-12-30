import assert from 'node:assert/strict'
import { workbenchResponse } from './workbench-fixture.mjs'
import { expect } from './workbench-wait.mjs'

const NOTE_IDS = ['note-alpha', 'note-beta', 'note-gamma', 'note-delta', 'note-epsilon']
const TITLES = {
  'note-alpha': 'Alpha',
  'note-beta': 'Beta',
  'note-gamma': 'Gamma',
  'note-delta': 'Delta',
  'note-epsilon': 'Epsilon',
}
const FOLDER = {
  id: 'folder-reading',
  name: 'Reading',
  sort_order: 0,
  is_collapsed: false,
  course_id: null,
  created_at: '',
  updated_at: '',
}

function noteItems() {
  return NOTE_IDS.map((id, index) => ({
    task_id: id,
    file_name: id + '.md',
    display_name: TITLES[id],
    note_type: 'markdown',
    size: 100,
    mtime: 1735689600 + index,
    folder_id: null,
    course_id: null,
    pinned: false,
  }))
}

const rowIds = (page, sidebar) =>
  sidebar.locator('[data-row]').evaluateAll((rows) => rows.map((row) => row.dataset.row))

async function waitRowIds(page, sidebar, expected, label) {
  await expect.poll(() => rowIds(page, sidebar), label).toEqual(expected)
}

async function mouseDrag(page, from, to) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(from.x + 8, from.y + 3, { steps: 3 })
  await page.mouse.move(to.x, to.y, { steps: 14 })
  await page.waitForTimeout(120)
  await page.mouse.up()
  await page.waitForTimeout(80)
}

const rowBox = async (locator) => {
  await locator.scrollIntoViewIfNeeded()
  const box = await locator.boundingBox()
  assert.ok(box, 'row is laid out')
  return box
}

const point = (box, yFraction, xFraction = 0.55) => ({
  x: box.x + box.width * xFraction,
  y: box.y + box.height * yFraction,
})

export default async function library({ page, context, note, baseURL, api }) {
  note.taskId = 'note-alpha'
  note.title = 'Alpha'
  note.fileName = 'note-alpha.md'
  note.content = '# Alpha\n\nA note in the library scenario.'

  const requests = []
  let failNextReorder = false
  // The sidebar reads the saved list again before each move, so the list keeps earlier writes.
  let savedNotes = noteItems()
  const fixture = async ({ method, path, request }) => {
    if (method === 'GET' && path === '/api/html_notes/list') return { json: savedNotes }
    if (method === 'GET' && path === '/api/html_notes/folders/') return { json: [FOLDER] }
    if (method === 'GET' && path === '/api/html_notes/courses/') return { json: [] }
    if (method === 'GET' && path === '/api/progress/courses') return { json: [] }
    const progressMatch = /^\/api\/progress\/notes\/([^/]+)$/.exec(path)
    if (method === 'GET' && progressMatch) {
      const id = decodeURIComponent(progressMatch[1])
      return {
        json: {
          task_id: id,
          title: TITLES[id] ?? id,
          note_digest: 'library',
          opened: true,
          furthest_fraction: 0,
          summary: { completion: 0, status: 'unread', to_verify: true, total: 0, done: 0, started: 0, to_verify_count: 0 },
          chapters: [],
          due_count: 0,
          at_risk_count: 0,
          review_queue: [],
        },
      }
    }
    if (method === 'PATCH' && path === '/api/html_notes/reorder-notes') {
      const body = request.postDataJSON()
      requests.push({ method, path, body })
      if (failNextReorder) {
        failNextReorder = false
        return { status: 500, json: { detail: 'Reorder failed' } }
      }
      const position = (item) => body.task_ids.indexOf(item.task_id)
      const listed = savedNotes.filter((item) => position(item) >= 0).sort((a, b) => position(a) - position(b))
      savedNotes = savedNotes.map((item) => (position(item) >= 0 ? listed.shift() : item))
      return { json: { success: true } }
    }
    if (method === 'PATCH' && path.startsWith('/api/html_notes/task/') && path.endsWith('/folder')) {
      const body = request.postDataJSON()
      requests.push({ method, path, body })
      savedNotes = savedNotes.map((item) => (path.includes(`/${item.task_id}/`) ? { ...item, ...body } : item))
      return { json: { success: true } }
    }
    if (method === 'PATCH' && path.startsWith('/api/html_notes/folders/')) {
      const body = request.postDataJSON()
      requests.push({ method, path, body })
      return { json: { success: true } }
    }
    return null
  }
  api(fixture)

  const sidebar = page.locator('aside[data-onboarding="sidebar"]')
  const row = (id) => sidebar.locator(`[data-row="${id}"]`)
  const filterButton = () => sidebar.getByRole('button', { name: 'Filter and search' })

  await page.goto('/html-notes?note=note-alpha')
  await page.locator('.tiptap').waitFor()
  await sidebar.locator('[data-row]').first().waitFor()
  await waitRowIds(page, sidebar, NOTE_IDS, 'initial manual order')

  // A whole-row drag in manual order saves the new order and keeps it.
  const deltaBox = await rowBox(row('note-delta'))
  const alphaBox = await rowBox(row('note-alpha'))
  await mouseDrag(page, point(deltaBox, 0.5), point(alphaBox, 0.25))
  const afterFirstDrag = ['note-delta', 'note-alpha', 'note-beta', 'note-gamma', 'note-epsilon']
  await waitRowIds(page, sidebar, afterFirstDrag, 'manual drag moves Delta before Alpha')
  await expect
    .poll(() => requests.filter((entry) => entry.path.endsWith('/reorder-notes')).at(-1)?.body.task_ids)
    .toEqual(afterFirstDrag)

  // Dragging under the name order switches to manual and its Undo restores name order.
  await filterButton().click()
  await page.getByRole('menuitemradio', { name: 'Name', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('skiplec.notes.sortMode'))).toBe('name')
  const nameOrder = ['note-alpha', 'note-beta', 'note-delta', 'note-epsilon', 'note-gamma']
  await waitRowIds(page, sidebar, nameOrder, 'name order lists notes alphabetically')
  const gammaBox = await rowBox(row('note-gamma'))
  const topAlphaBox = await rowBox(row('note-alpha'))
  await mouseDrag(page, point(gammaBox, 0.5), point(topAlphaBox, 0.25))
  const switchedOrder = ['note-gamma', 'note-alpha', 'note-beta', 'note-delta', 'note-epsilon']
  await waitRowIds(page, sidebar, switchedOrder, 'drag under name order switches to manual')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('skiplec.notes.sortMode'))).toBe('manual')
  await expect
    .poll(() => requests.filter((entry) => entry.path.endsWith('/reorder-notes')).at(-1)?.body.task_ids)
    .toEqual(switchedOrder)
  const toast = page.locator('[aria-live="polite"] > div').filter({ hasText: 'Switched to manual order' })
  await expect(toast, 'switching sort shows the undo toast').toBeVisible()
  await toast.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect.poll(() => page.evaluate(() => localStorage.getItem('skiplec.notes.sortMode'))).toBe('name')
  await waitRowIds(
    page,
    sidebar,
    ['note-alpha', 'note-beta', 'note-delta', 'note-epsilon', 'note-gamma'],
    'undo restores the name order',
  )
  await expect(toast).toHaveCount(0)

  // The right-click menu and the row's More actions button open the same entries.
  const menuLabels = (menu) =>
    menu.getByRole('menuitem').evaluateAll((items) => items.map((item) => item.getAttribute('aria-label')))
  const alphaRow = row('note-alpha')
  await alphaRow.click({ button: 'right', position: { x: 70, y: 18 } })
  const contextMenu = page.getByRole('menu', { name: 'More actions' })
  await contextMenu.waitFor()
  const contextLabels = await menuLabels(contextMenu)
  assert.ok(contextLabels.some((label) => label.startsWith('Rename Note: Alpha')), JSON.stringify(contextLabels))
  assert.ok(contextLabels.includes('Move to folder'), JSON.stringify(contextLabels))
  await page.keyboard.press('Escape')
  await expect(contextMenu).toHaveCount(0)

  await alphaRow.hover()
  await alphaRow.getByRole('button', { name: 'More actions for Alpha', exact: true }).click()
  const moreMenu = page.getByRole('menu', { name: 'More actions' })
  await moreMenu.waitFor()
  assert.deepEqual(await menuLabels(moreMenu), contextLabels)
  await page.keyboard.press('Escape')
  await expect(moreMenu).toHaveCount(0)

  // Moving diagonally through another entry toward the submenu keeps the submenu open.
  await alphaRow.click({ button: 'right', position: { x: 70, y: 18 } })
  const diagonalMenu = page.getByRole('menu', { name: 'More actions' })
  await diagonalMenu.waitFor()
  const moveFolder = diagonalMenu.getByRole('menuitem', { name: 'Move to folder' })
  await moveFolder.hover()
  const submenu = page.getByRole('menu', { name: 'Move to folder' })
  await submenu.waitFor()
  const parentBox = await moveFolder.boundingBox()
  const submenuBox = await submenu.boundingBox()
  const otherItem = await diagonalMenu.getByRole('menuitem', { name: 'Move to course' }).boundingBox()
  assert.ok(parentBox && submenuBox && otherItem, 'menu entries and submenu are laid out')
  const start = point(parentBox, 0.5)
  const nearLeft = submenuBox.x < parentBox.x
  const target = {
    x: nearLeft ? submenuBox.x + submenuBox.width - 24 : submenuBox.x + 24,
    y: submenuBox.y + submenuBox.height * 0.78,
  }
  await page.mouse.move(start.x, start.y)
  for (let step = 1; step <= 14; step += 1) {
    await page.mouse.move(
      start.x + ((target.x - start.x) * step) / 14,
      start.y + ((target.y - start.y) * step) / 14,
    )
  }
  await page.waitForTimeout(420)
  await expect(submenu, 'the submenu stays open while aiming diagonally through another item').toBeVisible()
  await submenu.getByRole('menuitemradio', { name: 'Top level', exact: true }).click()
  await expect(submenu).toHaveCount(0)

  // The platform modifier and Shift select a contiguous run, and Escape leaves selection mode.
  await alphaRow.locator('[data-row-open]').click({ modifiers: ['ControlOrMeta'] })
  await expect(sidebar.getByText('1 selected', { exact: true }), 'Modifier click selects one row').toBeVisible()
  await row('note-delta')
    .locator('[data-row-open]')
    .click({ modifiers: ['Shift'] })
  await expect(sidebar.getByText('3 selected', { exact: true }), 'Shift click extends the selection').toBeVisible()
  await expect(sidebar.locator('[data-row] [role="checkbox"][aria-checked="true"]'), 'selected checkboxes').toHaveCount(3)
  await expect(
    row('note-delta').getByRole('checkbox', { name: 'Select Delta', exact: true }),
    'Delta lies inside the selected range',
  ).toHaveAttribute('aria-checked', 'true')
  await expect(
    row('note-epsilon').getByRole('checkbox', { name: 'Select Epsilon', exact: true }),
    'Epsilon lies outside the selected range',
  ).toHaveAttribute('aria-checked', 'false')
  await page.keyboard.press('Escape')
  await expect(sidebar.getByText(/selected$/), 'Escape leaves selection mode').toHaveCount(0)
  await expect(sidebar.getByRole('button', { name: 'New Note', exact: true })).toBeVisible()

  // Dragging a row into a folder saves the move and shows it inside the folder.
  const gammaRowBox = await rowBox(row('note-gamma'))
  const folderBox = await rowBox(sidebar.locator('[data-folder="folder-reading"]'))
  await mouseDrag(page, point(gammaRowBox, 0.5), point(folderBox, 0.55))
  await expect
    .poll(() => requests.filter((entry) => entry.path.endsWith('/folder')).at(-1))
    .toEqual({
      method: 'PATCH',
      path: '/api/html_notes/task/note-gamma/folder',
      body: { folder_id: 'folder-reading' },
    })
  await expect(
    sidebar.locator('[data-folder="folder-reading"] [data-row="note-gamma"]'),
    'Gamma appears inside the Reading folder',
  ).toBeVisible()

  await row('note-gamma').locator('[data-row-open]').click({ button: 'right' })
  await contextMenu.waitFor()
  const nestedLabels = await menuLabels(contextMenu)
  assert.ok(nestedLabels.some((label) => label?.startsWith('Rename Note: Gamma')), JSON.stringify(nestedLabels))
  assert.ok(nestedLabels.includes('Move to folder'), JSON.stringify(nestedLabels))
  await page.keyboard.press('Escape')
  await expect(contextMenu).toHaveCount(0)

  // A failed order save rolls the list back and explains why; a later drag saves again.
  await filterButton().click()
  await page.getByRole('menuitemradio', { name: 'Manual order', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('skiplec.notes.sortMode'))).toBe('manual')
  await sidebar.locator('[data-row]').first().waitFor()
  const beforeFailure = await rowIds(page, sidebar)
  failNextReorder = true
  const beforeReorderCount = requests.filter((entry) => entry.path.endsWith('/reorder-notes')).length
  const epsilonBox = await rowBox(row('note-epsilon'))
  const betaBox = await rowBox(row('note-beta'))
  await mouseDrag(page, point(epsilonBox, 0.5), point(betaBox, 0.25))
  await expect
    .poll(() => requests.filter((entry) => entry.path.endsWith('/reorder-notes')).length)
    .toBe(beforeReorderCount + 1)
  const notice = sidebar.locator('[data-library-notice]').getByRole('alert')
  await expect(notice, 'failed save explains the rollback').toContainText('Could not save the new order.')
  await expect(notice).toContainText('Reorder failed')
  await waitRowIds(page, sidebar, beforeFailure, 'failed save rolls the order back')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('skiplec.notes.sortMode'))).toBe('manual')
  failNextReorder = false
  const epsilonBoxAgain = await rowBox(row('note-epsilon'))
  const betaBoxAgain = await rowBox(row('note-beta'))
  await mouseDrag(page, point(epsilonBoxAgain, 0.5), point(betaBoxAgain, 0.25))
  await expect
    .poll(() => requests.filter((entry) => entry.path.endsWith('/reorder-notes')).length)
    .toBe(beforeReorderCount + 2)
  await expect
    .poll(() => requests.filter((entry) => entry.path.endsWith('/reorder-notes')).at(-1)?.body.task_ids.indexOf('note-epsilon'))
    .toBeLessThan(4)

  // Touch: a 400ms hold starts a drag; the earlier slide stays scrolling.
  const touchContext = await context.browser().newContext({
    baseURL,
    hasTouch: true,
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    serviceWorkers: 'block',
  })
  touchContext.setDefaultTimeout(12_000)
  savedNotes = noteItems()
  const touchErrors = []
  try {
    await touchContext.route('**/*', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== new URL(baseURL).origin) return route.abort()
      if (!url.pathname.startsWith('/api/')) return route.continue()
      const input = { path: url.pathname, method: request.method(), request, url }
      const response = (await fixture(input)) ?? workbenchResponse(note, input)
      assert.ok(response, 'Unexpected touch request: ' + input.method + ' ' + input.path)
      await route.fulfill(response)
    })
    const touchPage = await touchContext.newPage()
    touchPage.on('pageerror', (error) => touchErrors.push(error))
    await touchPage.goto(baseURL + '/html-notes?note=note-alpha')
    await touchPage.locator('.tiptap').waitFor()
    const touchSidebar = touchPage.locator('aside[data-onboarding="sidebar"]')
    await touchSidebar.locator('[data-row]').first().waitFor()
    await waitRowIds(touchPage, touchSidebar, NOTE_IDS, 'touch view starts in manual order')
    const cdp = await touchContext.newCDPSession(touchPage)
    const touchPoint = (x, y) => [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }]
    const source = await rowBox(touchSidebar.locator('[data-row="note-delta"]'))
    const destination = await rowBox(touchSidebar.locator('[data-row="note-alpha"]'))
    const sourcePoint = point(source, 0.5, 0.6)
    const targetPoint = point(destination, 0.25, 0.6)
    const beforeTouchCount = requests.filter((entry) => entry.path.endsWith('/reorder-notes')).length
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: touchPoint(sourcePoint.x, sourcePoint.y),
    })
    await touchPage.waitForTimeout(520)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: touchPoint(sourcePoint.x, sourcePoint.y - 8),
    })
    await touchPage.waitForTimeout(60)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: touchPoint(targetPoint.x, targetPoint.y),
    })
    await touchPage.waitForTimeout(120)
    const dragOverlay = await touchPage.locator('[data-library-drag-overlay]').count()
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await touchPage.waitForTimeout(300)
    assert.equal(dragOverlay, 1, 'the long press shows a drag preview')
    await waitRowIds(
      touchPage,
      touchSidebar,
      ['note-delta', 'note-alpha', 'note-beta', 'note-gamma', 'note-epsilon'],
      'long press drag moves Delta before Alpha',
    )
    await expect
      .poll(() => requests.filter((entry) => entry.path.endsWith('/reorder-notes')).length)
      .toBe(beforeTouchCount + 1)
    const saved = touchPage.locator('[aria-live="polite"] > div').filter({ hasText: 'Saved' })
    await saved.getByRole('button', { name: 'Close', exact: true }).tap()
    await touchPage.setViewportSize({ width: 390, height: 844 })
    // The desktop URL carries panel=, which opens that panel's drawer on a phone.
    await touchPage.goto(baseURL + '/html-notes?note=note-alpha')
    await touchPage.getByRole('button', { name: 'Open Notes', exact: true }).tap()
    await touchSidebar.getByRole('button', { name: 'Filter and search' }).tap()
    await touchPage.getByRole('searchbox', { name: 'Search note titles' }).fill('a')
    await touchSidebar.getByRole('button', { name: 'Filter and search' }).tap()
    await expect(touchPage.getByRole('searchbox', { name: 'Search note titles' })).toHaveCount(0)
    for (const name of [
      'New Folder',
      'Filter and search',
      'Clear filters and search',
      'More actions for Alpha',
    ]) {
      const box = await rowBox(touchSidebar.getByRole('button', { name, exact: true }))
      assert.ok(box.width >= 40 && box.height >= 40, name + ' has a 40px touch target')
    }
    const header = touchSidebar.locator('[data-library-header]')
    assert.ok(await header.evaluate((node) => node.scrollWidth <= node.clientWidth), 'header fits on mobile')
    await touchSidebar.getByRole('button', { name: 'Clear filters and search' }).tap()
    const folderMenuBox = await rowBox(touchSidebar.getByRole('button', { name: 'More actions for Reading' }))
    assert.ok(folderMenuBox.width >= 40 && folderMenuBox.height >= 40, 'folder has a 40px touch target')
    assert.deepEqual(touchErrors, [], 'touch page has no page errors')
  } finally {
    await touchContext.close()
  }
}
