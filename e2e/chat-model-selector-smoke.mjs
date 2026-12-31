#!/usr/bin/env node

import './isolated-network.mjs'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { startViteServer } from './vite-server.mjs'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const endpoint = {
  endpoint_id: 'configured-provider',
  display_name: 'Configured Provider',
  driver: 'openai_responses',
  base_url: 'http://127.0.0.1:8080/v1',
  models_url: '',
  default_model: 'model-a',
  model_ids: ['model-a', 'model-b'],
  max_output_tokens: null,
  is_active: true,
  is_system: false,
  enabled: true,
  api_key_configured: true,
  api_key_hint: '',
}

async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true })
  } catch {
    return chromium.launch({ channel: 'chrome', headless: true })
  }
}

let browser
let server

try {
  const started = await startViteServer({
    root: PROJECT_ROOT,
    warmup: ['e2e/chat-model-selector-smoke.tsx'],
  })
  server = started.server

  browser = await launchBrowser()
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
  const runtimeErrors = []
  page.on('pageerror', (error) => runtimeErrors.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') runtimeErrors.push(`console: ${message.text()}`)
  })
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ username: 'local_user', role: 'admin', email: '', display_name: 'Local User' }),
    }),
  )
  await page.route('**/api/config/endpoints**', async (route) => {
    const pathname = new URL(route.request().url()).pathname
    const body = pathname.endsWith('/models')
      ? {
          models: [
            { id: 'model-a', name: 'Model A' },
            { id: 'model-b', name: 'Model B' },
            { id: 'model-c', name: 'Model C' },
          ],
        }
      : { active_endpoint_id: endpoint.endpoint_id, endpoints: [endpoint] }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })
  await page.route('**/api/settings/model-catalog', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        sources: [
          {
            source: endpoint.endpoint_id,
            provider_id: 'pi',
            endpoint_id: endpoint.endpoint_id,
            label: endpoint.display_name,
            kind: 'endpoint',
            is_default: true,
            usable: true,
            code: '',
            reason: '',
            driver: endpoint.driver,
            models: [
              { id: 'model-a', label: 'Model A', thinking_options: [], blocked: {} },
              { id: 'model-b', label: 'Model B', thinking_options: [], blocked: {} },
            ],
          },
        ],
      }),
    }),
  )

  await page.goto(`${started.baseURL}/e2e/chat-model-selector-smoke.html`, { waitUntil: 'networkidle' })

  // The header trigger is named by its visible model and endpoint.
  const selector = page.getByRole('button', { name: /Configured Provider$/ })
  await selector.getByText('Model A', { exact: true }).waitFor()
  await selector.click()

  const modelB = page.getByRole('option', { name: 'Model B', exact: true })
  await modelB.waitFor({ state: 'visible' })
  assert.equal(await page.getByRole('option', { name: 'Model C', exact: true }).count(), 0)
  assert.equal(
    await modelB.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      return hit === element || element.contains(hit)
    }),
    true,
    'Model B must be visible and hit-testable below the Chat header',
  )

  await modelB.click()
  await selector.getByText('Model B', { exact: true }).waitFor()
  assert.deepEqual(runtimeErrors, [])

  console.log('Chat model selector smoke passed: Settings filtering, visible dropdown, and Chat model selection')
} finally {
  await browser?.close()
  await server?.close()
}
