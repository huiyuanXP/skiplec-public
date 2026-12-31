import assert from 'node:assert/strict'
import { chatTurns } from './workbench-chat-turns.mjs'
import { modelCatalogFor, testEndpoint } from './workbench-fixture.mjs'
import { expect } from './workbench-wait.mjs'

const SHARED = 'shared-model'
const PRIMARY_ONLY = 'primary-only'
const BACKUP_ONLY = 'backup-only'
const liveModels = [
  { id: SHARED, name: 'Shared model' },
  { id: PRIMARY_ONLY, name: 'Primary only' },
  { id: BACKUP_ONLY, name: 'Backup only' },
]
const primary = {
  ...testEndpoint,
  endpoint_id: 'primary',
  display_name: 'Primary endpoint',
  default_model: SHARED,
  model_ids: [SHARED, PRIMARY_ONLY],
  is_active: true,
}
const backup = {
  ...testEndpoint,
  endpoint_id: 'backup',
  display_name: 'Backup endpoint',
  default_model: SHARED,
  model_ids: [SHARED, BACKUP_ONLY],
  is_active: false,
}
const answer = (question) => 'Reply to ' + question

export default async function modelPicker({ page, context, open, api }) {
  const { submissions } = chatTurns(api, (turn) => turn.reply(answer(turn.body.user_message.content)))
  let endpoints = [primary, backup]
  const defaults = {
    json: {
      defaults: Object.fromEntries(
        ['chat', 'note_generation', 'translation', 'knowledge_suggestion', 'vibe_study', 'cheatsheet'].map(
          (purpose) => [
            purpose,
            {
              profile_id: null,
              profile_name: null,
              endpoint_id: primary.endpoint_id,
              model: SHARED,
              thinking: '',
              source: 'fallback',
              invalidated: null,
            },
          ],
        ),
      ),
    },
  }
  api(({ method, path, request }) => {
    if (method === 'GET' && path === '/api/config/endpoints') {
      return { json: { active_endpoint_id: primary.endpoint_id, endpoints } }
    }
    if (method === 'GET' && /^\/api\/config\/endpoints\/[^/]+\/models$/.test(path)) {
      return { json: { models: liveModels } }
    }
    if (method === 'GET' && path === '/api/settings/model-catalog') {
      return { json: modelCatalogFor(endpoints) }
    }
    if (method === 'GET' && path === '/api/settings/model-defaults') return defaults
    if (method === 'GET' && path === '/api/account/deletion') {
      return { json: { scheduled: false, requested_at: null, purge_after: null, days_left: null } }
    }
    if (method === 'GET' && path === '/api/paper_reader/settings/mineru') {
      return { json: { api_token_configured: false, editable: true } }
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
    if (method === 'POST' && path === '/api/config/endpoints') {
      const body = request.postDataJSON()
      const existing = endpoints.find((item) => item.endpoint_id === body.endpoint_id)
      assert.ok(existing, 'Saving an existing endpoint')
      const saved = {
        ...existing,
        ...body,
        is_active: body.is_active ?? existing.is_active,
        enabled: existing.enabled,
        api_key_configured: body.api_key === '' ? false : existing.api_key_configured,
        api_key_hint: existing.api_key_hint,
      }
      delete saved.api_key
      endpoints = endpoints.map((item) =>
        item.endpoint_id === saved.endpoint_id
          ? saved
          : saved.is_active
            ? { ...item, is_active: false }
            : item,
      )
      return { json: saved }
    }
  })

  const chat = page.getByRole('region', { name: 'Chat', exact: true })
  const input = chat.getByPlaceholder('Ask anything...')
  const send = chat.getByRole('button', { name: 'Send message', exact: true })
  const trigger = (source) => chat.getByRole('button', { name: new RegExp('^(shared-model|Model unavailable) · ' + source + '$') })

  try {
    await open(page, 'chat')
    const initial = trigger('Primary endpoint')
    await expect(initial, 'Chat starts on the default Endpoint model').toBeVisible()
    await initial.click()

    const search = page.getByRole('combobox', { name: 'Search models' })
    await search.waitFor()
    await search.fill('shared')
    const listbox = page.getByRole('listbox', { name: 'Models' })
    await expect(listbox.getByRole('option'), 'Both Endpoints offer the shared model').toHaveCount(2)
    await expect(search, 'The first match is active after searching').toHaveAttribute('aria-activedescendant', /.+/)
    await search.press('ArrowDown')
    await search.press('Enter')
    await expect(trigger('Backup endpoint'), 'Keyboard selection picks the second source').toBeVisible()

    const question = 'Which source answers?'
    await input.fill(question)
    await expect(send, 'The selected model can send').toBeEnabled()
    await input.press('Enter')
    await chat.getByText(answer(question), { exact: true }).waitFor()
    assert.equal(submissions.length, 1)
    assert.equal(submissions[0].model, SHARED)
    assert.equal(submissions[0].provider, backup.endpoint_id)

    await trigger('Backup endpoint').click()
    await search.waitFor()
    await expect(search, 'The picker keeps the search that selected the source').toHaveValue('shared')
    await expect(listbox.getByRole('option'), 'The open picker lists both shared models').toHaveCount(2)
    await expect(listbox.getByRole('group', { name: /Backup endpoint/ }), 'The backup source is listed').toBeVisible()

    const other = await context.newPage()
    try {
      await other.goto('/setting?section=models')
      const backupRow = other.getByRole('list', { name: 'Endpoints' }).getByRole('button', { name: /Backup endpoint/ })
      await backupRow.click()
      const sharedModel = other.getByRole('checkbox', { name: 'Shared model', exact: true })
      await expect(sharedModel, 'Backup endpoint has the shared model selected').toBeChecked()
      await sharedModel.uncheck()
      const saved = other.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/config/endpoints' && response.request().method() === 'POST',
      )
      await other.getByRole('button', { name: 'Save', exact: true }).click()
      assert.equal((await saved).status(), 200)
      await expect(other.getByText('Endpoint saved.', { exact: true }), 'Settings saved the endpoint').toBeVisible()
    } finally {
      await other.close().catch(() => undefined)
    }

    await expect(trigger('Backup endpoint'), 'The first tab marks the selected model unavailable').toBeVisible()
    await expect(
      page.getByRole('status').filter({ hasText: 'Model unavailable · Backup endpoint / shared-model' }),
      'The picker explains the removed model',
    ).toBeVisible()
    await expect(listbox.getByRole('option'), 'The picker drops the removed model').toHaveCount(1)
    await expect(listbox.getByRole('group', { name: /Backup endpoint/ }), 'The backup source leaves the picker').toHaveCount(0)
  } finally {
    await page.keyboard.press('Escape').catch(() => undefined)
  }
}
