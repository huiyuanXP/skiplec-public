import assert from 'node:assert/strict'
import { chatTurns } from './workbench-chat-turns.mjs'
import { modelCatalogFor, workbenchResponse } from './workbench-fixture.mjs'
import { expect } from './workbench-wait.mjs'

const saved = { model: 'saved-model', provider: 'secondary' }
const defaultsPath = '/api/settings/model-defaults'
const catalogPath = '/api/settings/model-catalog'
const failure = 'Model settings are unavailable.'
const answer = (question) => 'Reply to ' + question

export default async function chatDefaultModel({ page, open, reload, api, note, checkpoint }) {
  const { submissions, conversations } = chatTurns(api, (turn) => turn.reply(answer(turn.body.user_message.content)))
  const catalog = Promise.withResolvers()
  const defaults = workbenchResponse(note, { method: 'GET', path: defaultsPath })
  defaults.json.defaults.chat = {
    profile_id: 'saved-profile',
    profile_name: 'Saved profile',
    endpoint_id: saved.provider,
    model: saved.model,
    thinking: '',
    source: 'saved',
    invalidated: null,
  }
  let defaultsResponse = defaults
  let instruction = 'Use short sentences.'
  const endpointsResponse = () => {
    const { active_endpoint_id, endpoints } = workbenchResponse(note, { method: 'GET', path: '/api/config/endpoints' }).json
    const secondary = {
      ...endpoints[0],
      endpoint_id: saved.provider,
      display_name: 'Secondary endpoint',
      is_active: false,
      api_key_configured: true,
      default_model: saved.model,
      model_ids: [saved.model],
    }
    return { active_endpoint_id, endpoints: [...endpoints, secondary] }
  }
  const catalogResponse = () => ({ json: modelCatalogFor(endpointsResponse().endpoints) })
  api((input) => {
    if (input.method !== 'GET') return
    switch (input.path) {
      case '/api/html_notes/courses/':
        return { json: [{ id: 'empty', name: 'Empty', sort_order: 0, prerequisite_ids: [], created_at: '', updated_at: '' }] }
      case '/api/config/endpoints':
        return { json: endpointsResponse() }
      case catalogPath:
        return catalog.promise
      case defaultsPath:
        return defaultsResponse
      case '/api/chat/instruction':
        return { json: { ...workbenchResponse(note, input).json, instruction, is_custom: true } }
    }
  })

  const chat = page.getByRole('region', { name: 'Chat', exact: true })
  const input = chat.getByPlaceholder('Ask anything...')
  const button = (name) => chat.getByRole('button', { name, exact: true })
  const send = button('Send message')
  const requested = (path) => page.waitForRequest((request) => new URL(request.url()).pathname === path)

  async function submit(question, expected = saved) {
    const before = submissions.length
    await expect(send, question).toBeEnabled()
    await expect(input).toHaveValue(question)
    await input.press('Enter')
    await chat.getByText(answer(question), { exact: true }).waitFor()
    await send.waitFor()
    assert.equal(submissions.length, before + 1)
    const body = submissions[before]
    assert.equal(body.user_message.content, question)
    assert.deepEqual({ model: body.model, provider: body.provider }, expected)
    assert.equal(Object.hasOwn(body, 'custom_instruction'), false)
    return body
  }

  async function checkInstruction() {
    await button('More actions').click()
    await page.getByRole('menuitemradio', { name: 'Chat instructions' }).click()
    const dialog = page.getByRole('dialog', { name: 'Chat instructions' })
    await expect(dialog.getByRole('textbox', { name: 'Chat instruction' })).toHaveValue(instruction)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  }

  const loading = chat.getByRole('status').filter({ hasText: 'default model is still loading' })
  const catalogQuestion = 'While the catalog loads'
  try {
    await Promise.all([requested(catalogPath), open(page, 'chat')])
    await input.fill(catalogQuestion)
    await input.press('Enter')
    await expect(loading).toBeVisible()
    await expect(send).toBeDisabled()
    await expect(input).toHaveValue(catalogQuestion)
    assert.equal(submissions.length, 0)
  } finally {
    catalog.resolve(catalogResponse())
  }
  await expect(loading).toBeHidden()
  await submit(catalogQuestion)

  // Reload with an empty history so a restored conversation cannot supply the model.
  const pending = Promise.withResolvers()
  conversations.clear()
  defaultsResponse = pending.promise
  const waiting = 'While defaults load'
  try {
    await Promise.all([requested(defaultsPath), reload(page)])
    await input.fill(waiting)
    await input.press('Enter')
    await expect(loading).toBeVisible()
    await expect(send).toBeDisabled()
    await expect(input).toHaveValue(waiting)
    assert.equal(submissions.length, 1)
    await checkpoint('chat-default-model-loading')
  } finally {
    pending.resolve(defaults)
  }
  await expect(loading).toBeHidden()
  await submit(waiting)

  const failed = Promise.withResolvers()
  conversations.clear()
  defaultsResponse = failed.promise
  const retry = 'After retry'
  try {
    await Promise.all([requested(defaultsPath), reload(page)])
    await input.fill(retry)
  } finally {
    failed.resolve({ status: 500, json: { detail: failure } })
  }
  const alert = chat.getByRole('alert').filter({ hasText: failure })
  await expect(alert).toBeVisible()
  await expect(send).toBeDisabled()
  await input.press('Enter')
  await expect(input).toHaveValue(retry)
  assert.equal(submissions.length, 2)
  await checkpoint('chat-default-model-error')
  defaultsResponse = defaults
  await Promise.all([requested(defaultsPath), alert.getByRole('button', { name: 'Retry' }).click()])
  await expect(alert).toBeHidden()
  await submit(retry)

  const [old] = conversations.values()
  old.model = 'smoke-model'
  old.provider = 'smoke'
  old.thinking = ''
  old.title = 'Earlier chat'
  await reload(page)
  await chat.getByText(answer(retry), { exact: true }).waitFor()
  const followUp = 'Continue earlier chat'
  await input.fill(followUp)
  await submit(followUp, { model: old.model, provider: 'smoke' })
  await chat.getByRole('button', { name: /Earlier chat$/ }).click()
  await button('New Chat').click()
  await chat.getByText(answer(followUp), { exact: true }).waitFor({ state: 'hidden' })

  await checkInstruction()
  const first = 'Start a new chat'
  await input.fill(first)
  const created = await submit(first)
  assert.equal(created.create.note_id, note.taskId)
  assert.equal(created.create.custom_instruction ?? null, null)
  // Another tab changes the account setting while this chat stays open.
  instruction = 'Give detailed examples.'
  const second = 'Use my latest settings'
  await input.fill(second)
  const continued = await submit(second)
  assert.equal(continued.user_message.parent_id, created.turn_id)
  assert.equal(submissions.length, 6)
  assert.equal(conversations.size, 2)
  assert.equal(old.model, 'smoke-model')
  await checkInstruction()

  await chat.getByRole('button', { name: /Start a new chat$/ }).click()
  await chat.getByText('Earlier chat', { exact: true }).click()
  await chat.getByText(answer(followUp), { exact: true }).waitFor()
  await page.locator('aside[data-onboarding="sidebar"] button[aria-label$=": Switch and list actions"]').click()
  await page.getByRole('menu').getByRole('menuitemradio', { name: 'Empty', exact: true }).click()
  await page.getByText('No notes in this course yet', { exact: true }).waitFor()
  const unbound = 'Ask without a note'
  await input.fill(unbound)
  const draft = await submit(unbound)
  assert.equal(Object.hasOwn(draft.create, 'note_id'), false)
}
