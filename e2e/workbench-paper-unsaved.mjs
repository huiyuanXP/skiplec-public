import assert from 'node:assert/strict'
import { showPanel } from './workbench-wait.mjs'
import {
  PAPER_TASK,
  PAPER_TEXT,
  PAPER_TITLE,
  SECOND_PAPER_TASK,
  SECOND_PAPER_TITLE,
  expectPaper,
  paperFixture,
} from './workbench-paper-fixture.mjs'

const PARAGRAPH = { position: { x: 30, y: 10 } }
const BLOCKS = ['p1-b1', 'p1-b2', 'p1-b3', 'p1-b4']

function gate() {
  let release
  const promise = new Promise((resolve) => {
    release = resolve
  })
  return { promise, release }
}

async function until(check, message) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.fail(message)
}

function wholeBlockAnchor(blockId, text) {
  return {
    start: { blockId, part: 'source', offset: 0, text: text.slice(0, 24) },
    end: { blockId, part: 'source', offset: text.length, text: text.slice(-24) },
  }
}

export default async function paperUnsaved({ page, api, navigate, checkpoint }) {
  const fixture = paperFixture(api, { secondPaper: true })
  const first = fixture.papers[PAPER_TASK]
  const second = fixture.papers[SECOND_PAPER_TASK]
  const rendered = '.markdown-renderer [data-mineru-block-id="p1-b1"]'
  const openPaper = (target = page) => navigate(target, () => target.goto('/paper-reader?paper=' + PAPER_TASK), rendered)
  const reloadPaper = () => navigate(page, () => page.reload(), rendered)
  const block = (id) => page.locator(`.markdown-renderer [data-mineru-block-id="${id}"]`)
  const highlighted = () =>
    page.evaluate(() => [...(CSS.highlights.get('paper-reader-highlight-yellow') ?? [])].map(String))
  const lensStatusText = () =>
    page.evaluate(() => document.querySelector('[data-testid="paper-reader-lens-status"]')?.textContent ?? '')
  const savesFor = (taskId) => fixture.saveRequests.filter((request) => request.taskId === taskId)

  const expectHighlighted = async (texts, message) => {
    const expected = [...texts].sort().join('|')
    let actual
    await until(async () => {
      actual = (await highlighted()).sort().join('|')
      return actual === expected
    }, message).catch((error) => {
      error.message += ': ' + JSON.stringify({ actual, expected })
      throw error
    })
  }

  const waitStatus = (text, message) => until(async () => (await lensStatusText()).includes(text), message)

  const expectStatusGone = (message) =>
    until(async () => (await page.getByTestId('paper-reader-lens-status').count()) === 0, message)

  const selectPaper = async (title) => {
    const files = await showPanel(page, 'Files')
    await files.getByRole('button', { name: title, exact: true }).click()
    await expectPaper(page, title)
  }

  const chooseHighlight = async () => {
    const highlight = page.getByRole('button', { name: 'Highlight', exact: true })
    if ((await highlight.getAttribute('aria-pressed')) !== 'true') await highlight.click()
    await until(async () => (await highlight.getAttribute('aria-pressed')) === 'true', 'Highlight is active')
    const yellow = page.locator('button.highlight-yellow')
    await yellow.waitFor()
    if ((await yellow.getAttribute('aria-pressed')) !== 'true') await yellow.click()
    await until(async () => (await yellow.getAttribute('aria-pressed')) === 'true', 'Yellow is chosen')
  }

  const chooseEraser = async () => {
    const highlight = page.getByRole('button', { name: 'Highlight', exact: true })
    if ((await highlight.getAttribute('aria-pressed')) !== 'true') await highlight.click()
    const eraser = page.getByTestId('highlight-eraser')
    await eraser.waitFor()
    if ((await eraser.getAttribute('aria-pressed')) !== 'true') await eraser.click()
    await until(async () => (await eraser.getAttribute('aria-pressed')) === 'true', 'Eraser is chosen')
  }

  const markBlock = async (id) => {
    await block(id).scrollIntoViewIfNeeded()
    await block(id).click(PARAGRAPH)
  }

  first.saveStatus = 503
  await openPaper()
  await block('p1-b1').waitFor()
  await chooseHighlight()
  await markBlock('p1-b1')
  await expectHighlighted([PAPER_TEXT['p1-b1']], 'The first paper paints its new highlight')
  await waitStatus('could not be saved', 'A failed save shows the status bar')
  assert.equal(first.workspace.annotations.length, 0, 'The failed save leaves the stored copy empty')
  const failed = savesFor(PAPER_TASK).find((request) => request.status === 503)
  assert.ok(failed?.groupId, 'The failed edit has an undo group')
  assert.equal(first.undoGroups.size, 0, 'A rejected save creates no checkpoint')
  await checkpoint('01-save-failed')

  await selectPaper(SECOND_PAPER_TITLE)
  await expectHighlighted([], 'The second paper starts without the first paper highlight')
  await waitStatus(PAPER_TITLE, 'The status bar names the first paper')
  assert.ok(!(await lensStatusText()).includes('could not be saved'), 'The second paper has no unsaved edit of its own')
  await chooseHighlight()
  await markBlock('p1-b4')
  await expectHighlighted([PAPER_TEXT['p1-b4']], 'The second paper paints its own highlight')
  await until(
    () => second.version === 1 && second.workspace.annotations.length === 1,
    'The second paper saves its highlight',
  )
  assert.equal(second.workspace.annotations[0].selectedText, PAPER_TEXT['p1-b4'])
  assert.equal(savesFor(SECOND_PAPER_TASK).at(-1)?.status, 200, 'The second paper save succeeds')
  assert.ok((await lensStatusText()).includes(PAPER_TITLE), 'The first paper still waits to be saved')
  await checkpoint('02-second-paper')

  await selectPaper(PAPER_TITLE)
  await expectHighlighted([PAPER_TEXT['p1-b1']], 'The first paper keeps its unsaved highlight')
  await waitStatus('could not be saved', 'The first paper still shows its unsaved status')
  await checkpoint('03-back-first')

  await page.evaluate(() => {
    window.__paperUnsavedMarker = 'kept'
  })
  const unloadDialogs = []
  let unloadDismissed = false
  let unloadReloadSettled = false
  const onUnloadDialog = async (dialog) => {
    unloadDialogs.push({ type: dialog.type(), message: dialog.message() })
    await dialog.dismiss()
    unloadDismissed = true
  }
  page.on('dialog', onUnloadDialog)
  const unloadReload = page
    .reload()
    .catch((error) => error)
    .finally(() => {
      unloadReloadSettled = true
    })
  await until(() => unloadDialogs.length > 0 || unloadReloadSettled, 'Refreshing with unsaved highlights asks first')
  assert.equal(unloadDialogs[0]?.type, 'beforeunload', 'The refresh prompt is a beforeunload dialog')
  await until(() => unloadDismissed, 'The refresh prompt is dismissed')
  await until(() => unloadReloadSettled, 'The cancelled refresh settles')
  await unloadReload
  page.off('dialog', onUnloadDialog)
  assert.equal(await page.evaluate(() => window.__paperUnsavedMarker), 'kept', 'Dismissing keeps the page in place')
  assert.equal(new URL(page.url()).pathname, '/paper-reader')
  await expectHighlighted([PAPER_TEXT['p1-b1']], 'The cancelled refresh keeps the highlight')
  await waitStatus('could not be saved', 'The cancelled refresh keeps the status bar')
  await checkpoint('04-beforeunload-cancelled')

  first.saveStatus = null
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expectStatusGone('The status bar clears once save succeeds')
  await until(
    () =>
      first.version === 1 &&
      second.version === 1 &&
      first.workspace.annotations.length === 1 &&
      second.workspace.annotations.length === 1,
    'Both papers store their annotations after recovery',
  )
  assert.equal(first.workspace.annotations[0].selectedText, PAPER_TEXT['p1-b1'])
  assert.equal(second.workspace.annotations[0].selectedText, PAPER_TEXT['p1-b4'])
  await expectHighlighted([PAPER_TEXT['p1-b1']], 'The first paper keeps its saved highlight')
  assert.equal(savesFor(PAPER_TASK).at(-1).groupId, failed.groupId, 'Recovery saves the original undo group')
  assert.ok(first.undoGroups.has(failed.groupId))
  await checkpoint('05-recovered')

  await page.evaluate(() => {
    window.__beforeReloadMarker = 'present'
  })
  const refreshDialogs = []
  const onRefreshDialog = async (dialog) => {
    refreshDialogs.push(dialog.type())
    await dialog.dismiss()
  }
  page.on('dialog', onRefreshDialog)
  await reloadPaper()
  page.off('dialog', onRefreshDialog)
  assert.deepEqual(refreshDialogs, [], 'A saved paper refreshes without a prompt')
  assert.equal(await page.evaluate(() => window.__beforeReloadMarker), undefined, 'The page actually reloaded')
  await expectHighlighted([PAPER_TEXT['p1-b1']], 'The reload keeps the saved highlight')
  await expectStatusGone('The reload shows no status bar')
  await checkpoint('05-reloaded')

  const externalText = PAPER_TEXT['p1-b4']
  first.workspace = {
    ...first.workspace,
    annotations: [
      ...first.workspace.annotations,
      {
        id: 'external-annotation',
        anchor: wholeBlockAnchor('p1-b4', externalText),
        blockIds: ['p1-b4'],
        selectedText: externalText,
        selectedHtml: `<p>${externalText}</p>`,
        noteText: 'From another tab',
        color: 'yellow',
        createdAt: 1,
      },
    ],
  }
  first.version += 1
  assert.equal(first.version, 2, 'The other tab advances the stored version')
  await page.evaluate(() => {
    window.__lensStatusSeen = false
    const observer = new MutationObserver(() => {
      if (document.querySelector('[data-testid="paper-reader-lens-status"]')) window.__lensStatusSeen = true
    })
    observer.observe(document.body, { childList: true, subtree: true })
    window.__lensStatusObserver = observer
  })
  await chooseHighlight()
  await markBlock('p1-b2')
  await expectHighlighted(
    [PAPER_TEXT['p1-b1'], PAPER_TEXT['p1-b4'], PAPER_TEXT['p1-b2']],
    'The conflict keeps both the external and the new highlight on screen',
  )
  await until(
    () => first.version === 3 && first.workspace.annotations.length === 3,
    'The merged workspace reaches the server',
  )
  await expectStatusGone('A merged conflict leaves no status bar')
  const statusSeen = await page.evaluate(() => {
    window.__lensStatusObserver?.disconnect()
    return window.__lensStatusSeen
  })
  assert.equal(statusSeen, false, 'No status bar appears during the merge')
  const conflictSave = fixture.saveRequests.find((request) => request.taskId === PAPER_TASK && request.status === 409)
  assert.ok(conflictSave, 'The stale save is answered with 409')
  assert.equal(conflictSave.baseVersion, 1)
  const mergedSave = savesFor(PAPER_TASK)
    .filter((request) => request.status === 200)
    .at(-1)
  assert.equal(mergedSave?.baseVersion, 2, 'The merged save uses the version from the conflict response')
  assert.ok(conflictSave.groupId)
  assert.equal(mergedSave.groupId, conflictSave.groupId, 'Merging retains the same undo group')
  const { before, after } = first.undoGroups.get(mergedSave.groupId)
  assert.ok(before.some((item) => item.id === 'external-annotation'), 'Undo starts from the other tab’s version')
  assert.deepEqual(after, mergedSave.workspace.annotations)
  assert.ok(mergedSave.workspace.annotations.some((annotation) => annotation.id === 'external-annotation'))
  assert.ok(mergedSave.workspace.annotations.some((annotation) => annotation.selectedText === PAPER_TEXT['p1-b2']))
  assert.deepEqual(
    first.workspace.annotations.map((annotation) => annotation.selectedText).sort(),
    [PAPER_TEXT['p1-b1'], PAPER_TEXT['p1-b2'], PAPER_TEXT['p1-b4']].sort(),
  )
  const externalSaved = first.workspace.annotations.find((annotation) => annotation.id === 'external-annotation')
  assert.equal(externalSaved?.noteText, 'From another tab')
  const notes = await showPanel(page, 'Notes')
  const entries = notes.getByTestId('paper-reader-selection-annotation')
  await until(async () => (await entries.count()) === 3, 'The Notes list shows every merged annotation')
  const entryTexts = await entries.allInnerTexts()
  assert.ok(
    entryTexts.some((text) => text.includes('From another tab')),
    'The Notes list shows the external annotation',
  )
  assert.ok(
    entryTexts.some((text) => text.includes(PAPER_TEXT['p1-b2'])),
    'The Notes list shows the newly drawn highlight',
  )
  await checkpoint('06-conflict-merged')

  const readGate = gate()
  let readStarted = false
  await page.evaluate(() => {
    window.__beforeHeldReload = 'present'
  })
  first.readHold = () => {
    readStarted = true
    return readGate.promise
  }
  await reloadPaper()
  await until(() => readStarted, 'The reload holds its workspace read')
  assert.equal(await page.evaluate(() => window.__beforeHeldReload), undefined, 'The page reloaded before the read returns')
  await chooseHighlight()
  await markBlock('p1-b3')
  await expectHighlighted([PAPER_TEXT['p1-b3']], 'A highlight drawn during a pending read appears at once')
  assert.equal(first.workspace.annotations.length, 3, 'The pending read leaves the stored workspace unchanged')
  await checkpoint('07-before-load-released')

  first.readHold = null
  readGate.release()
  const allTexts = BLOCKS.map((id) => PAPER_TEXT[id])
  await expectHighlighted(allTexts, 'The loaded workspace and the early highlight paint together')
  await until(
    () => first.version === 4 && first.workspace.annotations.length === 4,
    'The early highlight is saved after the read returns',
  )
  await expectStatusGone('The merged early highlight leaves no status bar')
  assert.deepEqual([...first.workspace.annotations.map((annotation) => annotation.selectedText)].sort(), [...allTexts].sort())
  await checkpoint('07-after-load-merged')

  first.saveStatus = 503
  await chooseEraser()
  await markBlock('p1-b2')
  const afterErase = [PAPER_TEXT['p1-b1'], PAPER_TEXT['p1-b3'], PAPER_TEXT['p1-b4']]
  await expectHighlighted(afterErase, 'Erasing removes the paragraph highlight at once')
  await waitStatus('could not be saved', 'The erased highlight waits to be saved')
  assert.equal(first.workspace.annotations.length, 4, 'The failed erase has not reached the server')
  await checkpoint('08-erased-unsaved')

  await selectPaper(SECOND_PAPER_TITLE)
  await expectHighlighted([PAPER_TEXT['p1-b4']], 'The second paper keeps its own highlight')
  await waitStatus(PAPER_TITLE, 'The second paper points to the first paper’s unsaved erase')
  await checkpoint('08-erased-switched-away')

  await selectPaper(PAPER_TITLE)
  await expectHighlighted(afterErase, 'The first paper stays erased after switching back')
  await waitStatus('could not be saved', 'The first paper still waits to save its erase')
  await checkpoint('08-erased-back')

  first.saveStatus = null
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expectStatusGone('The status bar clears after the erased highlight saves')
  await until(
    () =>
      first.version === 5 &&
      first.workspace.annotations.length === 3 &&
      !first.workspace.annotations.some((annotation) => annotation.selectedText === PAPER_TEXT['p1-b2']),
    'The stored workspace no longer has the erased highlight',
  )
  assert.equal(second.version, 1, 'The second paper was untouched by the first paper erase')
  await checkpoint('08-erased-saved')

  await page.evaluate(() => localStorage.setItem('app_language', 'zh'))
  await reloadPaper()
  await page.getByRole('toolbar', { name: '论文工具' }).waitFor()
  first.saveStatus = 503
  const zhHighlight = page.getByRole('button', { name: '高亮', exact: true })
  if ((await zhHighlight.getAttribute('aria-pressed')) !== 'true') await zhHighlight.click()
  await page.getByTestId('highlight-eraser').click()
  await markBlock('p1-b3')
  const chineseRemaining = [PAPER_TEXT['p1-b1'], PAPER_TEXT['p1-b4']]
  await expectHighlighted(chineseRemaining, 'The Chinese UI erases the paragraph highlight at once')
  await waitStatus('最近的笔记和高亮未能保存', 'The Chinese status bar reports the failed save')
  await until(async () => {
    const text = await lensStatusText()
    return text.includes('最近的笔记和高亮未能保存') && text.includes('重试')
  }, 'The Chinese status bar shows its retry action')
  assert.equal(first.workspace.annotations.length, 3, 'The failed Chinese erase has not reached the server')
  await checkpoint('09-chinese-status')

  first.saveStatus = null
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await until(
    async () => (await page.getByTestId('paper-reader-lens-status').count()) === 0,
    'The Chinese status bar clears after saving',
  )
  await until(
    () =>
      first.version === 6 &&
      first.workspace.annotations.length === 2 &&
      !first.workspace.annotations.some((annotation) => annotation.selectedText === PAPER_TEXT['p1-b3']),
    'The Chinese erase reaches the stored workspace',
  )
  await expectHighlighted(chineseRemaining, 'The Chinese page keeps the two remaining highlights')
  await checkpoint('09-chinese-saved')
}
