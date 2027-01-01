import assert from 'node:assert/strict'
import { pluginView } from './workbench-fixture.mjs'
import { expect } from './workbench-wait.mjs'

export default async function plugins({ page, open, reload, checkpoint, api }) {
  const enabledByPlugin = new Map([
    ['vibe-study', true],
    ['cheatsheet', true],
    ['example', false],
  ])
  const setEnabledRequests = []
  let listRequests = 0
  api(({ method, path, request }) => {
    if (method === 'POST' && path === '/api/operations/plugin.list') {
      listRequests += 1
      return {
        json: {
          plugins: [...enabledByPlugin].map(([id, enabled]) => pluginView(id, enabled)),
          uninstalled: [],
        },
      }
    }
    if (method === 'POST' && path === '/api/operations/plugin.set_enabled') {
      const body = request.postDataJSON()
      assert.ok(enabledByPlugin.has(body.plugin_id), 'set_enabled names an installed plugin: ' + body.plugin_id)
      setEnabledRequests.push(body)
      enabledByPlugin.set(body.plugin_id, body.enabled === true)
      return { json: pluginView(body.plugin_id, body.enabled === true) }
    }
    return null
  })

  const region = (name) => page.getByRole('region', { name, exact: true })
  const icon = (panel) => page.locator(`[data-panel-icon="${panel}"]`)
  const right = page.locator('[data-slot="right"]')
  const vibeSwitch = page.getByRole('switch', { name: 'Enable Vibe Study', exact: true })
  const appTab = (id) => page.locator(`[data-app-tab="${id}"]`)
  const settingsTabs = page.getByRole('navigation', { name: 'Settings sections' })

  await open(page, 'vibe')
  await expect(region('Vibe Study'), 'Vibe Study opens on the right by default').toBeVisible()
  await expect(region('Notes'), 'Notes opens beside it').toBeVisible()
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
  await expect(region('Vibe Study'), 'A stored layout and panel=vibe open Vibe Study').toBeVisible()
  await checkpoint('plugins-old-layout')

  // Disabling the plugin on its settings page leaves Chat on the right and core panels working.
  await page.goto('/setting?section=plugins')
  await expect(vibeSwitch, 'The Plugins settings list Vibe Study as enabled').toBeChecked()
  await vibeSwitch.click()
  await expect(page.getByText('Disabled Vibe Study', { exact: true }), 'Disabling Vibe Study finished').toBeVisible()
  await expect(vibeSwitch, 'The Vibe Study switch shows off').not.toBeChecked()
  assert.deepEqual(
    setEnabledRequests,
    [{ plugin_id: 'vibe-study', enabled: false }],
    'The switch disables Vibe Study on the server',
  )

  await appTab('html-notes').click()
  await page.waitForURL((url) => url.pathname === '/html-notes')
  await expect(region('Chat'), 'The disabled plugin leaves Chat on the right').toBeVisible()
  await expect(region('Notes'), 'Notes stays available').toBeVisible()
  await expect(page.locator('.tiptap'), 'The note editor is ready').toBeVisible()
  await expect(icon('vibe'), 'The disabled plugin removes its panel icon').toHaveCount(0)
  await expect(icon('chat'), 'The core Chat icon remains').toHaveCount(1)
  await expect(right.locator('[data-panel="vibe"]'), 'The right slot drops the disabled panel').toHaveCount(0)
  await expect(right.locator('[data-panel="chat"]'), 'Chat fills the right slot').toHaveCount(1)
  await checkpoint('plugins-vibe-disabled-chat')

  // Core panels keep working after the optional plugin is gone.
  await expect(icon('map'), 'The core MindMap icon remains').toHaveCount(1)
  await icon('notes').click()
  await page.waitForFunction(() => {
    const slot = document.querySelector('[data-slot="left"]')
    return slot?.getAttribute('hidden') !== null || slot?.hasAttribute('hidden')
  })
  await icon('notes').click()
  await expect(region('Notes'), 'The collapsed Notes panel reopens').toBeVisible()
  await expect(page.locator('.tiptap'), 'The editor stays usable').toBeVisible()
  await checkpoint('plugins-core-panels')

  // A full reload keeps the disabled state.
  const listsBeforeReload = listRequests
  await reload(page)
  await expect.poll(() => listRequests, 'The reloaded page reads the plugin list').toBeGreaterThan(listsBeforeReload)
  await expect(region('Chat'), 'Reload keeps Vibe Study disabled').toBeVisible()
  await expect(region('Notes'), 'Notes survives the reload').toBeVisible()
  await expect(icon('vibe'), 'Vibe Study stays off after reload').toHaveCount(0)
  assert.deepEqual(
    setEnabledRequests,
    [{ plugin_id: 'vibe-study', enabled: false }],
    'Reload does not change the server state',
  )

  // Re-enabling restores the Vibe Study contribution at its saved place and view.
  await appTab('setting').click()
  await page.waitForURL((url) => url.pathname === '/setting' && url.searchParams.get('section') === 'models')
  await settingsTabs.getByRole('link', { name: 'Plugins', exact: true }).click()
  await page.waitForURL((url) => url.pathname === '/setting' && url.searchParams.get('section') === 'plugins')
  await expect(vibeSwitch, 'The Plugins settings show the disabled state').not.toBeChecked()
  await vibeSwitch.click()
  await expect(page.getByText('Enabled Vibe Study', { exact: true }), 'Enabling Vibe Study finished').toBeVisible()
  await expect(vibeSwitch, 'The Vibe Study switch shows on').toBeChecked()
  assert.deepEqual(
    setEnabledRequests,
    [
      { plugin_id: 'vibe-study', enabled: false },
      { plugin_id: 'vibe-study', enabled: true },
    ],
    'The switch enables Vibe Study on the server',
  )

  await appTab('html-notes').click()
  await page.waitForURL((url) => url.pathname === '/html-notes')
  await expect(region('Vibe Study'), 'Vibe Study returns to the right rail').toBeVisible()
  await expect(icon('vibe'), 'The re-enabled plugin restores its panel icon').toHaveCount(1)
  await expect(right.locator('[data-panel="vibe"]'), 'Vibe Study fills the right slot again').toHaveCount(1)
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const layout = JSON.parse(localStorage.getItem('skiplec.workbench.layout') ?? '{}')
          return { panels: layout.slots?.right?.panels, view: layout.slots?.right?.view }
        }),
      'Vibe Study returns to its saved place and view',
    )
    .toEqual({ panels: ['vibe', 'chat'], view: { kind: 'one', panel: 'vibe' } })
  await checkpoint('plugins-vibe-restored')

  // The legacy disabled list moves to the server once and is then removed.
  const requestsBeforeMigration = setEnabledRequests.length
  await page.evaluate(() => {
    localStorage.removeItem('skiplec.plugins.enabled')
    localStorage.setItem('skiplec.plugins.disabled', JSON.stringify(['vibe-study']))
  })
  await reload(page)
  await expect(region('Chat'), 'The migrated disable leaves Chat on the right').toBeVisible()
  await expect(icon('vibe'), 'The migrated disable removes the Vibe icon').toHaveCount(0)
  await expect
    .poll(() => setEnabledRequests.slice(requestsBeforeMigration), 'The legacy disabled list migrates to the server')
    .toEqual([{ plugin_id: 'vibe-study', enabled: false }])
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('skiplec.plugins.disabled')), 'The legacy disabled key is removed')
    .toBe(null)
  await checkpoint('plugins-migrated')

  const listsBeforeSecondReload = listRequests
  await reload(page)
  await expect.poll(() => listRequests, 'The second reload reads the plugin list').toBeGreaterThan(listsBeforeSecondReload)
  await expect(region('Chat'), 'A second reload keeps Vibe Study disabled').toBeVisible()
  await expect(region('Notes'), 'Notes stays available after the second reload').toBeVisible()
  await expect(icon('vibe'), 'Vibe Study stays off after the second reload').toHaveCount(0)
  assert.deepEqual(
    setEnabledRequests.slice(requestsBeforeMigration),
    [{ plugin_id: 'vibe-study', enabled: false }],
    'The second reload does not migrate again',
  )
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('skiplec.plugins.disabled')), 'The legacy key stays gone')
    .toBe(null)

  // The Plugins settings fit a 390px screen without horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/setting?section=plugins')
  await expect(page.locator('[data-plugin-item]'), 'All installed plugins are listed at 390px').toHaveCount(3)
  await expect(vibeSwitch, 'The Plugins settings load at 390px').toBeVisible()
  const overflow = await page.getByRole('main').evaluate((main) => {
    const width = (element) => element.scrollWidth - element.clientWidth
    return { document: width(document.documentElement), main: width(main) }
  })
  assert.deepEqual(overflow, { document: 0, main: 0 }, 'No horizontal overflow on the Plugins settings at 390px')
  await checkpoint('plugins-settings-narrow')
}
