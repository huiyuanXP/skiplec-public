import assert from 'node:assert/strict'
import { paperFixture, PAPER_TASK } from './workbench-paper-fixture.mjs'
import { layoutFixture } from './workbench-layout.mjs'
import { expect } from './workbench-wait.mjs'

const NOTE_LAYOUT_KEY = 'skiplec.workbench.layout'
const PAPER_LAYOUT_KEY = 'skiplec.paper-reader.layout'

const stored = (page, key) =>
  page.evaluate((name) => JSON.parse(localStorage.getItem(name) || 'null'), key)

const visiblePanels = (page, slot) =>
  page
    .locator(`[data-slot="${slot}"] [data-panel]:not([hidden])`)
    .evaluateAll((panels) => panels.map((panel) => panel.getAttribute('data-panel')))

async function waitSplit(page, slot, panels, ratio) {
  await expect
    .poll(async () => {
      const layout = await stored(page, NOTE_LAYOUT_KEY)
      return layout?.slots[slot].view
    }, `${slot} slot saves the split ${panels.join('/')}`)
    .toMatchObject({ kind: 'split', panels, ...(ratio === undefined ? {} : { ratio }) })
}

async function mouseDrag(page, from, to) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(from.x + 10, from.y + 6, { steps: 3 })
  await page.mouse.move(to.x, to.y, { steps: 16 })
  await page.waitForTimeout(140)
  await page.mouse.up()
  await page.evaluate(() => new Promise((done) => setTimeout(done, 60)))
}

const centre = (box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 })

async function dragIcon(page, panel, target) {
  const icon = await page.locator(`[data-panel-icon="${panel}"]`).boundingBox()
  const destination = await target.boundingBox()
  assert.ok(icon && destination, `icon ${panel} and target are laid out`)
  await mouseDrag(page, centre(icon), {
    x: destination.x + destination.width / 2,
    y: destination.y + destination.height * 0.72,
  })
}

export default async function panels({ page, api, note, open, reload }) {
  layoutFixture(api, note)
  paperFixture(api)
  const paperProgress = (id) => ({ paper_id: id, read_fraction: 0.35, opened: true })
  api(({ method, path, request }) => {
    const match = /^\/api\/progress\/papers\/([^/]+)(\/reading)?$/.exec(path)
    if (match && method === 'GET') return { json: paperProgress(decodeURIComponent(match[1])) }
    if (match && match[2] && method === 'PUT') {
      return {
        json: {
          ...paperProgress(decodeURIComponent(match[1])),
          read_fraction: request.postDataJSON().furthest_fraction,
        },
      }
    }
  })

  await open(page)
  await page.locator('.tiptap').waitFor()
  await expect(
    page.locator('[data-panel-icon="pdf"]'),
    'the PDF panel is available for this note',
  ).not.toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByRole('region', { name: 'Notes', exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Vibe Study', exact: true })).toBeVisible()

  // Dragging an icon to the other rail moves that panel there.
  const leftRail = page.locator('[data-slot-rail="left"]')
  const rightRail = page.locator('[data-slot-rail="right"]')
  await dragIcon(page, 'chat', leftRail)
  await expect(leftRail.locator('[data-panel-icon="chat"]')).toBeVisible()
  await expect(rightRail.locator('[data-panel-icon="chat"]')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Chat', exact: true })).toBeVisible()
  const swapped = await stored(page, NOTE_LAYOUT_KEY)
  assert.ok(swapped.slots.left.panels.includes('chat'), 'Chat joins the left rail')
  assert.ok(!swapped.slots.right.panels.includes('chat'), 'Chat leaves the right rail')
  assert.equal(swapped.slots.left.view.panel, 'chat', 'Chat is shown on the left')

  // Dragging the Chat title onto the lower half of Vibe Study stacks them top and bottom.
  const chatHeader = await page
    .locator('[data-slot="left"] [data-panel="chat"] [data-panel-handle]')
    .boundingBox()
  const vibePanel = await page.locator('[data-slot="right"] [data-panel="vibe"]').boundingBox()
  assert.ok(chatHeader && vibePanel, 'Chat header and Vibe Study panel are laid out')
  await mouseDrag(
    page,
    { x: chatHeader.x + chatHeader.width * 0.6, y: chatHeader.y + chatHeader.height / 2 },
    { x: vibePanel.x + vibePanel.width / 2, y: vibePanel.y + vibePanel.height * 0.78 },
  )
  await waitSplit(page, 'right', ['vibe', 'chat'], 0.5)
  await expect.poll(() => visiblePanels(page, 'right'), 'Vibe Study and Chat are both shown on the right').toEqual([
    'vibe',
    'chat',
  ])
  const split = page.locator('[data-slot="right"] [data-split-handle]')
  await expect(split, 'the stacked panels have a horizontal divider').toHaveAttribute('aria-orientation', 'horizontal')
  await expect(split).toHaveAttribute('aria-valuenow', '50')

  // Dragging the split divider changes the share; double click restores the default.
  const splitBox = await split.boundingBox()
  assert.ok(splitBox, 'split divider is laid out')
  await mouseDrag(page, centre(splitBox), { x: splitBox.x + splitBox.width / 2, y: splitBox.y + 90 })
  const dragged = Number(await split.getAttribute('aria-valuenow'))
  assert.ok(dragged > 50, 'dragging down gives the first panel more room: ' + dragged)
  await expect.poll(async () => (await stored(page, NOTE_LAYOUT_KEY)).slots.right.view.ratio).toBeGreaterThan(0.5)
  await split.dblclick()
  await expect(split, 'double click restores the 50/50 split').toHaveAttribute('aria-valuenow', '50')
  await expect.poll(async () => (await stored(page, NOTE_LAYOUT_KEY)).slots.right.view.ratio).toBe(0.5)

  // Dragging the right slot divider below half its minimum collapses the slot; expanding restores it.
  const rightDivider = page.getByRole('separator', { name: 'Resize chat panel' })
  const dividerBox = await rightDivider.boundingBox()
  assert.ok(dividerBox, 'right slot divider is laid out')
  await mouseDrag(
    page,
    { x: dividerBox.x + dividerBox.width / 2, y: dividerBox.y + 200 },
    { x: dividerBox.x + 360, y: dividerBox.y + 200 },
  )
  await expect.poll(async () => (await stored(page, NOTE_LAYOUT_KEY)).slots.right.collapsed, 'narrow slot collapses').toBe(true)
  await expect(page.locator('[data-slot="right"]'), 'collapsed right slot is hidden').toBeHidden()
  await page.getByRole('button', { name: 'Expand right panel' }).click()
  await expect(page.getByRole('region', { name: 'Chat', exact: true }), 'expanding restores both panels').toBeVisible()
  await expect(page.getByRole('region', { name: 'Vibe Study', exact: true })).toBeVisible()
  await expect(split).toHaveAttribute('aria-valuenow', '50')

  // Reset restores the default layout and its notification Undo brings the split back.
  await expect(page.getByRole('region', { name: 'Notes', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Reset layout' }).click()
  await expect.poll(async () => (await stored(page, NOTE_LAYOUT_KEY)).slots.right.view, 'reset restores the default view').toEqual({
    kind: 'one',
    panel: 'vibe',
  })
  await expect(page.locator('[data-slot="right"] [data-split-handle]')).toHaveCount(0)
  const resetNotice = page.locator('[aria-live="polite"]').filter({ hasText: 'Layout reset' })
  await expect(resetNotice, 'reset shows an undo notification').toBeVisible()
  await resetNotice.getByRole('button', { name: 'Undo', exact: true }).click()
  await waitSplit(page, 'right', ['vibe', 'chat'], 0.5)
  await expect(page.locator('[data-slot="right"] [data-split-handle]')).toHaveAttribute('aria-valuenow', '50')

  // The layout survives a reload.
  const savedBeforeReload = await stored(page, NOTE_LAYOUT_KEY)
  await reload(page)
  await page.locator('.tiptap').waitFor()
  await expect.poll(() => visiblePanels(page, 'right'), 'split survives reload').toEqual(['vibe', 'chat'])
  await expect(page.getByRole('region', { name: 'Notes', exact: true })).toBeVisible()
  assert.deepEqual((await stored(page, NOTE_LAYOUT_KEY)).slots.right, savedBeforeReload.slots.right)

  // The paper page keeps its own layout file and never writes the note's layout.
  const noteLayout = await stored(page, NOTE_LAYOUT_KEY)
  await page.goto('/paper-reader?paper=' + PAPER_TASK)
  await page.getByTestId('paper-reader-markdown-content').waitFor({ timeout: 30_000 })
  await expect(page.locator('[data-panel-icon="files"]')).toBeVisible()
  const paperRail = page.locator('[data-slot-rail="right"]')
  const paperLeftRail = page.locator('[data-slot-rail="left"]')
  await dragIcon(page, 'files', paperRail)
  await expect(paperRail.locator('[data-panel-icon="files"]'), 'Files moved to the paper right rail').toBeVisible()
  await expect(paperLeftRail.locator('[data-panel-icon="files"]')).toHaveCount(0)
  const paperLayout = await stored(page, PAPER_LAYOUT_KEY)
  assert.ok(paperLayout.slots.right.panels.includes('files'), 'paper layout stores Files on the right')
  assert.deepEqual(await stored(page, NOTE_LAYOUT_KEY), noteLayout, 'paper layout changes leave the note layout alone')
  await expect(page.getByRole('region', { name: 'Files', exact: true })).toBeVisible()

  await page.reload()
  await page.getByTestId('paper-reader-markdown-content').waitFor({ timeout: 30_000 })
  await expect(paperRail.locator('[data-panel-icon="files"]'), 'paper layout survives reload').toBeVisible()
  assert.deepEqual(await stored(page, NOTE_LAYOUT_KEY), noteLayout, 'paper reload leaves the note layout alone')

  await page.goto('/html-notes?note=' + note.taskId)
  await page.locator('.tiptap').waitFor()
  await expect.poll(() => visiblePanels(page, 'right'), 'note layout is still its own saved split').toEqual(['vibe', 'chat'])
  await expect(page.locator('[data-slot="right"] [data-split-handle]')).toHaveAttribute('aria-valuenow', '50')
  assert.deepEqual((await stored(page, NOTE_LAYOUT_KEY)).slots.right, noteLayout.slots.right)
}
