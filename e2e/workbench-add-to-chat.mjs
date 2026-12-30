import assert from 'node:assert/strict'
import { expect } from './workbench-wait.mjs'

const VIBE_ANSWER = 'The median is the middle value in an ordered sample.'
const VIBE_NODE = {
  id: 'chat01',
  parent_id: null,
  anchor_text: 'MedianQA373',
  anchor_source: 'note',
  anchor_start: null,
  anchor_turn_id: null,
  question: null,
  answer: VIBE_ANSWER,
  diagram: null,
  model: 'smoke-model',
  created_at: '2026-01-01T00:00:00Z',
}

const ALPHA = 'Alpha passage for chat.'
const BETA = 'Beta passage for chat.'
const GAMMA = 'Gamma passage for chat.'
const DELTA = 'Delta mouse selection.'
const EPSILON = 'Epsilon mobile passage.'
const QUESTION = 'Follow up about alpha.'

export default async function addToChat({ page, api, note, open, checkpoint }) {
  note.content = [`# ${note.title}`, ALPHA, BETA, GAMMA, DELTA, EPSILON].join('\n\n')
  api(({ method, path }) => {
    if (method === 'GET' && path === `/api/vibe-study/notes/${note.taskId}/tree`) {
      return { json: { task_id: note.taskId, nodes: [VIBE_NODE], version: 1 } }
    }
  })

  const chat = () => page.getByRole('region', { name: 'Chat', exact: true })
  const vibe = () => page.getByRole('region', { name: 'Vibe Study', exact: true })
  const icon = (panel) => page.locator(`[data-panel-icon="${panel}"]`)
  const contextText = () => chat().getByRole('textbox', { name: 'Context added', exact: true })
  const input = () => page.locator('#chat-input')
  const toolbar = () => page.getByRole('toolbar', { name: 'Selection toolbar' })

  async function select(text) {
    const paragraph = page.locator('.tiptap p').filter({ hasText: text })
    await paragraph.evaluate((element) => element.scrollIntoView({ block: 'center' }))
    const box = await paragraph.evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      const { left, right, top, height } = range.getBoundingClientRect()
      return { left, right, y: top + height / 2 }
    })
    await page.mouse.move(box.left + 1, box.y)
    await page.mouse.down()
    await page.mouse.move(box.right - 1, box.y, { steps: 12 })
    await page.mouse.up()
    assert.equal(await page.evaluate(() => window.getSelection()?.toString().trim()), text)
    await expect(toolbar(), 'Dragging the paragraph opens the selection toolbar').toBeVisible()
  }

  const addToChat = () => toolbar().getByRole('button', { name: 'Add to Chat', exact: true }).click()

  // a. The right slot shows Vibe Study; adding a note selection brings Chat on screen.
  await open(page, 'vibe')
  await vibe().waitFor()
  await vibe().getByRole('tab', { name: 'Deep dive' }).click()
  await expect(vibe().getByText(VIBE_ANSWER, { exact: true }), 'Vibe shows the stored branch').toBeVisible()
  const selectedTab = vibe().locator('[role="tab"][aria-selected="true"]')
  const tabName = (await selectedTab.getAttribute('aria-label')) || (await selectedTab.innerText())
  await select(ALPHA)
  await addToChat()
  await expect(chat(), 'Chat replaces Vibe Study in the right slot').toBeVisible()
  await expect(contextText(), 'Chat holds the selected quote').toHaveValue(ALPHA)
  await expect(input(), 'Chat input takes focus').toBeFocused()
  await page.keyboard.type(QUESTION)
  await expect(input(), 'Typing lands in the Chat input').toHaveValue(QUESTION)
  await checkpoint('add-to-chat-opens-chat')

  // b. Vibe Study keeps its tab and text; Chat keeps the quote and the draft.
  await icon('vibe').click()
  await expect(vibe(), 'Vibe returns').toBeVisible()
  await expect(vibe().getByText(VIBE_ANSWER, { exact: true }), 'Vibe keeps its branch text').toBeVisible()
  await expect(vibe().getByRole('tab', { name: tabName, selected: true }), 'Vibe keeps its selected tab').toBeVisible()
  await icon('chat').click()
  await expect(chat(), 'Chat returns').toBeVisible()
  await expect(contextText(), 'Chat keeps the quote after switching').toHaveValue(ALPHA)
  await expect(input(), 'Chat keeps the typed draft after switching').toHaveValue(QUESTION)

  // c. Chat on the left rail still receives the next selection.
  await icon('chat').press('Alt+Shift+KeyL')
  await expect(page.locator('[data-slot="left"] [data-panel="chat"]'), 'Chat moved to the left rail').toBeVisible()
  await expect(page.locator('[data-slot="right"] [data-panel="chat"]'), 'Chat leaves the right rail').toHaveCount(0)
  await select(BETA)
  await addToChat()
  await expect(page.locator('[data-slot="left"] [data-panel="chat"]'), 'Chat stays on the left').toBeVisible()
  await expect(contextText(), 'Left Chat receives the new quote').toHaveValue(BETA)
  await expect(input(), 'Left Chat input takes focus').toBeFocused()
  await checkpoint('add-to-chat-left-slot')

  // d. A split showing Chat keeps its layout when another selection is added.
  await icon('chat').press('Alt+Shift+KeyR')
  await expect(page.locator('[data-slot="right"] [data-panel="chat"]'), 'Chat moved back to the right').toBeVisible()
  await icon('vibe').click({ modifiers: ['Shift'] })
  const split = page.locator('[data-slot="right"] [data-split-handle]')
  await expect(chat(), 'Chat is visible in the split').toBeVisible()
  await expect(vibe(), 'Vibe is visible in the split').toBeVisible()
  await expect(split, 'The split divider starts at half').toHaveAttribute('aria-valuenow', '50')
  await select(GAMMA)
  await addToChat()
  await expect(chat(), 'Chat stays in the split').toBeVisible()
  await expect(vibe(), 'Vibe stays in the split').toBeVisible()
  await expect(split, 'The split divider keeps its share').toHaveAttribute('aria-valuenow', '50')
  await expect(contextText(), 'Split Chat receives the new quote').toHaveValue(GAMMA)
  await expect(input(), 'Split Chat input takes focus').toBeFocused()
  await checkpoint('add-to-chat-split')

  // e. A plain mouse selection opens the confirm popup and leaves the attached quote alone.
  await select(DELTA)
  const popup = chat().locator('[data-quoted-context-popup]')
  await expect(popup, 'Plain selection opens the quote popup').toBeVisible()
  await expect(popup, 'Popup shows the mouse selection').toContainText(DELTA)
  await expect(contextText(), 'Attached quote stays unchanged').toHaveValue(GAMMA)

  // f. At 390px the selection opens the Chat drawer with the quote and focused input.
  await page.setViewportSize({ width: 390, height: 844 })
  await open(page)
  await select(EPSILON)
  await addToChat()
  const drawer = page.getByRole('dialog', { name: 'Chat', exact: true })
  await expect(drawer, 'Chat drawer opens on a narrow screen').toBeVisible()
  await expect(contextText(), 'Drawer Chat holds the mobile quote').toHaveValue(EPSILON)
  await expect(input(), 'Drawer Chat input takes focus').toBeFocused()
  await checkpoint('add-to-chat-mobile')
}
