#!/usr/bin/env node
/**
 * Live Vibe Study acceptance against a running stack.
 *
 *   node e2e/vibe-live-check.mjs --mode flow   --base-url http://127.0.0.1:20088 --out DIR --pdf FILE \
 *     --note-language en
 *   node e2e/vibe-live-check.mjs --mode matrix --base-url http://127.0.0.1:20088 --out DIR \
 *     --note "user=TASK_ID" --note-language user=zh \
 *     --note "public-en=TASK_ID" --note-language public-en=en \
 *     --models deepseek-v4.1-flash,glm-5.3-flash,qwen3.8:27b --runs 3
 *
 * --provider ID selects the Endpoint for model defaults (default: the account's active Endpoint).
 * Optional: --seed "label=/path/note.md" creates a note from Markdown via the conversations export API.
 * --note-language is required: label=zh|en for matrix notes, zh|en for flow.
 * The script prints a Markdown table to stdout and writes details, JSON, and screenshots into --out.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'
import { parseBranch, parseExplanation } from '../agents/vibeStudy/format.ts'
import {
  coverageIssue,
  diagramCounts,
  diagramLabels,
  explanationIssue,
  explanationLanguage,
  flowReport,
  geometryCounts,
  geometryIssue,
  isRetryableBranchError,
  isTransientError,
  languageIssue,
  noteCoverage,
  savedDiagramIssue,
  summaryAttributionIssue,
  termsWithoutBox,
  textLanguageIssue,
  turnOutcome,
} from './vibe-live-checks.mjs'

const args = parseArgs(process.argv.slice(2))
const baseUrl = (args['base-url'] || process.env.VIBE_LIVE_BASE_URL || 'http://127.0.0.1:8088').replace(/\/$/, '')
const outDir = path.resolve(args.out || process.env.VIBE_LIVE_OUT || 'coverage/vibe-live')
const mode = args.mode || 'matrix'
const runs = Number(args.runs || 3)
const startRun = Number(args['start-run'] || 1)
const parallel = Number(args.parallel || 3)
const timeoutMs = Number(args.timeout || 900_000)
const flowModel = args['flow-model'] || 'deepseek-v4.1-flash'
const flowLanguage = args['flow-language'] || 'English'
const models = String(args.models || 'deepseek-v4.1-flash,glm-5.3-flash,qwen3.8:27b')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean)

if (!['flow', 'matrix'].includes(mode)) throw new Error('Use --mode flow or --mode matrix')
const flowNoteLanguage = mode === 'flow' ? parseFlowNoteLanguage() : null
const matrixNoteLanguages = mode === 'matrix' ? parseMatrixNoteLanguages() : null
const endpointId = args.provider ?? (await api('/api/config/endpoints')).data?.active_endpoint_id
if (typeof endpointId !== 'string' || !endpointId.trim()) {
  throw new Error('Could not identify the active Endpoint. Check the stack or pass --provider ID.')
}
await mkdir(outDir, { recursive: true })

function parseFlowNoteLanguage() {
  const value = args['note-language']
  if (value !== 'zh' && value !== 'en') {
    throw new Error('Use --note-language zh or --note-language en with --mode flow.')
  }
  return value
}

function parseMatrixNoteLanguages() {
  const languages = new Map()
  for (const value of asList(args['note-language'])) {
    const text = String(value)
    const index = text.indexOf('=')
    const label = index < 0 ? '' : text.slice(0, index).trim()
    const language = index < 0 ? '' : text.slice(index + 1).trim()
    if (!label || (language !== 'zh' && language !== 'en')) {
      throw new Error(`Expected --note-language label=zh|en, got ${text}`)
    }
    languages.set(label, language)
  }
  const labels = [...new Set([...pairs(args.note), ...pairs(args.seed)].map(([label]) => label))]
  if (labels.length === 0) {
    throw new Error('Pass --note label=TASK_ID or --seed label=file.md, and --note-language label=zh|en for every note.')
  }
  for (const label of labels) {
    if (!languages.has(label)) {
      throw new Error(`Missing --note-language ${label}=zh|en for matrix note "${label}".`)
    }
  }
  return languages
}

async function api(pathname, options = {}) {
  const headers = { ...(options.headers || {}) }
  if (options.body !== undefined && !(options.body instanceof FormData)) headers['Content-Type'] = 'application/json'
  const response = await fetch(baseUrl + pathname, {
    method: options.method || 'GET',
    headers,
    body: options.body instanceof FormData ? options.body : options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await response.text()
  let data = text
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    /* ignore unparsable or unavailable response */
  }
  return { ok: response.ok, status: response.status, data }
}

function parseArgs(argv) {
  const result = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) {
      result[key] = true
    } else {
      if (result[key] === undefined) result[key] = next
      else if (Array.isArray(result[key])) result[key].push(next)
      else result[key] = [result[key], next]
      index += 1
    }
  }
  return result
}

function asList(value) {
  if (!value) return []
  return Array.isArray(value) ? value : [value]
}

function pairs(value) {
  return asList(value)
    .flatMap((item) => String(item).split(','))
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const index = item.indexOf('=')
      if (index < 0) throw new Error(`Expected label=value, got ${item}`)
      return [item.slice(0, index), item.slice(index + 1)]
    })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const modelDisplayNames = new Map()

async function modelDisplayName(model) {
  if (!modelDisplayNames.has(model)) {
    const response = await api('/api/settings/model-catalog')
    for (const source of response.data?.sources || []) {
      for (const entry of source?.models || []) {
        if (entry?.id && !modelDisplayNames.has(String(entry.id))) {
          modelDisplayNames.set(String(entry.id), String(entry.label || entry.id))
        }
      }
    }
  }
  return modelDisplayNames.get(model) || model
}

async function waitForVibeModel(page, model) {
  const name = (await modelDisplayName(model)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  await page
    .getByRole('button', { name: new RegExp(name) })
    .first()
    .waitFor({ state: 'visible', timeout: 30_000 })
}

async function setDefaultModelFor(purpose, model) {
  const response = await api(`/api/settings/model-defaults/${purpose}`, {
    method: 'PUT',
    body: { endpoint_id: endpointId, model },
  })
  if (!response.ok) throw new Error(`Could not set ${purpose} model to ${model}: ${response.status} ${JSON.stringify(response.data)}`)
}

async function setDefaultModel(model) {
  await setDefaultModelFor('vibe_study', model)
}

async function seedNote(label, markdownPath) {
  const markdown = await readFile(markdownPath, 'utf8')
  const title = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() || label
  const conversation = await api('/api/conversations/', {
    method: 'POST',
    body: {
      title,
      messages: [{ id: `seed-${randomUUID().replaceAll('-', '').slice(0, 12)}`, role: 'assistant', content: markdown, created_at: new Date().toISOString() }],
    },
  })
  if (!conversation.ok) throw new Error(`Seed conversation failed for ${label}: ${JSON.stringify(conversation.data)}`)
  const note = await api(`/api/conversations/${conversation.data.id}/export/note`, { method: 'POST', body: {} })
  if (!note.ok) throw new Error(`Seed note failed for ${label}: ${JSON.stringify(note.data)}`)
  return note.data.task_id
}

async function readNoteText(taskId, seedPath = null) {
  try {
    const note = await api(`/api/html_notes/task/${encodeURIComponent(taskId)}/note`)
    if (typeof note.data?.content === 'string') return note.data.content
  } catch {
    /* fall back to the seed Markdown below */
  }
  if (seedPath) return readFile(seedPath, 'utf8').catch(() => '')
  return ''
}

function describeError(body) {
  const detail = body?.detail ?? body?.error ?? body
  if (typeof detail === 'string') return detail
  try {
    return JSON.stringify(detail)
  } catch {
    return String(detail)
  }
}

function parseSseFrames(body) {
  return String(body || '')
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .flatMap((line) => {
      try {
        return [JSON.parse(line.slice(6))]
      } catch {
        return []
      }
    })
}

function attachTurnCapture(page) {
  const turns = []
  const framesByTurnId = new Map()
  const settledByTurnId = new Map()

  page.on('response', (response) => {
    let url
    try {
      url = new URL(response.url())
    } catch {
      return
    }
    const method = response.request().method()
    const postMatch = url.pathname.match(/^\/api\/vibe-study\/notes\/([^/]+)\/turns$/)
    if (!postMatch || method !== 'POST') return
    let requestBody = {}
    try {
      requestBody = response.request().postDataJSON() || {}
    } catch {
      /* ignore unparsable request body */
    }
    const entry = {
      id: null,
      task_id: decodeURIComponent(postMatch[1]),
      kind: requestBody?.input?.kind ?? null,
      model: requestBody?.model ?? null,
      provider: requestBody?.provider ?? null,
      thinking: requestBody?.thinking ?? null,
      http_status: response.status(),
      turn_status: null,
      error: null,
      read_error: null,
      settled: null,
      ready: null,
    }
    entry.ready = (async () => {
      try {
        const body = await response.json()
        if (!response.ok()) {
          entry.error = describeError(body)
          return
        }
        const turn = body?.turn ?? body
        if (turn?.id) entry.id = String(turn.id)
        if (turn?.model) entry.model = turn.model
        if (turn?.provider) entry.provider = turn.provider
        if (turn?.status) entry.turn_status = turn.status
        if (turn?.input?.kind) entry.kind = turn.input.kind
      } catch (failure) {
        entry.error = String(failure)
      }
    })()
    turns.push(entry)
  })

  // Read a turn's stored events from Node: a settled turn answers at once with its full
  // event list and the settled frame that carries its result, usage and content.
  async function readTurnEvents(turnId, timeout) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
      const response = await fetch(
        `${baseUrl}/api/agent/turns/${encodeURIComponent(turnId)}/events?after=0`,
        { headers: { Accept: 'text/event-stream' }, signal: controller.signal },
      )
      const body = await response.text()
      if (!response.ok) {
        throw new Error(`Turn events HTTP ${response.status}: ${describeError(body).slice(0, 200)}`)
      }
      const frames = parseSseFrames(body)
      const settled = [...frames].reverse().find((frame) => frame?.type === 'settled') ?? null
      return { frames, settled }
    } finally {
      clearTimeout(timer)
    }
  }

  async function settleTurn(entry, timeout) {
    if (!entry.id) return
    if (settledByTurnId.has(entry.id)) {
      entry.settled = settledByTurnId.get(entry.id)
      return
    }
    try {
      const { frames, settled } = await readTurnEvents(entry.id, timeout)
      framesByTurnId.set(entry.id, frames)
      entry.read_error = null
      entry.settled = settled
      if (settled) settledByTurnId.set(entry.id, settled)
    } catch (failure) {
      entry.read_error = String(failure)
    }
  }

  const settledFor = (entry) => settledByTurnId.get(entry.id) ?? entry.settled ?? null
  const ready = async (timeout = 10_000) => {
    let timer
    await Promise.race([
      Promise.allSettled(turns.map((entry) => entry.ready)),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeout)
      }),
    ])
    clearTimeout(timer)
  }
  const waitForSubmissions = async (minCount, timeout = 15_000) => {
    const deadline = Date.now() + timeout
    while (turns.length < minCount && Date.now() < deadline) await sleep(100)
    await ready(Math.max(0, deadline - Date.now()))
  }
  const textOf = (entry) => {
    const settled = settledFor(entry)
    const content = settled?.result?.content
    if (typeof content === 'string' && content.trim()) return content
    let text = ''
    for (const frame of framesByTurnId.get(entry.id) ?? []) {
      const event = frame?.event ?? frame
      if (event?.type === 'reset') text = ''
      else if (event?.type === 'text' && typeof event.delta === 'string') text += event.delta
    }
    return text
  }
  const details = (fromIndex = 0) =>
    turns.slice(fromIndex).map((entry) => {
      const settled = settledFor(entry)
      const outcome = turnOutcome(settled?.result ?? null, settled?.status ?? entry.turn_status ?? null)
      let reason = outcome.reason
      let error = outcome.error
      if (!settled && (entry.error || entry.read_error || entry.http_status >= 400)) {
        reason = 'error'
        error = error ?? entry.error ?? entry.read_error ?? `HTTP ${entry.http_status}`
      }
      return {
        status: entry.http_status,
        turn_id: entry.id,
        kind: entry.kind,
        model: entry.model,
        provider: entry.provider,
        thinking: entry.thinking,
        turn_status: outcome.status,
        reason,
        error,
        error_kind: outcome.error_kind,
        save_error: outcome.save_error,
        output_truncated: outcome.output_truncated,
        input_tokens: outcome.input_tokens,
        output_tokens: outcome.output_tokens,
        cache_read_tokens: outcome.cache_read_tokens,
        cost: outcome.cost,
        text_chars: outcome.text_chars,
      }
    })
  return {
    turns,
    submissionCount: () => turns.length,
    ready,
    waitForSubmissions,
    async settle(timeout = 15_000) {
      await ready(timeout)
      await Promise.allSettled(turns.map((entry) => settleTurn(entry, timeout)))
    },
    lastText(fromIndex = 0) {
      for (let index = turns.length - 1; index >= fromIndex; index -= 1) {
        const text = textOf(turns[index])
        if (text.trim()) return text
      }
      return ''
    },
    summary(fromIndex = 0) {
      const turnDetails = details(fromIndex)
      const last = turnDetails.at(-1)
      const failed = turnDetails.find((item) => item.reason === 'error' || item.status >= 400)
      return {
        turns: turnDetails.length,
        prompt_tokens: turnDetails.reduce((sum, item) => sum + item.input_tokens, 0),
        completion_tokens: turnDetails.reduce((sum, item) => sum + item.output_tokens, 0),
        cache_read_tokens: 0,
        cost: turnDetails.reduce((sum, item) => sum + item.cost, 0),
        stop_reason: last?.reason ?? null,
        reasons: turnDetails.map((item) => item.reason),
        error: failed?.error ?? null,
        turn_details: turnDetails,
      }
    },
  }
}

async function hasVisible(locator) {
  if ((await locator.count().catch(() => 0)) === 0) return false
  return locator.first().isVisible().catch(() => false)
}

async function activeAlertText(page) {
  const alert = page.locator('[role="alert"]')
  if ((await alert.count().catch(() => 0)) === 0) return ''
  return (await alert.first().innerText().catch(() => '')).trim()
}

async function waitForControl(page, role, name, timeout = 60_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await hasVisible(page.getByRole(role, { name }))) return true
    await sleep(200)
  }
  return false
}

async function waitForStopControl(page, timeout = 60_000) {
  return waitForControl(page, 'button', 'Stop', timeout)
}

async function waitForResumedExplanation(page, timeout = 60_000) {
  const deadline = Date.now() + timeout
  let running = false
  while (Date.now() < deadline) {
    if (await hasVisible(page.getByRole('button', { name: 'Regenerate' }))) return { kind: 'finished' }
    const alert = await activeAlertText(page)
    if (alert) return { kind: 'error', error: alert }
    if (await hasVisible(page.getByRole('button', { name: 'Stop' }))) {
      running = true
      if (await explanationDraftVisible(page)) return { kind: 'running', draft: true }
    }
    await sleep(300)
  }
  return running ? { kind: 'running', draft: false } : { kind: 'timeout' }
}

/** Whether the running explanation panel already shows a draft step trail, summary text or diagram. */
async function explanationDraftVisible(page) {
  return page
    .evaluate(() => {
      const isVisible = (element) => {
        if (!element) return false
        const rect = element.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return false
        const style = getComputedStyle(element)
        return style.visibility !== 'hidden' && style.display !== 'none' && parseFloat(style.opacity) !== 0
      }
      const status = Array.from(document.querySelectorAll('[role="status"]')).find(
        (element) =>
          isVisible(element) &&
          /Reading your lecture materials|Drawing\.\.\.|正在阅读你的课件|正在画图/.test(element.textContent || ''),
      )
      if (!status) return false
      const root = status.parentElement?.parentElement
      if (!root) return false
      if (
        Array.from(root.querySelectorAll('button')).some(
          (button) =>
            isVisible(button) && /^(Steps \(\d+\)|\d+ 个步骤)$/.test((button.textContent || '').trim()),
        )
      ) {
        return true
      }
      if (Array.from(root.querySelectorAll('[data-testid="vibe-diagram"]')).some(isVisible)) return true
      return Array.from(root.querySelectorAll('p')).some(
        (paragraph) =>
          paragraph !== status &&
          !paragraph.contains(status) &&
          isVisible(paragraph) &&
          (paragraph.textContent || '').trim().length > 0,
      )
    })
    .catch(() => false)
}

/** Wait for the explanation draft before the refresh so both screenshots show the draft continuing. */
async function waitForExplanationDraft(page, timeout = 20_000) {
  const deadline = Date.now() + timeout
  let running = false
  while (Date.now() < deadline) {
    if (
      (await hasVisible(page.locator('[data-study-summary]'))) ||
      (await hasVisible(page.getByRole('button', { name: 'Regenerate' })))
    ) {
      return { kind: 'finished', running, draft: false }
    }
    const alert = await activeAlertText(page)
    if (alert) return { kind: 'error', running, draft: false, error: alert }
    if (await hasVisible(page.getByRole('button', { name: 'Stop' }))) {
      running = true
      if (await explanationDraftVisible(page)) return { kind: 'draft', running, draft: true }
    }
    await sleep(300)
  }
  return { kind: 'timeout', running, draft: false }
}

async function ensureDeepDiveTab(page, timeout = 15_000) {
  try {
    await page.getByRole('tab', { name: 'Deep dive', selected: true }).waitFor({ state: 'visible', timeout })
    return true
  } catch {
    await page.getByRole('tab', { name: 'Deep dive' }).click({ timeout: 5_000 }).catch(() => undefined)
    return false
  }
}

async function waitForResumedBranch(
  page,
  { taskId, deepNode, beforeNodes, followUpsBefore = null, timeout = 60_000 },
) {
  const tabRestored = await ensureDeepDiveTab(page)
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await hasVisible(page.getByRole('button', { name: 'Stop' }))) {
      return { kind: 'running', tab_restored: tabRestored }
    }
    const alert = await activeAlertText(page)
    if (alert) return { kind: 'error', error: alert, tab_restored: tabRestored }
    const tree = await api(`/api/vibe-study/notes/${encodeURIComponent(taskId)}/tree`)
    const nodes = tree.data?.nodes || []
    if (followUpsBefore) {
      const node = deepNode ? nodes.find((entry) => entry.id === deepNode.id) : nodes[0]
      const followUp = node?.follow_ups?.find((turn) => !followUpsBefore.has(turn.id))
      if (followUp) {
        const section = page.locator(
          `article[data-question-id="${deepNode?.id ?? node?.id}"] section[data-question-id="${node?.id}-${followUp.id}"]`,
        )
        if ((await section.count().catch(() => 0)) > 0) {
          return { kind: 'finished', tab_restored: tabRestored }
        }
      }
    } else {
      const newNode = nodes.find((node) => !beforeNodes.has(node.id))
      if (newNode) {
        const article = page.locator(`article[data-question-id="${newNode.id}"]`)
        if ((await article.count().catch(() => 0)) > 0) {
          return { kind: 'finished', tab_restored: tabRestored }
        }
      }
    }
    await sleep(400)
  }
  return { kind: 'timeout', tab_restored: tabRestored }
}

async function waitForResumedRetell(page, { expectedText, timeout = 60_000 }) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const box = page.getByRole('textbox', { name: 'Your retelling' })
    if (await hasVisible(box)) {
      const value = await box.inputValue().catch(() => '')
      const restored = value === expectedText
      if (await hasVisible(page.getByRole('button', { name: 'Checking...' }))) {
        return { kind: 'running', retelling_restored: restored }
      }
      if ((await page.getByText('You got the idea.').count().catch(() => 0)) > 0) {
        return { kind: 'finished', retelling_restored: restored }
      }
      if ((await page.getByText('Not quite yet.').count().catch(() => 0)) > 0) {
        return { kind: 'finished', retelling_restored: restored }
      }
      const alert = await activeAlertText(page)
      if (alert) return { kind: 'error', error: alert, retelling_restored: restored }
    }
    await sleep(300)
  }
  return { kind: 'timeout', retelling_restored: false }
}

async function refreshAndResume({ page, capture, flowDir, prefix, action, waitResumed, expectedSubmissions = 1 }) {
  await capture.waitForSubmissions(expectedSubmissions)
  await page.screenshot({ path: path.join(flowDir, `${prefix}-before-refresh.png`), fullPage: true })
  const submissionsBefore = capture.submissionCount()
  const turnIdsBefore = capture.turns.map((entry) => entry.id)
  await page.reload({ waitUntil: 'domcontentloaded' })
  const resumed = await waitResumed()
  await page.screenshot({ path: path.join(flowDir, `${prefix}-after-refresh.png`), fullPage: true })
  const submissionsAfter = capture.submissionCount()
  const sameTurns =
    turnIdsBefore.length === submissionsAfter &&
    turnIdsBefore.every((id, index) => capture.turns[index]?.id === id)
  const restored = ['running', 'finished', 'error'].includes(resumed.kind)
  const retelling = resumed.retelling_restored !== false
  const tab = resumed.tab_restored !== false
  return {
    action,
    before_screenshot: `${prefix}-before-refresh.png`,
    after_screenshot: `${prefix}-after-refresh.png`,
    ...resumed,
    submitted_again: submissionsAfter - submissionsBefore,
    same_turns: sameTurns,
    resumed: restored && retelling && tab && submissionsAfter === submissionsBefore && sameTurns,
  }
}

async function waitForExplanationEnd(page, timeout) {
  const deadline = Date.now() + timeout
  let sawStop = false
  while (Date.now() < deadline) {
    const stop = await page.getByRole('button', { name: 'Stop' }).count()
    if (stop > 0) sawStop = true
    if (stop === 0) {
      const alert = page.locator('[role="alert"]')
      if (await alert.count()) return { status: 'error', error: (await alert.first().innerText()).trim() }
      if (await page.locator('[data-study-summary]').count()) return { status: 'ok' }
      if (sawStop) return { status: 'error', error: 'Generation stopped without a summary or error.' }
    }
    await page.waitForTimeout(400)
  }
  throw new Error('Timed out waiting for explanation')
}

const GEOMETRY_ZEROS = {
  text_overlaps: 0,
  text_out_of_bounds: 0,
  box_overlaps: 0,
  pin_overlaps: 0,
  pin_out_of_bounds: 0,
  pin_text_overlaps: 0,
  arrow_text_overlaps: 0,
  empty_boxes: 0,
}

async function checkDiagramGeometry(diagram) {
  let sample = null
  try {
    sample = await diagram.evaluate((root) => {
      const svg = root?.querySelector('svg')
      if (!svg) return null
      const matrix = svg.getScreenCTM?.()
      if (!matrix || (matrix.a === 0 && matrix.d === 0)) return null
      let inverse
      try {
        inverse = matrix.inverse()
      } catch {
        return null
      }
      const toUser = (rect) => {
        const points = [
          [rect.left, rect.top],
          [rect.right, rect.top],
          [rect.right, rect.bottom],
          [rect.left, rect.bottom],
        ].map(([x, y]) => {
          const point = svg.createSVGPoint()
          point.x = x
          point.y = y
          const mapped = point.matrixTransform(inverse)
          return { x: mapped.x, y: mapped.y }
        })
        const xs = points.map((point) => point.x)
        const ys = points.map((point) => point.y)
        const x = Math.min(...xs)
        const y = Math.min(...ys)
        return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y }
      }
      const inDefs = (element) => Boolean(element.closest?.('defs, marker, clipPath'))
      const pageHidden = (element) => {
        for (let node = element; node && node !== svg.parentElement; node = node.parentElement) {
          if (node.getAttribute?.('aria-hidden') === 'true') return true
          if (node.style?.opacity !== undefined && parseFloat(node.style.opacity) === 0) return true
          const opacity = node.getAttribute?.('opacity')
          if (opacity !== null && opacity !== undefined && parseFloat(opacity) === 0) return true
        }
        return false
      }
      const trulyVisible = (element) => {
        if (pageHidden(element)) return false
        for (let node = element; node && node !== svg.parentElement; node = node.parentElement) {
          const style = getComputedStyle(node)
          if (
            style.visibility === 'hidden' ||
            style.visibility === 'collapse' ||
            parseFloat(style.opacity) === 0
          ) {
            return false
          }
        }
        return true
      }
      const texts = Array.from(svg.querySelectorAll('text'))
        .filter((text) => !inDefs(text) && (text.textContent || '').trim())
        .map((text) => ({
          ...toUser(text.getBoundingClientRect()),
          pageHidden: pageHidden(text),
          visible: trulyVisible(text),
        }))
      const rects = Array.from(svg.querySelectorAll('rect'))
        .filter((rect) => !inDefs(rect))
        .map((rect) => ({ ...toUser(rect.getBoundingClientRect()), pageHidden: pageHidden(rect) }))
      const arrows = []
      for (const element of Array.from(svg.querySelectorAll('path, line, polyline'))) {
        if (inDefs(element)) continue
        const elementMatrix = element.getScreenCTM?.()
        if (!elementMatrix) continue
        let totalLength
        try {
          totalLength = element.getTotalLength()
        } catch {
          continue
        }
        if (!Number.isFinite(totalLength)) continue
        const count = Math.min(600, Math.max(1, Math.ceil(totalLength / 2) + 1))
        const points = []
        for (let index = 0; index < count; index += 1) {
          const length = count === 1 ? 0 : (totalLength * index) / (count - 1)
          let local
          try {
            local = element.getPointAtLength(length)
          } catch {
            continue
          }
          const screenPoint = svg.createSVGPoint()
          screenPoint.x = local.x
          screenPoint.y = local.y
          const mapped = screenPoint.matrixTransform(elementMatrix).matrixTransform(inverse)
          points.push({ x: mapped.x, y: mapped.y })
        }
        if (points.length) arrows.push({ points, pageHidden: pageHidden(element) })
      }
      const wrapper = root.parentElement
      const pins = wrapper
        ? Array.from(wrapper.querySelectorAll('button')).map((button) => toUser(button.getBoundingClientRect()))
        : []
      const container = wrapper ? toUser(wrapper.getBoundingClientRect()) : null
      const box = svg.viewBox?.baseVal
      return {
        viewBox: box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null,
        texts,
        rects,
        pins,
        arrows,
        container,
      }
    })
  } catch {
    sample = null
  }
  if (!sample) return { checked: false, ...GEOMETRY_ZEROS }
  return { checked: true, ...geometryCounts(sample) }
}

async function captureDiagramElement(
  diagram,
  page,
  filePath,
  label,
  { timeout = 15_000, nullIfMissing = false } = {},
) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      if (nullIfMissing && (await diagram.count()) === 0) {
        await page.waitForTimeout(500)
        continue
      }
      await diagram.waitFor({ state: 'visible', timeout })
      await page.mouse.move(2, 2)
      await page.waitForTimeout(200)
      const checked = await checkDiagramGeometry(diagram)
      if (!checked.checked) {
        await page.waitForTimeout(500)
        continue
      }
      await diagram.screenshot({ path: filePath })
      if ((await diagram.count()) === 0) {
        await page.waitForTimeout(500)
        continue
      }
      return checked
    } catch {
      await page.waitForTimeout(600)
    }
  }
  if (nullIfMissing) return null
  throw new Error(`Could not capture ${label} after the drawing finished remounting`)
}

async function settledDiagramGeometry(diagram, page) {
  let previous = ''
  let checked = null
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await page.waitForTimeout(150)
    checked = await checkDiagramGeometry(diagram)
    const key = JSON.stringify(checked)
    if (checked.checked && key === previous) return checked
    previous = key
  }
  return checked
}

async function narrowDiagram(page, container, diagram, out, narrowFile, narrowFullPage) {
  const previous = await container.evaluate((element) => {
    const saved = { width: element.style.width, maxWidth: element.style.maxWidth }
    element.style.width = '280px'
    element.style.maxWidth = '280px'
    return saved
  })
  try {
    const checked = await settledDiagramGeometry(diagram, page)
    if (narrowFullPage) await page.screenshot({ path: path.join(out, narrowFile), fullPage: true })
    else await container.screenshot({ path: path.join(out, narrowFile) })
    return checked
  } finally {
    await container
      .evaluate((element, saved) => {
        element.style.width = saved.width
        element.style.maxWidth = saved.maxWidth
      }, previous)
      .catch(() => undefined)
  }
}

async function captureDiagramScreenshots(
  page,
  prefix,
  out,
  { narrowFile = null, narrowFullPage = false } = {},
) {
  const files = []
  const geometry = []
  let narrow = null
  await page.waitForLoadState('networkidle').catch(() => undefined)
  const summary = page.locator('[data-vibe-summary]').first()
  if (await summary.count()) {
    try {
      const file = `${prefix}-summary.png`
      await summary.screenshot({ path: path.join(out, file) })
      files.push(file)
    } catch {
      /* the summary screenshot is best effort; a missing attribute skips it */
    }
  }
  const whiteboard = page.locator('[data-whiteboard]')
  if (await whiteboard.count()) {
    const diagram = whiteboard.locator('[data-testid="vibe-diagram"]').first()
    const pages = await whiteboard.locator('[data-page]').count()
    for (let index = 1; index <= pages; index += 1) {
      let captured = false
      for (let attempt = 0; attempt < 8 && !captured; attempt += 1) {
        try {
          await whiteboard.waitFor({ state: 'visible', timeout: 15_000 })
          const current = await whiteboard.locator(`[data-page="${index}"][aria-current="step"]`).count()
          if (!current) {
            await whiteboard.locator(`[data-page="${index}"]`).click()
            await page.waitForTimeout(400)
          }
          if (!(await whiteboard.locator(`[data-page="${index}"][aria-current="step"]`).count())) continue
          await page.mouse.move(2, 2)
          await page.waitForTimeout(180)
          if (!(await whiteboard.locator(`[data-page="${index}"][aria-current="step"]`).count())) continue
          const checked = await checkDiagramGeometry(diagram)
          if (!checked.checked) {
            await page.waitForTimeout(500)
            continue
          }
          const file = `${prefix}-p${index}.png`
          await whiteboard.screenshot({ path: path.join(out, file) })
          if (!(await whiteboard.locator(`[data-page="${index}"][aria-current="step"]`).count())) {
            await page.waitForTimeout(500)
            continue
          }
          files.push(file)
          geometry.push({ page: index, ...checked })
          captured = true
        } catch {
          await page.waitForTimeout(600)
        }
      }
      if (!captured) throw new Error(`Could not capture page ${index} of ${prefix} after the drawing finished remounting`)
    }
    if (pages > 0) {
      const shot = narrowFile || `${prefix}-p${pages}-narrow.png`
      const checked = await narrowDiagram(page, whiteboard, diagram, out, shot, narrowFullPage)
      files.push(shot)
      narrow = { page: pages, ...checked }
    }
    return { files, geometry, narrow }
  }
  const diagram = page.locator('[data-testid="vibe-diagram"]:visible').first()
  await diagram.waitFor({ state: 'visible', timeout: 30_000 }).catch(() => undefined)
  if (await diagram.count()) {
    const file = `${prefix}-diagram.png`
    const checked = await captureDiagramElement(diagram, page, path.join(out, file), `the diagram of ${prefix}`)
    files.push(file)
    geometry.push({ page: 1, ...checked })
    const shot = narrowFile || `${prefix}-diagram-narrow.png`
    const previous = await diagram.evaluate((root) => {
      const container = root.parentElement ?? root
      const saved = {
        width: container.style.width,
        maxWidth: container.style.maxWidth,
      }
      container.style.width = '280px'
      container.style.maxWidth = '280px'
      return saved
    })
    try {
      const narrowed = await settledDiagramGeometry(diagram, page)
      if (narrowFullPage) await page.screenshot({ path: path.join(out, shot), fullPage: true })
      else await diagram.screenshot({ path: path.join(out, shot) })
      files.push(shot)
      narrow = { page: 1, ...narrowed }
    } finally {
      await diagram
        .evaluate((root, saved) => {
          const container = root.parentElement ?? root
          container.style.width = saved.width
          container.style.maxWidth = saved.maxWidth
        }, previous)
        .catch(() => undefined)
    }
  } else {
    const file = `${prefix}-panel.png`
    await page.screenshot({ path: path.join(out, file), fullPage: true })
    files.push(file)
  }
  return { files, geometry, narrow }
}

function diagramLanguageText(diagram) {
  return [diagram?.title || '', diagram?.alt || '', diagramLabels(diagram?.svg).join(' ')].join('\n')
}

function replyLanguageText(reply) {
  return [reply?.answer || '', diagramLanguageText(reply?.diagram)].join('\n')
}

async function readExplanation(taskId) {
  const response = await api(`/api/vibe-study/notes/${encodeURIComponent(taskId)}/explanation`)
  return response.ok ? response.data : null
}

async function resetExplanation(taskId) {
  const response = await api(`/api/vibe-study/notes/${encodeURIComponent(taskId)}/explanation`, { method: 'DELETE' })
  if (!response.ok && response.status !== 404) throw new Error(`Reset explanation failed: ${response.status}`)
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

async function reloadVibeForCapture(page, taskId) {
  await page.goto(`/html-notes?note=${encodeURIComponent(taskId)}&panel=vibe`, { waitUntil: 'networkidle', timeout: 60_000 })
  await page.locator('[data-study-summary]').first().waitFor({ state: 'visible', timeout: 45_000 })
  await page.waitForLoadState('networkidle').catch(() => undefined)
  await page.waitForTimeout(600)
}

async function openVibePage(browser, taskId, model) {
  let lastError
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const context = await browser.newContext({
      baseURL: baseUrl,
      viewport: { width: 1440, height: 2800 },
      locale: 'en-US',
      serviceWorkers: 'block',
    })
    await context.addInitScript(() => {
      try {
        localStorage.setItem('app_language', 'en')
      } catch {
    /* ignore unparsable or unavailable response */
  }
    })
    const page = await context.newPage()
    try {
      await page.goto(`/html-notes?note=${encodeURIComponent(taskId)}&panel=vibe`, { waitUntil: 'networkidle', timeout: 60_000 })
      await page.getByRole('button', { name: 'Explain this note' }).waitFor({ state: 'visible', timeout: 45_000 })
      await page.waitForLoadState('networkidle').catch(() => undefined)
      if (model) await waitForVibeModel(page, model)
      return { context, page }
    } catch (error) {
      lastError = error
      await context.close().catch(() => undefined)
      await sleep(2000)
    }
  }
  throw lastError
}

async function runExplain(browser, { taskId, label, model, run, out, language, noteText }) {
  let context
  let page
  const started = Date.now()
  let error = null
  let capture = null
  let diagram = { files: [], geometry: [], narrow: null }
  let streams = { turns: 0, prompt_tokens: 0, completion_tokens: 0, cache_read_tokens: 0, cost: 0, stop_reason: null, reasons: [], error: null, turn_details: [] }
  let explanation = null
  try {
    await resetExplanation(taskId)
    ;({ context, page } = await openVibePage(browser, taskId, model))
    capture = attachTurnCapture(page)
    await page.getByRole('button', { name: 'Explain this note' }).click()
    const outcome = await waitForExplanationEnd(page, timeoutMs)
    if (outcome.status === 'error') error = outcome.error
  } catch (failure) {
    error = String(failure)
  }
  const elapsed = Number(((Date.now() - started) / 1000).toFixed(1))
  if (capture) await capture.settle()
  streams = capture ? capture.summary() : streams
  const reply = capture ? capture.lastText() : ''
  const diagramRejected = reply ? parseExplanation(reply).diagramIssue : null
  try {
    explanation = page ? await readExplanation(taskId) : null
  } catch {
    /* ignore unparsable or unavailable response */
  }
  if (!error && explanation && explanation.model !== model) {
    error = `Expected model ${model} but the saved explanation used ${explanation.model}`
  }
  if (!error && !explanation) error = 'No explanation was saved'
  if (!error && diagramRejected) error = diagramRejected
  const savedDiagramError = explanation ? savedDiagramIssue(explanation.diagram) : null
  if (!error) error = savedDiagramError
  if (explanation && !error) error = languageIssue(explanation, language)
  if (!error) error = explanationIssue(explanation, streams)
  if (!error && noteText) error = coverageIssue(noteText, reply)
  if (!error && explanation) error = summaryAttributionIssue(explanation.summary, noteText)
  const prefix = `${label}-${model.replace(/[^\w.-]+/g, '_')}-run${run}`
  if (page) {
    try {
      if (!error && explanation) await reloadVibeForCapture(page, taskId)
      diagram = await captureDiagramScreenshots(page, prefix, out)
      if (!error) {
        const geometryError = geometryIssue(diagram.geometry)
        const narrowError = diagram.narrow ? geometryIssue([diagram.narrow]) : null
        error = [geometryError, narrowError && `narrow: ${narrowError}`].filter(Boolean).join('; ') || null
      }
      if (error) {
        await page.screenshot({ path: path.join(out, `${prefix}-full.png`), fullPage: true })
      }
    } catch (failure) {
      if (!error) error = String(failure)
      await page.screenshot({ path: path.join(out, `${prefix}-full.png`), fullPage: true }).catch(() => undefined)
    }
  }
  await context?.close().catch(() => undefined)
  const languageCounts = explanation ? explanationLanguage(explanation) : null
  const counts = diagramCounts(explanation?.diagram?.svg)
  return {
    label,
    taskId,
    model,
    run,
    success: !error,
    elapsed_s: elapsed,
    ...streams,
    error: error || streams.error,
    note_language: language,
    summary_text: explanation?.summary ?? null,
    diagram_alt: explanation?.diagram?.alt ?? null,
    note_chars: noteText?.length ?? null,
    note_coverage: noteText && reply ? noteCoverage(noteText, reply) : null,
    attribution_issue: explanation ? summaryAttributionIssue(explanation.summary, noteText) : null,
    diagram_rejected: diagramRejected,
    saved_diagram_error: savedDiagramError,
    boxes: counts.boxes,
    arrows: counts.arrows,
    terms_without_box: explanation ? termsWithoutBox(explanation) : [],
    reply,
    explanation: explanation
      ? {
          mode: explanation.mode,
          model: explanation.model,
          summary_chars: explanation.summary?.length || 0,
          steps: explanation.steps?.length || 0,
          diagram: Boolean(explanation.diagram),
          svg_chars: explanation.diagram?.svg?.length || 0,
          output_truncated: Boolean(explanation.output_truncated),
          cjk_chars: languageCounts?.cjk ?? 0,
          latin_chars: languageCounts?.latin ?? 0,
          latin_word_chars: languageCounts?.latin_word_chars ?? 0,
        }
      : null,
    screenshots: diagram.files,
    geometry: diagram.geometry,
    narrow_geometry: diagram.narrow,
  }
}

function isBrowserClosedError(message) {
  return /target page, context or browser has been closed|target closed|browser has been closed|browser has disconnected|protocol error|failed to find context|connection closed/i.test(
    String(message || ''),
  )
}

function isRetryableError(message) {
  return isBrowserClosedError(message) || isTransientError(message)
}

function createBrowserHolder(initial) {
  let current = initial
  let pending = null
  const launch = () => {
    if (!pending) {
      pending = (async () => {
        const previous = current
        current = null
        await previous?.close().catch(() => undefined)
        current = await chromium.launch()
        return current
      })().finally(() => {
        pending = null
      })
    }
    return pending
  }
  return {
    async ensure() {
      if (current?.isConnected()) return current
      return launch()
    },
    async reset() {
      await pending?.catch(() => undefined)
      const previous = current
      current = null
      await previous?.close().catch(() => undefined)
    },
    async close() {
      await pending?.catch(() => undefined)
      const previous = current
      current = null
      await previous?.close().catch(() => undefined)
    },
  }
}

function failedMatrixResult({ taskId, label, model, run, language, error, started, noteText }) {
  return {
    label,
    taskId,
    model,
    run,
    success: false,
    elapsed_s: Number(((Date.now() - started) / 1000).toFixed(1)),
    turns: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    cache_read_tokens: 0,
    cost: 0,
    stop_reason: null,
    reasons: [],
    error,
    turn_details: [],
    note_language: language,
    summary_text: null,
    diagram_alt: null,
    note_chars: noteText?.length ?? null,
    note_coverage: null,
    attribution_issue: null,
    diagram_rejected: null,
    saved_diagram_error: null,
    boxes: 0,
    arrows: 0,
    terms_without_box: [],
    reply: '',
    explanation: null,
    screenshots: [],
    geometry: [],
    narrow_geometry: null,
  }
}

async function runMatrix(browsers) {
  const results = []
  const seedPaths = Object.fromEntries(pairs(args.seed))
  const seeded = {}
  for (const [label, value] of pairs(args.seed)) {
    seeded[label] = await seedNote(label, value)
  }
  const noteList = pairs(args.note).map(([label, taskId]) => [label, taskId])
  for (const [label, taskId] of Object.entries(seeded)) noteList.push([label, taskId])
  if (noteList.length === 0) throw new Error('Pass --note label=taskId and/or --seed label=file.md')
  const noteTexts = {}
  for (const [label, taskId] of noteList) {
    noteTexts[label] = await readNoteText(taskId, seedPaths[label] ?? null)
  }
  const runsDir = path.join(outDir, 'matrix-screenshots')
  await mkdir(runsDir, { recursive: true })
  try {
    for (const model of models) {
      await setDefaultModel(model)
      await mapLimit(noteList, parallel, async ([label, taskId]) => {
        for (let run = startRun; run < startRun + runs; run += 1) {
          process.stdout.write(`[${model}] ${label} run ${run}/${runs} ... `)
          let result
          const retryErrors = []
          for (let attempt = 1; attempt <= 3; attempt += 1) {
            const started = Date.now()
            let attemptBrowser = null
            try {
              attemptBrowser = await browsers.ensure()
              result = await runExplain(attemptBrowser, {
                taskId,
                label,
                model,
                run,
                out: runsDir,
                language: matrixNoteLanguages.get(label),
                noteText: noteTexts[label] ?? '',
              })
            } catch (failure) {
              result = failedMatrixResult({
                taskId,
                label,
                model,
                run,
                language: matrixNoteLanguages.get(label),
                error: String(failure),
                started,
                noteText: noteTexts[label] ?? '',
              })
            }
            if (result.success) break
            retryErrors.push(result.error || 'run failed')
            const retryable = isRetryableError(retryErrors.at(-1))
            const browserClosed = isBrowserClosedError(retryErrors.at(-1))
            if (browserClosed && !attemptBrowser?.isConnected()) await browsers.reset().catch(() => undefined)
            if (!retryable || attempt === 3) break
            console.log(`${browserClosed ? 'browser closed' : 'transient failure'} (${retryErrors.at(-1)}), backing off ${attempt * 15}s ...`)
            await sleep(attempt * 15_000)
          }
          result.attempts = retryErrors.length + (result.success ? 1 : 0)
          result.retry_errors = retryErrors
          results.push(result)
          await writeFile(path.join(outDir, 'matrix.json'), JSON.stringify(results, null, 2))
          console.log(`${result.success ? 'OK' : 'FAIL'} ${result.elapsed_s}s turns=${result.turns} out=${result.completion_tokens} steps=${result.explanation?.steps ?? 0}${result.error ? ' ' + result.error : ''}${result.attempts > 1 ? ` attempts=${result.attempts}` : ''}`)
        }
      })
    }
  } finally {
    const table = renderMatrixMarkdown(results)
    await writeFile(path.join(outDir, 'matrix.md'), table)
    console.log('\n' + table)
    if (results.some((result) => !result.success)) process.exitCode = 1
  }
}

function renderMatrixMarkdown(results) {
  const lines = [
    '| Model | Lecture | Run | Result | Time (s) | Turns | Prompt tokens | Completion tokens | Stop reason | Steps | Boxes | Note |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const row of results) {
    const note = row.error
      ? String(row.error).replace(/\|/g, '/')
      : row.explanation?.output_truncated
        ? 'truncated'
        : row.explanation?.diagram
          ? ''
          : 'no diagram'
    lines.push(
      `| ${row.model} | ${row.label} | ${row.run} | ${row.success ? 'ok' : 'failed'} | ${row.elapsed_s} | ${row.turns} | ${row.prompt_tokens} | ${row.completion_tokens} | ${row.stop_reason ?? ''} | ${row.explanation?.steps ?? ''} | ${row.boxes ?? ''} | ${note || (row.attempts > 1 ? `retried ${row.attempts} attempts` : '')} |`,
    )
  }
  lines.push('', '| Model | Success | Rate |', '| --- | --- | --- |')
  for (const model of models) {
    const rows = results.filter((row) => row.model === model)
    const passed = rows.filter((row) => row.success).length
    lines.push(`| ${model} | ${passed}/${rows.length} | ${rows.length ? ((passed / rows.length) * 100).toFixed(1) : '0.0'}% |`)
  }
  return lines.join('\n') + '\n'
}

async function waitForNewNote(initialIds, started, timeoutMs, log) {
  const deadline = Date.now() + timeoutMs
  let lastState = ''
  while (Date.now() < deadline) {
    const notes = await api('/api/html_notes/list')
    if (!notes.ok) throw new Error(`Could not list notes: ${notes.status}`)
    const fresh = (notes.data || []).find((note) => !initialIds.has(note.task_id))
    if (fresh) return fresh
    const tasks = await api('/api/file_parser/tasks')
    const recent = (tasks.data?.tasks || []).filter((task) => task.created_at && Date.parse(task.created_at + 'Z') >= started - 5000)
    const state = recent.map((task) => `${task.type}:${task.status}:${task.progress}:${task.current_step ?? ''}:${task.error_message ?? ''}`).join(' | ')
    if (state && state !== lastState) {
      lastState = state
      await log(`tasks ${state}`)
    }
    const failed = recent.find((task) => task.status === 'failed' || task.status === 'error')
    if (failed) throw new Error(`Task failed: ${failed.type} ${failed.error_message || failed.current_step || 'unknown error'}`)
    await sleep(2000)
  }
  throw new Error('Timed out waiting for the generated note')
}

async function runFlow(browser) {
  if (!args.pdf && !args['flow-note']) throw new Error('--pdf (or --flow-note TASK_ID) is required for flow mode')
  const flowDir = path.join(outDir, 'flow')
  await mkdir(flowDir, { recursive: true })
  const logLines = []
  const log = async (message) => {
    const line = `${new Date().toISOString()} ${message}`
    logLines.push(line)
    console.log(line)
    await writeFile(path.join(flowDir, 'flow.log'), logLines.join('\n') + '\n')
  }
  const steps = []
  let fresh
  let generated
  let noteText = null
  let context
  let page
  try {
    context = await browser.newContext({ baseURL: baseUrl, viewport: { width: 1600, height: 2800 }, locale: 'en-US', serviceWorkers: 'block' })
    await context.addInitScript(() => {
      try {
        localStorage.setItem('app_language', 'en')
      } catch {
    /* ignore unparsable or unavailable response */
  }
    })
    page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', (error) => pageErrors.push(String(error)))
    page.on('console', (message) => {
      if (message.type() === 'error' && !message.text().includes('404')) log(`console-error ${message.text().slice(0, 200)}`)
    })
    if (args['flow-note']) {
      const note = await api(`/api/html_notes/task/${encodeURIComponent(args['flow-note'])}/note`)
      if (!note.ok) throw new Error(`Could not read note ${args['flow-note']}: ${note.status}`)
      noteText = typeof note.data?.content === 'string' ? note.data.content : null
      fresh = { task_id: args['flow-note'], file_name: 'note.md', display_name: args['flow-note'] }
      generated = { taskId: args['flow-note'], fileName: 'note.md', title: args['flow-note'], resumed: true, content_chars: note.data?.content?.length ?? null, page_errors: pageErrors }
      log(`resumed existing note ${fresh.task_id} (${generated.content_chars} chars)`)
    } else {
      const initial = await api('/api/html_notes/list')
      const initialIds = new Set((initial.data || []).map((note) => note.task_id))
      const responseStreams = []
      page.on('response', (response) => {
        if (!response.url().includes('/api/file_parser/generate-note-stream')) return
        const entry = { url: response.url(), status: response.status() }
        entry.ready = response
          .text()
          .then((body) => {
            entry.events = body
              .split('\n')
              .filter((line) => line.startsWith('data: '))
              .flatMap((line) => {
                try {
                  return [JSON.parse(line.slice(6))]
                } catch {
                  return []
                }
              })
          })
          .catch((error) => (entry.error = String(error)))
        responseStreams.push(entry)
      })
      const started = Date.now()
      if (args['note-model']) await setDefaultModelFor('note_generation', String(args['note-model']))
      await log('open /html-notes')
      await page.goto('/html-notes?newNote=lecture', { waitUntil: 'networkidle', timeout: 60_000 })
      await page.getByRole('heading', { name: 'Create New Note' }).waitFor({ timeout: 25_000 })
      const uploadStarted = Date.now()
      await page.locator('input[name="note-file"]').nth(1).setInputFiles(args.pdf)
      await log('uploaded PDF to the New Note dialog')
      await page.getByRole('combobox', { name: 'Output Language' }).selectOption({ label: flowLanguage })
      const review = page.locator('label').filter({ hasText: 'Review the outline before generating' }).locator('input[type=checkbox]')
      if ((await review.count()) && (await review.isChecked())) await review.uncheck()
      await page.locator('input[type=checkbox][name=agreement]').check()
      const generate = page.getByRole('button', { name: 'Generate Note' })
      await generate.waitFor({ state: 'visible' })
      while (await generate.isDisabled()) await page.waitForTimeout(500)
      await page.screenshot({ path: path.join(flowDir, '01-new-note-dialog.png'), fullPage: true })
      await generate.click()
      const uploadElapsed = Number(((Date.now() - uploadStarted) / 1000).toFixed(1))
      await log(`clicked Generate Note (dialog prepared in ${uploadElapsed}s)`)
      const lastStage = { value: '' }
      const stageLog = setInterval(async () => {
        try {
          const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ')
          const match = /Slides ([^|]{0,80}?) (?:Note Generation|Vibe Study)/.exec(text)
          if (match && match[1] !== lastStage.value) {
            lastStage.value = match[1]
            log(`stage slides: ${match[1]}`)
          }
        } catch {
    /* ignore unparsable or unavailable response */
  }
      }, 3000)
      try {
        fresh = await waitForNewNote(initialIds, started, Math.max(20 * 60 * 1000, timeoutMs), log)
      } finally {
        clearInterval(stageLog)
      }
      const generateElapsed = Number(((Date.now() - started) / 1000).toFixed(1))
      await log(`new note ready: ${fresh.task_id} (${fresh.display_name || fresh.file_name}) after ${generateElapsed}s`)
      await Promise.all(responseStreams.map((entry) => entry.ready))
      for (const entry of responseStreams) {
        const done = [...(entry.events || [])].reverse().find((event) => event.type === 'done' || event.type === 'error')
        await log(`note generation stream ${entry.status} events=${(entry.events || []).length} last=${done?.type || 'none'}${done?.message ? ' ' + done.message : ''}`)
      }
      const taskList = (await api('/api/file_parser/tasks')).data?.tasks || []
      const freshTasks = taskList.filter((task) => task.created_at && Date.parse(task.created_at + 'Z') >= started - 5000)
      const noteContent = await api(`/api/html_notes/task/${encodeURIComponent(fresh.task_id)}/note`)
      noteText = typeof noteContent.data?.content === 'string' ? noteContent.data.content : null
      generated = {
        taskId: fresh.task_id,
        fileName: fresh.file_name,
        title: fresh.display_name || fresh.file_name,
        upload_elapsed_s: uploadElapsed,
        total_elapsed_s: generateElapsed,
        content_chars: typeof noteContent.data?.content === 'string' ? noteContent.data.content.length : null,
        tasks: freshTasks,
        page_errors: pageErrors,
        note_streams: responseStreams.map((entry) => ({ status: entry.status, events: entry.events?.length || 0 })),
      }
      steps.push({ step: 'upload-parse-generate-note', status: 'ok', elapsed_s: generateElapsed, detail: generated })
      await page.screenshot({ path: path.join(flowDir, '02-note-generated.png'), fullPage: true })
    }

    // Vibe Study on the freshly generated note.
    await setDefaultModel(flowModel)
    await resetExplanation(fresh.task_id)
    await page.goto(`/html-notes?note=${encodeURIComponent(fresh.task_id)}&panel=vibe`, { waitUntil: 'networkidle', timeout: 60_000 })
    await page.getByRole('button', { name: 'Explain this note' }).waitFor({ state: 'visible', timeout: 45_000 })
    await waitForVibeModel(page, flowModel)
    const explainCapture = attachTurnCapture(page)
    const explainStarted = Date.now()
    let explainOutcome = null
    let explainAttempts = 0
    let explainRefresh = null
    const explainAttemptFailures = []
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      explainAttempts = attempt
      const attemptStreamIndex = explainCapture.turns.length
      await page.getByRole('button', { name: 'Explain this note' }).click()
      if (attempt === 1) {
        const draftBeforeRefresh = await waitForExplanationDraft(page, 20_000)
        await log(`explain draft before refresh: ${draftBeforeRefresh.kind}`)
        explainRefresh = await refreshAndResume({
          page,
          capture: explainCapture,
          flowDir,
          prefix: 'explain',
          action: 'explain',
          waitResumed: () => waitForResumedExplanation(page),
        })
        explainRefresh.running_before = draftBeforeRefresh.running
        explainRefresh.draft_before_refresh = draftBeforeRefresh
        if (!draftBeforeRefresh.running && draftBeforeRefresh.kind !== 'finished') {
          explainRefresh.resumed = false
        }
      }
      explainOutcome = await waitForExplanationEnd(page, timeoutMs)
      if (explainOutcome?.error) {
        await explainCapture.settle()
        const attemptReply = explainCapture.lastText(attemptStreamIndex)
        explainAttemptFailures.push({
          attempt,
          error: explainOutcome.error,
          raw_steps: attemptReply.trim() ? parseExplanation(attemptReply).steps.length : null,
          first_attempt: attempt === 1,
        })
      }
      if (!explainOutcome?.error || !isRetryableBranchError(explainOutcome.error) || attempt === 3) break
      if (!(await page.getByRole('button', { name: 'Explain this note' }).count())) break
      await log(`explain retryable error (attempt ${attempt}): ${explainOutcome.error}; clicking Explain this note`)
      await page.waitForTimeout(1200)
    }
    const explainElapsed = Number(((Date.now() - explainStarted) / 1000).toFixed(1))
    await explainCapture.settle()
    const explainStreams = explainCapture.summary()
    const explainReply = explainCapture.lastText()
    const explainRejected = explainReply ? parseExplanation(explainReply).diagramIssue : null
    const explanation = await readExplanation(fresh.task_id)
    const explainSavedDiagramError = savedDiagramIssue(explanation?.diagram)
    const explainCounts = diagramCounts(explanation?.diagram?.svg)
    const explainCoverage = noteCoverage(noteText || '', explainReply)
    const explainCoverageIssue = coverageIssue(noteText || '', explainReply)
    const explainAttribution = summaryAttributionIssue(explanation?.summary, noteText)
    if (explainOutcome.status === 'ok' && explanation) await reloadVibeForCapture(page, fresh.task_id)
    const explainShots = await captureDiagramScreenshots(page, 'explain', flowDir, {
      narrowFile: '03-explain-narrow.png',
      narrowFullPage: true,
    })
    await writeFile(
      path.join(flowDir, 'explain.json'),
      JSON.stringify(
        {
          outcome: explainOutcome,
          attempt_failures: explainAttemptFailures,
          refresh: explainRefresh,
          streams: explainStreams,
          explanation,
          summary: explanation?.summary ?? null,
          diagram_alt: explanation?.diagram?.alt ?? null,
          note_chars: noteText?.length ?? null,
          note_coverage: explainCoverage,
          coverage_error: explainCoverageIssue,
          attribution_error: explainAttribution,
          attribution_issue: explainAttribution,
          screenshots: explainShots,
          narrow_geometry: explainShots.narrow,
          diagram_rejected: explainRejected,
          saved_diagram_error: explainSavedDiagramError,
          boxes: explainCounts.boxes,
          arrows: explainCounts.arrows,
          reply: explainReply,
        },
        null,
        2,
      ),
    )
    await page.screenshot({ path: path.join(flowDir, '03-explain.png'), fullPage: true })
    const noteLangIssue = languageIssue(explanation, flowNoteLanguage)
    const flowExplanationIssue = explanationIssue(explanation, explainStreams)
    const flowGeometryError = geometryIssue(explainShots.geometry)
    const flowNarrowGeometryError = explainShots.narrow ? geometryIssue([explainShots.narrow]) : null
    const flowGeometryCombinedError =
      [flowGeometryError, flowNarrowGeometryError && `narrow: ${flowNarrowGeometryError}`]
        .filter(Boolean)
        .join('; ') || null
    const explainRefreshError =
      explainRefresh && !explainRefresh.resumed
        ? `Refresh did not resume the explanation: ${JSON.stringify(explainRefresh)}`
        : null
    const flowExplainOk =
      explainOutcome.status === 'ok' &&
      !flowExplanationIssue &&
      !noteLangIssue &&
      !explainRejected &&
      !explainSavedDiagramError &&
      !explainCoverageIssue &&
      !explainAttribution &&
      !flowGeometryCombinedError &&
      !explainRefreshError
    const flowExplainError =
      explainOutcome.status === 'error'
        ? explainOutcome.error
        : explainRejected ||
          explainSavedDiagramError ||
          noteLangIssue ||
          flowExplanationIssue ||
          explainCoverageIssue ||
          explainAttribution ||
          flowGeometryCombinedError ||
          explainRefreshError ||
          null
    steps.push({
      step: 'vibe-explain',
      status: flowExplainOk ? 'ok' : 'failed',
      elapsed_s: explainElapsed,
      detail: {
        outcome: explainOutcome,
        attempts: explainAttempts,
        explain_attempt_failures: explainAttemptFailures,
        refresh: explainRefresh,
        refresh_error: explainRefreshError,
        streams: explainStreams,
        error: flowExplainError,
        language: flowNoteLanguage,
        language_error: noteLangIssue,
        explanation_error: flowExplanationIssue,
        summary: explanation?.summary ?? null,
        diagram_alt: explanation?.diagram?.alt ?? null,
        note_chars: noteText?.length ?? null,
        note_coverage: explainCoverage,
        coverage_error: explainCoverageIssue,
        attribution_error: explainAttribution,
        attribution_issue: explainAttribution,
        diagram_error: explainRejected,
        diagram_rejected: explainRejected,
        saved_diagram_error: explainSavedDiagramError,
        boxes: explainCounts.boxes,
        arrows: explainCounts.arrows,
        reply: explainReply,
        geometry_error: flowGeometryCombinedError,
        narrow_geometry: explainShots.narrow,
        narrow_geometry_error: flowNarrowGeometryError,
        explanation: explanation && {
          steps: explanation.steps?.length,
          mode: explanation.mode,
          truncated: explanation.output_truncated,
          model: explanation.model,
        },
        screenshots: explainShots,
      },
    })

    // Deep dive from the note question composer.
    const treeBefore = await api(`/api/vibe-study/notes/${encodeURIComponent(fresh.task_id)}/tree`)
    await page.getByRole('tab', { name: 'Deep dive' }).click()
    const deepQuestion =
      args['deep-question'] ||
      (flowNoteLanguage === 'zh'
        ? '解释这篇笔记的主线，并把其中两个概念联系起来。'
        : 'Explain the main idea of this note and connect two of its concepts.')
    const deepCapture = attachTurnCapture(page)
    const deepStarted = Date.now()
    const deepInput = page.getByRole('textbox', { name: 'Ask about this note' }).last()
    await deepInput.fill(deepQuestion)
    await deepInput.press('Enter')
    const deepRunningBefore = await waitForStopControl(page, 60_000)
    const deepRefresh = await refreshAndResume({
      page,
      capture: deepCapture,
      flowDir,
      prefix: 'deep-dive',
      action: 'deep-dive',
      waitResumed: () =>
        waitForResumedBranch(page, {
          taskId: fresh.task_id,
          deepNode: null,
          beforeNodes: new Set((treeBefore.data?.nodes || []).map((node) => node.id)),
        }),
    })
    deepRefresh.running_before = deepRunningBefore
    if (!deepRunningBefore) deepRefresh.resumed = false
    const deepRefreshError = deepRefresh.resumed
      ? null
      : `Refresh did not resume the deep dive: ${JSON.stringify(deepRefresh)}`
    let deepError = null
    let deepFinished = false
    let deepAttempts = 0
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      deepAttempts = attempt
      deepError = null
      deepFinished = false
      const deepDeadline = Date.now() + timeoutMs
      while (Date.now() < deepDeadline) {
        const stop = await page.getByRole('button', { name: 'Stop' }).count()
        if (!stop) {
          const tree = await api(`/api/vibe-study/notes/${encodeURIComponent(fresh.task_id)}/tree`)
          if ((tree.data?.nodes?.length || 0) > (treeBefore.data?.nodes?.length || 0)) {
            deepFinished = true
            break
          }
          const alertLocator = page.locator('[role="alert"]')
          if (await alertLocator.count()) {
            const text = (await alertLocator.first().innerText()).trim()
            if (text) {
              deepError = text
              deepFinished = true
              break
            }
          }
        }
        await page.waitForTimeout(500)
      }
      if (!deepFinished && !deepError) deepError = 'Timed out waiting for the deep dive reply.'
      if (!deepError || !isRetryableBranchError(deepError) || attempt === 3) break
      const retry = page.getByRole('button', { name: 'Try again' })
      if (!(await retry.count())) break
      await log(`deep dive retryable error (attempt ${attempt}): ${deepError}; clicking Try again`)
      await retry.last().click()
      await page.waitForTimeout(1200)
    }
    await page.waitForTimeout(1000)
    const deepElapsed = Number(((Date.now() - deepStarted) / 1000).toFixed(1))
    await deepCapture.settle()
    const deepStreams = deepCapture.summary()
    const deepReply = deepCapture.lastText()
    const deepRejected = deepReply ? parseBranch(deepReply).diagramIssue : null
    const treeDeep = await api(`/api/vibe-study/notes/${encodeURIComponent(fresh.task_id)}/tree`)
    const beforeIds = new Set((treeBefore.data?.nodes || []).map((node) => node.id))
    const deepNode = (treeDeep.data?.nodes || []).find((node) => !beforeIds.has(node.id)) ?? null
    const deepMissing = deepNode ? null : 'No deep dive reply was saved.'
    const deepLanguageError = deepNode ? textLanguageIssue(replyLanguageText(deepNode), flowNoteLanguage) : null
    const deepSavedDiagramError = savedDiagramIssue(deepNode?.diagram)
    const deepCounts = diagramCounts(deepNode?.diagram?.svg)
    let deepGeometry = null
    let deepGeometryError = null
    let deepDiagramFile = null
    let deepDiagramError = null
    if (!deepError && deepNode?.diagram) {
      const deepDiagram = page
        .locator(`article[data-question-id="${deepNode.id}"] section:not([data-question-id]) [data-testid="vibe-diagram"]`)
        .first()
      const checked = await captureDiagramElement(
        deepDiagram,
        page,
        path.join(flowDir, '04-deep-dive-diagram.png'),
        'the deep dive diagram',
        { timeout: 5_000, nullIfMissing: true },
      )
      if (!checked) {
        deepDiagramError = 'The saved deep dive reply has a diagram, but the page does not show it.'
      } else {
        deepDiagramFile = '04-deep-dive-diagram.png'
        deepGeometry = { page: 1, ...checked }
        deepGeometryError = geometryIssue([deepGeometry])
      }
    }
    const deepStepError =
      deepError ||
      deepMissing ||
      deepRejected ||
      deepSavedDiagramError ||
      deepLanguageError ||
      deepDiagramError ||
      deepGeometryError ||
      deepRefreshError
    await page.screenshot({ path: path.join(flowDir, '04-deep-dive.png'), fullPage: true })
    steps.push({
      step: 'vibe-deep-dive',
      status: deepStepError ? 'failed' : 'ok',
      elapsed_s: deepElapsed,
      detail: {
        error: deepStepError,
        attempts: deepAttempts,
        refresh: deepRefresh,
        refresh_error: deepRefreshError,
        streams: deepStreams,
        nodes: treeDeep.data?.nodes?.length ?? null,
        language: flowNoteLanguage,
        language_error: deepLanguageError,
        diagram_alt: deepNode?.diagram?.alt ?? null,
        diagram_rejected: deepRejected,
        saved_diagram_error: deepSavedDiagramError,
        boxes: deepCounts.boxes,
        arrows: deepCounts.arrows,
        reply: deepReply,
        diagram_screenshot: deepDiagramFile,
        geometry: deepGeometry,
        diagram_error: deepDiagramError || deepGeometryError,
      },
    })

    // Follow-up on the root card.
    const followCallsBefore = deepCapture.turns.length
    const card = deepNode
      ? page.locator(`article[data-question-id="${deepNode.id}"]`)
      : page.locator('article').first()
    const followInput = card.getByRole('textbox', { name: 'Follow up' })
    const followUpsBefore = new Set((deepNode?.follow_ups || []).map((turn) => turn.id))
    const followStarted = Date.now()
    await followInput.fill(
      args['follow-up'] ||
        (flowNoteLanguage === 'zh'
          ? '给这个关系举一个具体例子。'
          : 'Give a concrete example of that relationship.'),
    )
    await followInput.press('Enter')
    const followRunningBefore = await waitForStopControl(page, 60_000)
    const followRefresh = await refreshAndResume({
      page,
      capture: deepCapture,
      flowDir,
      prefix: 'follow-up',
      action: 'follow-up',
      expectedSubmissions: followCallsBefore + 1,
      waitResumed: () =>
        waitForResumedBranch(page, {
          taskId: fresh.task_id,
          deepNode,
          beforeNodes: new Set(),
          followUpsBefore,
        }),
    })
    followRefresh.running_before = followRunningBefore
    if (!followRunningBefore) followRefresh.resumed = false
    const followRefreshError = followRefresh.resumed
      ? null
      : `Refresh did not resume the follow-up: ${JSON.stringify(followRefresh)}`
    let followError = null
    let followFinished = false
    let followAttempts = 0
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      followAttempts = attempt
      followError = null
      followFinished = false
      const followDeadline = Date.now() + timeoutMs
      while (Date.now() < followDeadline) {
        const stop = await page.getByRole('button', { name: 'Stop' }).count()
        if (!stop) {
          const tree = await api(`/api/vibe-study/notes/${encodeURIComponent(fresh.task_id)}/tree`)
          const node = deepNode
            ? tree.data?.nodes?.find((entry) => entry.id === deepNode.id)
            : tree.data?.nodes?.[0]
          if ((node?.follow_ups?.length || 0) > followUpsBefore.size) {
            followFinished = true
            break
          }
          const alert = page.locator('[role="alert"]')
          if ((await alert.count()) && (await alert.first().innerText()).trim()) {
            followError = (await alert.first().innerText()).trim()
            followFinished = true
            break
          }
        }
        await page.waitForTimeout(500)
      }
      if (!followFinished && !followError) followError = 'Timed out waiting for the follow-up reply.'
      if (!followError || !isRetryableBranchError(followError) || attempt === 3) break
      const retry = page.getByRole('button', { name: 'Try again' })
      if (!(await retry.count())) break
      await log(`follow-up retryable error (attempt ${attempt}): ${followError}; clicking Try again`)
      await retry.last().click()
      await page.waitForTimeout(1200)
    }
    const followElapsed = Number(((Date.now() - followStarted) / 1000).toFixed(1))
    await deepCapture.settle()
    const followSummary = deepCapture.summary(followCallsBefore)
    const followReply = deepCapture.lastText(followCallsBefore)
    const followRejected = followReply ? parseBranch(followReply).diagramIssue : null
    const treeAfterFollow = await api(`/api/vibe-study/notes/${encodeURIComponent(fresh.task_id)}/tree`)
    const followNode = deepNode
      ? treeAfterFollow.data?.nodes?.find((entry) => entry.id === deepNode.id)
      : treeAfterFollow.data?.nodes?.[0]
    const followUp = followNode?.follow_ups?.find((turn) => !followUpsBefore.has(turn.id)) ?? null
    const followMissing = followUp ? null : 'No follow-up reply was saved.'
    const followLanguageError = followUp
      ? textLanguageIssue(replyLanguageText(followUp), flowNoteLanguage)
      : null
    const followSavedDiagramError = savedDiagramIssue(followUp?.diagram)
    const followCounts = diagramCounts(followUp?.diagram?.svg)
    let followGeometry = null
    let followGeometryError = null
    let followDiagramFile = null
    let followDiagramError = null
    if (!followError && deepNode && followUp?.diagram) {
      const followDiagram = page
        .locator(
          `article[data-question-id="${deepNode.id}"] section[data-question-id="${deepNode.id}-${followUp.id}"] [data-testid="vibe-diagram"]`,
        )
        .first()
      const checked = await captureDiagramElement(
        followDiagram,
        page,
        path.join(flowDir, '05-follow-up-diagram.png'),
        'the follow-up diagram',
        { timeout: 5_000, nullIfMissing: true },
      )
      if (!checked) {
        followDiagramError = 'The saved follow-up reply has a diagram, but the page does not show it.'
      } else {
        followDiagramFile = '05-follow-up-diagram.png'
        followGeometry = { page: 1, ...checked }
        followGeometryError = geometryIssue([followGeometry])
      }
    }
    const followStepError =
      followError ||
      followMissing ||
      followRejected ||
      followSavedDiagramError ||
      followLanguageError ||
      followDiagramError ||
      followGeometryError ||
      followRefreshError
    await page.screenshot({ path: path.join(flowDir, '05-follow-up.png'), fullPage: true })
    steps.push({
      step: 'vibe-follow-up',
      status: followStepError ? 'failed' : 'ok',
      elapsed_s: followElapsed,
      detail: {
        error: followStepError,
        attempts: followAttempts,
        refresh: followRefresh,
        refresh_error: followRefreshError,
        streams: {
          ...followSummary,
          total_streams: deepCapture.turns.length,
          total_summary: deepCapture.summary().turns,
        },
        language: flowNoteLanguage,
        language_error: followLanguageError,
        diagram_alt: followUp?.diagram?.alt ?? parseBranch(followReply).diagram?.alt ?? null,
        diagram_rejected: followRejected,
        saved_diagram_error: followSavedDiagramError,
        boxes: followCounts.boxes,
        arrows: followCounts.arrows,
        reply: followReply,
        diagram_screenshot: followDiagramFile,
        geometry: followGeometry,
        diagram_error: followDiagramError || followGeometryError,
      },
    })

    // Retell the explanation from the Explain tab.
    const retellInput = (explanation?.summary || 'The note explains its central idea and how its concepts connect.').slice(0, 1500)
    const retellText = page.getByRole('textbox', { name: 'Your retelling' })
    let retellReady = false
    for (let attempt = 0; attempt < 8 && !retellReady; attempt += 1) {
      try {
        if (!(await retellText.isVisible().catch(() => false))) {
          await page.getByRole('tab', { name: 'Explain' }).click({ timeout: 10_000 })
          await page.getByRole('button', { name: 'Retell' }).first().click({ timeout: 10_000 })
        }
        await retellText.waitFor({ state: 'visible', timeout: 10_000 })
        await retellText.fill(retellInput, { timeout: 10_000 })
        if ((await retellText.inputValue()) === retellInput) retellReady = true
      } catch {
        await page.waitForTimeout(600)
      }
    }
    if (!retellReady) throw new Error('Could not fill the retelling box after the panel settled')
    const retellCapture = attachTurnCapture(page)
    const retellStarted = Date.now()
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await page.getByRole('button', { name: 'Check my retelling' }).click({ timeout: 10_000 })
        break
      } catch {
        await page.waitForTimeout(600)
        if (!(await retellText.isVisible().catch(() => false))) {
          await page.getByRole('tab', { name: 'Explain' }).click({ timeout: 10_000 })
          await page.getByRole('button', { name: 'Retell' }).first().click({ timeout: 10_000 })
          await retellText.waitFor({ state: 'visible', timeout: 10_000 })
          await retellText.fill(retellInput, { timeout: 10_000 })
        }
      }
    }
    const retellRunningBefore = await waitForControl(page, 'button', 'Checking...', 60_000)
    const retellRefresh = await refreshAndResume({
      page,
      capture: retellCapture,
      flowDir,
      prefix: 'retell',
      action: 'retell',
      waitResumed: () => waitForResumedRetell(page, { expectedText: retellInput }),
    })
    retellRefresh.running_before = retellRunningBefore
    if (!retellRunningBefore) retellRefresh.resumed = false
    const retellRefreshError = retellRefresh.resumed
      ? null
      : `Refresh did not resume the retelling check: ${JSON.stringify(retellRefresh)}`
    let retellOutcome = null
    let retellAttempts = 0
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      retellAttempts = attempt
      if (attempt > 1) {
        await page.waitForTimeout(1200)
        try {
          await page.getByRole('button', { name: 'Check my retelling' }).click({ timeout: 10_000 })
        } catch {
          break
        }
        await page.waitForTimeout(1200)
      }
      retellOutcome = null
      const retellDeadline = Date.now() + timeoutMs
      while (Date.now() < retellDeadline) {
        if (await page.getByText('You got the idea.').count()) {
          retellOutcome = 'correct'
          break
        }
        if (await page.getByText('Not quite yet.').count()) {
          retellOutcome = 'incorrect'
          break
        }
        const alert = page.locator('[role="alert"]')
        if ((await alert.count()) && (await alert.first().innerText()).trim()) {
          retellOutcome = 'error: ' + (await alert.first().innerText()).trim()
          break
        }
        await page.waitForTimeout(500)
      }
      if (!retellOutcome) retellOutcome = 'error: Timed out waiting for the retelling check.'
      if (!retellOutcome.startsWith('error:') || !isRetryableBranchError(retellOutcome) || attempt === 3) break
      await log(`retelling check retryable error (attempt ${attempt}): ${retellOutcome}; retrying`)
    }
    const retellElapsed = Number(((Date.now() - retellStarted) / 1000).toFixed(1))
    await retellCapture.settle()
    const retellStreams = retellCapture.summary()
    const retells = await api(`/api/vibe-study/notes/${encodeURIComponent(fresh.task_id)}/retell`)
    await page.screenshot({ path: path.join(flowDir, '06-retell.png'), fullPage: true })
    const retellOutcomeError = retellOutcome.startsWith('error:') ? retellOutcome : null
    const retellStepError = retellOutcomeError || retellRefreshError
    steps.push({
      step: 'vibe-retell',
      status: retellOutcome === 'correct' || retellOutcome === 'incorrect'
        ? retellStepError ? 'failed' : 'ok'
        : 'failed',
      elapsed_s: retellElapsed,
      detail: {
        outcome: retellOutcome,
        attempts: retellAttempts,
        refresh: retellRefresh,
        refresh_error: retellRefreshError,
        streams: retellStreams,
        saved_entries: retells.data?.entries?.length ?? null,
        error: retellStepError,
      },
    })
    const report = flowReport({ baseUrl, pdf: args.pdf, note: generated, steps })
    await writeFile(path.join(flowDir, 'flow.json'), JSON.stringify(report, null, 2))
    console.log('\n' + steps.map((item) => `${item.status === 'ok' ? 'PASS' : 'FAIL'} ${item.step} ${item.elapsed_s}s${item.detail?.error ? ' ' + item.detail.error : ''}`).join('\n'))
    if (steps.some((item) => item.status !== 'ok')) process.exitCode = 1
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : String(failure)
    await log(`flow failed: ${message}`)
    if (page) await page.screenshot({ path: path.join(flowDir, 'flow-error.png'), fullPage: true }).catch(() => undefined)
    steps.push({ step: 'flow-error', status: 'failed', detail: { error: message } })
    const report = flowReport({
      baseUrl,
      pdf: args.pdf,
      note: generated,
      resumedNote: fresh?.task_id,
      steps,
      error: message,
    })
    await writeFile(path.join(flowDir, 'flow.json'), JSON.stringify(report, null, 2))
    console.log(`\nFAIL flow ${message}`)
    process.exitCode = 1
  } finally {
    await context?.close().catch(() => undefined)
  }
}

const browsers = createBrowserHolder(await chromium.launch())
try {
  if (mode === 'flow') await runFlow(await browsers.ensure())
  else await runMatrix(browsers)
} finally {
  await browsers.close()
}
