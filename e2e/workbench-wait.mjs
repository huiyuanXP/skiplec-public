/** Waiting helpers for the workbench scenarios; e2e/README.md says when to use which. */
import assert from 'node:assert/strict'
import { expect as playwrightExpect } from 'playwright/test'

/** Playwright's auto-retrying assertions, with the same limit as every other wait of a scenario. */
export const expect = playwrightExpect.configure({ timeout: 12_000 })

/** The element's box once it stopped moving: `page.mouse` presses a point without waiting for it, unlike `click()`. */
export async function stableBox(locator) {
  const element = await locator.elementHandle()
  await element.waitForElementState('stable')
  const box = await element.boundingBox()
  await element.dispose()
  if (!box) throw new Error('The element is not laid out: ' + locator)
  return box
}

export async function drag(page, source, destination, preview) {
  const box = await stableBox(source)
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  try {
    if (destination.target) {
      await page.mouse.move(x, y + 20, { steps: 3 })
      const target = await stableBox(destination.target)
      await page.mouse.move(target.x + target.width / 2, target.y + target.height * destination.fraction, { steps: 18 })
    } else {
      await page.mouse.move(x + destination.dx, y + destination.dy, { steps: 12 })
    }
    await preview?.()
  } finally {
    await page.mouse.up()
    // Queue behind dnd-kit's 50 ms pointerup timer so the next click reaches its target.
    await page.evaluate(() => new Promise((done) => setTimeout(done, 50)))
  }
}

/** Coordinate clicks verify that the wheel alone reveals the target in a short panel. */
export async function wheelAndClick(page, panel, target, label, wheelOffsetY) {
  await expect(target, label + ' attached').toBeAttached()
  const shell = await stableBox(panel)
  const row = await stableBox(target)
  const middle = shell.y + shell.height / 2
  await page.mouse.move(shell.x + shell.width / 2, shell.y + (wheelOffsetY ?? shell.height / 2))
  await page.mouse.wheel(0, row.y + row.height / 2 - middle)
  await expect(target, 'Wheel reveals ' + label).toBeInViewport({ ratio: 1 })
  const box = await stableBox(target)
  assert(box.y >= shell.y && box.y + box.height <= shell.y + shell.height, label + ' fully inside panel')
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  assert(await target.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x, y)), [x, y]), label + ' hit')
  await page.mouse.click(x, y)
}

/**
 * Opens a chapter outline from the keyboard. Moving the pointer onto the trigger expands the
 * outline on hover and its list covers the trigger, so a mouse click can land on the list.
 * Enter focuses the trigger and runs `openRail`, which keeps an already expanded outline open.
 */
export async function openOutline(trigger) {
  await trigger.press('Enter')
  await expect(trigger, 'outline is expanded').toHaveAttribute('aria-expanded', 'true')
}

/** Rail buttons toggle a shown panel closed. The drawer uses the same pressed state for selection. */
export async function showPanel(root, name) {
  const button = root.getByRole('button', { name, exact: true }).and(root.locator('[aria-pressed]'))
  await expect(button, name + ' panel switch').toBeVisible()
  if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click()
  await expect(button, name + ' selected').toHaveAttribute('aria-pressed', 'true')
  const panel = root.getByRole('region', { name, exact: true })
  await expect(panel, name + ' panel content').toBeVisible()
  return panel
}
