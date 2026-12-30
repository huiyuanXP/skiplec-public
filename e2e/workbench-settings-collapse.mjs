import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, stableBox } from './workbench-wait.mjs'

const models = '/setting?section=models'
const titles = ['Endpoint', 'Default models', 'Profiles', 'Agent Providers', 'Transcription', 'PDF parsing (MinerU)']

function observeReload() {
  if (location.hash) return
  const states = { Endpoint: [], Profiles: [], Transcription: [] }
  window.reloadStates = states
  const selector = 'h2 button[aria-expanded]'
  const record = (button, value) => {
    const name = button.textContent.trim()
    if (Object.hasOwn(states, name)) states[name].push(value)
  }
  const observer = new MutationObserver((records) => {
    for (const change of records) {
      if (change.type === 'attributes' && change.target.matches(selector)) {
        // An expand and collapse in the same commit leave only the final value in the DOM.
        record(change.target, change.oldValue)
        record(change.target, change.target.getAttribute('aria-expanded'))
      }
      for (const node of change.addedNodes) {
        if (!(node instanceof Element)) continue
        if (node.matches(selector)) record(node, node.getAttribute('aria-expanded'))
        for (const button of node.querySelectorAll(selector)) record(button, button.getAttribute('aria-expanded'))
      }
    }
  })
  observer.observe(document, { subtree: true, childList: true, attributeFilter: ['aria-expanded'], attributeOldValue: true })
}

async function controlledBody(page, toggle) {
  const id = await toggle.getAttribute('aria-controls')
  assert.ok(id, toggle + ' has aria-controls')
  return page.locator(`[id="${id}"]`)
}

async function checkNarrow(page, expanded, checkpoint) {
  const state = expanded ? 'expanded' : 'collapsed'
  const matching = page.locator(`[data-settings-content] h2 button[aria-expanded="${expanded}"]`)
  await expect(matching, 'All sections ' + state).toHaveCount(titles.length)
  const overflow = await page.getByRole('main').evaluate((main) => {
    const width = (element) => element.scrollWidth - element.clientWidth
    return { document: width(document.documentElement), main: width(main) }
  })
  assert.deepEqual(overflow, { document: 0, main: 0 }, 'No horizontal overflow at 390px with all sections ' + state)
  await checkpoint('narrow-' + state)
}

export default async function settingsCollapse({ page, api, checkpoint }) {
  api(({ method, path }) => {
    if (method !== 'GET') return
    if (path === '/api/account/deletion') {
      return { json: { scheduled: false, requested_at: null, purge_after: null, days_left: null } }
    }
    if (path === '/api/paper_reader/settings/mineru') return { json: { api_token_configured: false, editable: true } }
    if (path === '/api/paper_reader/settings/translation-options') {
      return {
        json: {
          translate_tables: true,
          translate_mineru_non_translatable_text: true,
          table_skip_word_threshold: 3,
          force_translate_table_header_edges: true,
        },
      }
    }
  })

  await page.goto(models)
  const toggles = titles.map((name) => page.getByRole('heading', { name, exact: true }).getByRole('button'))
  const [endpoint, defaults, profiles, , transcription, mineru] = toggles
  const section = page.getByRole('region', { name: 'Endpoint', exact: true })
  const newEndpoint = section.locator('button[aria-label="New endpoint"]')
  const displayName = section.getByRole('textbox', { name: 'Display name' })
  const transcriptionSection = page.getByRole('region', { name: 'Transcription', exact: true })
  const transcriptionModel = transcriptionSection.getByLabel('Model', { exact: true })
  for (const [index, toggle] of toggles.entries()) {
    await expect(toggle, titles[index]).toHaveAttribute('aria-expanded', 'true')
    await expect(await controlledBody(page, toggle), titles[index] + ' controls a body').toBeAttached()
  }
  await expect(newEndpoint, 'Endpoint actions loaded').toBeVisible()
  await checkpoint('models-expanded')

  // The title button's stretched hit area covers the note below the button's own box.
  const note = section.getByText('API keys stay on your own backend.')
  await note.scrollIntoViewIfNeeded()
  const box = await stableBox(note)
  const title = await stableBox(endpoint)
  assert.ok(box.y >= title.y + title.height, 'The note is below the title')
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect(endpoint, 'Clicking the note collapses Endpoint').toHaveAttribute('aria-expanded', 'false')
  for (const toggle of toggles.slice(1)) {
    await expect(toggle, 'Other sections stay expanded').toHaveAttribute('aria-expanded', 'true')
  }
  await page.getByRole('button', { name: 'New profile', exact: true }).click()
  await expect(page.getByRole('form', { name: 'New profile' }), 'New profile opens the form').toBeVisible()
  await expect(profiles, 'The action leaves Profiles open').toHaveAttribute('aria-expanded', 'true')

  await endpoint.click()
  await expect(displayName, 'The stored Endpoint is ready').toHaveValue('Smoke endpoint')
  await displayName.fill('Draft endpoint')
  await endpoint.click()
  await expect(endpoint, 'Collapse after editing').toHaveAttribute('aria-expanded', 'false')
  const notice = section.getByRole('status').getByText('Unsaved changes', { exact: true })
  await expect(notice, 'The header flags the draft').toBeVisible()
  const body = await controlledBody(page, endpoint)
  await expect(body, 'The draft remains searchable').toHaveAttribute('hidden', 'until-found')
  await expect(newEndpoint, 'Collapsed actions are hidden').toBeHidden()
  await endpoint.focus()
  await page.keyboard.press('Tab')
  await expect(defaults, 'Tab skips the hidden controls').toBeFocused()
  await checkpoint('endpoint-draft')

  await expect(transcriptionModel, 'Saved transcription settings loaded').toHaveValue('smoke-model')
  await transcriptionModel.fill('whisper-draft')
  await transcription.click()
  await expect(transcription, 'Collapse Transcription').toHaveAttribute('aria-expanded', 'false')
  for (const [index, toggle] of toggles.entries()) {
    if (toggle === transcription) continue
    await expect(toggle, titles[index] + ' keeps its state').toHaveAttribute(
      'aria-expanded',
      index === 0 ? 'false' : 'true',
    )
  }
  const transcriptionNotice = transcriptionSection.getByRole('status').getByText('Unsaved changes', { exact: true })
  await expect(transcriptionNotice, 'The Transcription header flags the draft').toBeVisible()

  const tabs = page.getByRole('navigation', { name: 'Settings sections' })
  await tabs.getByRole('link', { name: 'Account' }).click()
  await expect(page.getByRole('button', { name: 'Delete account…' }), 'Account status loaded').toBeVisible()
  await tabs.getByRole('link', { name: 'Models' }).click()
  await expect(endpoint, 'Returning to Models keeps Endpoint collapsed').toHaveAttribute('aria-expanded', 'false')
  await expect(transcription, 'Returning to Models keeps Transcription collapsed').toHaveAttribute('aria-expanded', 'false')
  await endpoint.focus()
  await page.keyboard.press('Enter')
  await expect(endpoint, 'Enter expands Endpoint').toHaveAttribute('aria-expanded', 'true')
  await expect(displayName, 'The draft survives the tab change').toHaveValue('Draft endpoint')
  await page.keyboard.press('Space')
  await expect(endpoint, 'Space collapses Endpoint').toHaveAttribute('aria-expanded', 'false')
  await transcription.click()
  await expect(transcription, 'Expand Transcription after the tab change').toHaveAttribute('aria-expanded', 'true')
  await expect(transcriptionModel, 'The Transcription draft survives the tab change').toHaveValue('whisper-draft')
  await transcription.click()
  await expect(transcription, 'Collapse Transcription before reloading').toHaveAttribute('aria-expanded', 'false')
  await profiles.click()
  await expect(profiles, 'Collapse Profiles before reloading').toHaveAttribute('aria-expanded', 'false')

  await page.addInitScript(observeReload)
  await page.reload()
  await expect(endpoint, 'Reload restores Endpoint').toHaveAttribute('aria-expanded', 'false')
  await expect(profiles, 'Reload restores Profiles').toHaveAttribute('aria-expanded', 'false')
  await expect(transcription, 'Reload restores Transcription').toHaveAttribute('aria-expanded', 'false')
  for (const [name, values] of Object.entries(await page.evaluate(() => window.reloadStates))) {
    assert.deepEqual([...new Set(values)], ['false'], name + ' starts collapsed and never flashes open')
  }
  await checkpoint('models-reloaded')

  // Expand Endpoint so the delayed response changes the height above the deep link.
  await endpoint.click()
  await expect(displayName, 'Endpoint is open before navigation').toHaveValue('Smoke endpoint')
  await mineru.click()
  await expect(mineru, 'MinerU starts collapsed').toHaveAttribute('aria-expanded', 'false')
  await page.goto('about:blank')
  const aligned = Promise.withResolvers()
  api(async ({ method, path }) => {
    if (method === 'GET' && path === '/api/config/endpoints') await Promise.all([delay(500), aligned.promise])
  })
  try {
    await page.goto(models + '#mineru')
    await expect(mineru, 'The fragment expands MinerU').toHaveAttribute('aria-expanded', 'true')
    await expect(mineru, 'The link focuses the MinerU toggle').toBeFocused()
    await expect(mineru, 'MinerU is visible while Endpoint loads').toBeInViewport({ ratio: 1 })
    await expect(section.getByText('Loading endpoints'), 'Endpoint is still pending').toBeVisible()
  } finally {
    aligned.resolve()
  }
  await expect(displayName, 'The late response rendered the Endpoint form').toHaveValue('Smoke endpoint')
  await expect(mineru, 'MinerU stays in view after layout changes').toBeInViewport({ ratio: 1 })
  await checkpoint('mineru-deep-link')

  await mineru.click()
  await expect(mineru, 'Collapse before searching').toHaveAttribute('aria-expanded', 'false')
  await page.waitForURL(models)
  const mineruBody = await controlledBody(page, mineru)
  await expect(mineruBody, 'MinerU text is searchable').toHaveAttribute('hidden', 'until-found')
  if (page.context().browser().browserType().name() === 'chromium') {
    await mineruBody.evaluate((body) => {
      body.addEventListener('beforematch', (event) => { window.nativeMatch = event.isTrusted }, { once: true })
    })
    await page.goto(models + '#:~:text=MinerU%20API%20token')
    await expect.poll(() => page.evaluate(() => window.nativeMatch), 'Native text fragment matched MinerU').toBe(true)
  } else {
    await mineruBody.dispatchEvent('beforematch')
  }
  await expect(mineru, 'Find in page opens MinerU').toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByLabel('MinerU API token'), 'The matching field is visible').toBeVisible()

  await page.emulateMedia({ reducedMotion: 'reduce' })
  const arrow = section.locator(':scope > div:first-child > svg.lucide-chevron-down')
  await expect(arrow, 'Reduced motion disables arrow transitions').toHaveCSS('transition-property', 'none')
  await page.setViewportSize({ width: 390, height: 844 })
  await profiles.click()
  await transcription.click()
  await expect(transcription, 'Transcription is expanded before the narrow check').toHaveAttribute('aria-expanded', 'true')
  await endpoint.scrollIntoViewIfNeeded()
  await checkNarrow(page, true, checkpoint)
  for (const toggle of toggles) await toggle.click()
  await checkNarrow(page, false, checkpoint)
}
