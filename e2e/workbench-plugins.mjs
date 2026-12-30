import assert from 'node:assert/strict'

export default async function plugins({ page, open, reload, checkpoint }) {
  await open(page, 'vibe')
  const region = (name) => page.getByRole('region', { name, exact: true })
  const icon = (panel) => page.locator(`[data-panel-icon="${panel}"]`)
  const right = page.locator('[data-slot="right"]')

  await region('Vibe Study').waitFor()
  await region('Notes').waitFor()
  await checkpoint('plugins-vibe-default')

  // A stored layout and an old panel=vibe link still open Vibe Study on the right.
  await page.evaluate(() =>
    localStorage.setItem(
      'skiplec.workbench.layout',
      JSON.stringify({
        version: 1,
        slots: {
          left: { panels: ['notes', 'pdf', 'video'], view: { kind: 'one', panel: 'notes' }, collapsed: false, size: null },
          right: { panels: ['vibe', 'chat'], view: { kind: 'one', panel: 'vibe' }, collapsed: false, size: null },
          top: { panels: ['map'], view: { kind: 'one', panel: 'map' }, collapsed: true, size: null },
        },
      }),
    ),
  )
  await reload(page)
  await region('Vibe Study').waitFor()
  await checkpoint('plugins-old-layout')

  // Disabling the optional Vibe Study plugin leaves Chat on the right and core panels working.
  await page.evaluate(() => localStorage.setItem('skiplec.plugins.disabled', JSON.stringify(['vibe-study'])))
  await reload(page)
  await region('Chat').waitFor()
  await region('Notes').waitFor()
  await page.locator('.tiptap').waitFor()
  assert.equal(await icon('vibe').count(), 0, 'the disabled plugin removes its panel icon')
  assert.equal(await icon('chat').count(), 1, 'the core Chat icon remains')
  assert.equal(await right.locator('[data-panel="vibe"]').count(), 0)
  assert.equal(await right.locator('[data-panel="chat"]').count(), 1)
  await checkpoint('plugins-vibe-disabled-chat')

  // Core panels keep working after the optional plugin is gone.
  assert.equal(await icon('map').count(), 1, 'the core MindMap icon remains')
  await icon('notes').click()
  await page.waitForFunction(() => {
    const slot = document.querySelector('[data-slot="left"]')
    return slot?.getAttribute('hidden') !== null || slot?.hasAttribute('hidden')
  })
  await icon('notes').click()
  await region('Notes').waitFor()
  await page.locator('.tiptap').waitFor()
  await checkpoint('plugins-core-panels')

  // Re-enabling restores the Vibe Study contribution at its saved place and view.
  await page.evaluate(() => localStorage.removeItem('skiplec.plugins.disabled'))
  await open(page)
  await region('Vibe Study').waitFor()
  assert.equal(await icon('vibe').count(), 1, 'the re-enabled plugin restores its panel icon')
  assert.equal(await right.locator('[data-panel="vibe"]').count(), 1)
  const restoredLayout = await page.evaluate(() => JSON.parse(localStorage.getItem('skiplec.workbench.layout') ?? '{}'))
  assert.deepEqual(restoredLayout.slots.right.panels, ['vibe', 'chat'])
  assert.deepEqual(restoredLayout.slots.right.view, { kind: 'one', panel: 'vibe' })
}
