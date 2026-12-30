import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import process from 'node:process'
import { chatTurns, turnPath } from './workbench-chat-turns.mjs'
import { applyNoteSave } from './workbench-fixture.mjs'
import { expect } from './workbench-wait.mjs'

const RESUMING_DETAIL = 'Database is resuming'
const RESUMING_HEADERS = { 'Retry-After': '1' }
const answer = 'The database resumed and the reply arrived once.'
const question = 'What happened while the database was resuming?'

function resumingResponse(headers = RESUMING_HEADERS) {
  return {
    status: 503,
    headers,
    json: { detail: RESUMING_DETAIL },
  }
}

const button = (root, name) => root.getByRole('button', { name, exact: true })
const isTurnRequest = (response) =>
  response.request().method() === 'POST' && turnPath.test(new URL(response.url()).pathname)

function deferred() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function withTimeout(promise, ms, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for ' + label)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Put the caret after the last character of the note's last paragraph, `text`, where the next typing goes. */
async function moveToNoteEnd(page, editor, text) {
  const paragraph = editor.getByText(text, { exact: true })
  await paragraph.click()
  // macOS has no caret command for Control+End; Command+Down is its equivalent.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End')
  const textAfterCaret = () =>
    paragraph.evaluate((element) => {
      const { focusNode, focusOffset, isCollapsed } = window.getSelection()
      if (!isCollapsed || !element.contains(focusNode)) return null
      const rest = document.createRange()
      rest.selectNodeContents(element)
      rest.setStart(focusNode, focusOffset)
      return rest.toString()
    })
  await expect.poll(textAfterCaret, 'the caret is at the end of the note').toBe('')
}

export default async function databaseResume({ page, open, api, note, checkpoint }) {
  const initialParagraph = 'Edited while the database resumes.'
  const typed = ' Added after resuming.'
  note.content = `# ${note.title}\n\n${initialParagraph}`
  const putBodies = []
  let saveResumesRemaining = 2
  let saveResumeHeaders = RESUMING_HEADERS
  const attempts = []
  let cancel = false
  let shareRequests = 0
  let inflight = null
  const sharedNote = {
    share_id: 'share-smoke',
    title: 'Shared Smoke Note',
    note_type: 'markdown',
    content: '# Shared Smoke Note\n\nThis shared body appears after the database resumes.\n\n' + 'Filler paragraph.\n\n'.repeat(60) + 'End of the shared note.',
    expires_at: null,
    owner_display_name: 'Share Owner',
  }
  const savedSharedBody = 'This shared body appears after the database resumes.'

  api(({ method, path, request }) => {
    if (method === 'PUT' && path === `/api/html_notes/task/${note.taskId}/note`) {
      const body = request.postDataJSON()
      putBodies.push(body)
      if (inflight) {
        if (inflight.attempts === 0) {
          inflight.attempts += 1
          return resumingResponse()
        }
        if (!inflight.retry) {
          const release = deferred()
          inflight.retry = { body, release }
          inflight.retryArrived.resolve()
          return release.promise
        }
        if (!inflight.close) {
          const release = deferred()
          inflight.close = { body, release }
          inflight.closeArrived.resolve()
          return release.promise
        }
        return
      }
      if (saveResumesRemaining > 0) {
        saveResumesRemaining -= 1
        return resumingResponse(saveResumeHeaders)
      }
    }
    if (inflight && method === 'GET' && path === `/api/html_notes/task/${note.taskId}/content`) {
      return inflight.contentGate.promise.then(() => ({
        json: {
          task_id: note.taskId,
          format: 'markdown',
          content: note.content,
          version: note.version,
          updated_at: null,
          chaptered: note.chaptered ?? false,
          outline_fallback: note.outline_fallback ?? null,
        },
      }))
    }
  })

  api(({ method, path, request }) => {
    if (method === 'POST' && turnPath.test(path)) {
      attempts.push({ path, body: request.postDataJSON(), time: Date.now() })
      if (attempts.length <= 2) return resumingResponse()
    }
  })
  const { starts, submissions } = chatTurns(api, (turn) => {
    if (!cancel) turn.reply(answer)
  })

  function checkAttempts() {
    assert.equal(attempts.length, 3)
    const [{ path, body }] = attempts
    assert.equal(body.user_message.content, question)
    for (const [i, retry] of attempts.slice(1).entries()) {
      assert.equal(retry.path, path)
      assert.deepEqual(retry.body, body)
      assert.ok(retry.time - attempts[i].time >= Number(RESUMING_HEADERS['Retry-After']) * 1000, 'Chat waits for Retry-After before resubmitting')
    }
    assert.equal(starts.get(body.turn_id), 1)
    assert.equal(submissions.filter((s) => s.turn_id === body.turn_id).length, 1)
  }

  api(({ method, path }) => {
    if (method === 'GET' && path === '/api/tokens/usage-summary') {
      return {
        json: {
          days: 30, total_count: 0, total_tokens: 0, total_cost: 0,
          by_day: [], by_purpose: [], by_model: [], by_plugin: [], by_provider: [], by_capability: [],
        },
      }
    }
    if (method === 'GET' && path === '/api/html_notes/shared/share-smoke') {
      shareRequests += 1
      return shareRequests <= 2 ? resumingResponse() : { json: sharedNote }
    }
  })

  await open(page)
  await page.evaluate(() => {
    window.__databaseResumeSaveFailures = 0
    const record = () => {
      if ((document.body?.innerText ?? '').includes('Save failed')) window.__databaseResumeSaveFailures += 1
    }
    record()
    const observer = new MutationObserver(record)
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    window.__databaseResumeSaveObserver = observer
  })

  const editor = page.locator('.tiptap')
  await moveToNoteEnd(page, editor, initialParagraph)
  const firstSave = page.waitForResponse(
    (response) => response.request().method() === 'PUT' && new URL(response.url()).pathname.endsWith('/note'),
  )
  await page.keyboard.type(typed)
  assert.equal((await firstSave).status(), 503)
  await checkpoint('database-resume-save-retrying')
  await page.locator('button[aria-description^="Saved ·"]').waitFor()
  await editor.getByText(initialParagraph + typed, { exact: true }).waitFor()
  await checkpoint('database-resume-save-saved')

  assert.equal(putBodies.length, 3)
  assert.deepEqual(putBodies[1], putBodies[0])
  assert.deepEqual(putBodies[2], putBodies[0])
  assert.equal(note.writes.length, 1)
  assert.equal(note.writes[0].status, 200)
  assert.ok(note.content.includes(initialParagraph + typed))
  const saveFailures = await page.evaluate(() => {
    window.__databaseResumeSaveObserver?.disconnect()
    return window.__databaseResumeSaveFailures
  })
  assert.equal(saveFailures, 0)
  assert.equal(await page.getByText('Save failed', { exact: true }).count(), 0)

  saveResumesRemaining = 1
  // A wait longer than the typing below: the close request, not the retry, carries the latest text.
  saveResumeHeaders = { 'Retry-After': '10' }
  const reloadEdit = ' Edited before reload.'
  const reloadTyped = ' Added while resuming.'
  const secondSave = page.waitForResponse(
    (response) => response.request().method() === 'PUT' && new URL(response.url()).pathname.endsWith('/note'),
  )
  await moveToNoteEnd(page, editor, initialParagraph + typed)
  await page.keyboard.type(reloadEdit)
  assert.equal((await secondSave).status(), 503)
  await page.keyboard.type(reloadTyped)
  // Playwright can drop an intercepted keepalive request during navigation, so its reply comes before the reload.
  const closeSave = page.waitForResponse((response) => response.request().method() === 'PUT' && response.url().endsWith('/note'))
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
  assert.equal((await closeSave).status(), 200)
  await page.reload()
  await editor.getByText(initialParagraph + typed + reloadEdit + reloadTyped, { exact: true }).waitFor()
  const reloadedText = initialParagraph + typed + reloadEdit + reloadTyped
  assert.equal(note.writes.length, 2)
  const resumedWrite = note.writes.at(-1)
  assert.equal(resumedWrite.version, 2)
  assert.equal(resumedWrite.status, 200)
  assert.ok(resumedWrite.content.includes(reloadedText))
  assert.ok(note.content.includes(reloadedText))
  assert.equal(putBodies.length, 5)
  assert.equal(putBodies[3].version, 2)
  assert.equal(putBodies[4].version, 2)
  assert.ok(putBodies[4].content.includes(reloadedText))
  await checkpoint('database-resume-save-reloaded')

  // A retry is held in flight when the page closes: the close request names it, and the newest text survives.
  inflight = {
    attempts: 0,
    retry: null,
    close: null,
    retryArrived: deferred(),
    closeArrived: deferred(),
    contentGate: deferred(),
  }
  const baseText = ' Held retry.'
  const extraText = ' Typed before closing.'
  const writesBefore = note.writes.length
  const versionBefore = note.version
  await moveToNoteEnd(page, editor, reloadedText)
  await page.keyboard.type(baseText)
  await withTimeout(inflight.retryArrived.promise, 15_000, 'the retry request')
  await page.keyboard.type(extraText)
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
  await withTimeout(inflight.closeArrived.promise, 10_000, 'the close request')
  const retryBody = inflight.retry.body
  const closeBody = inflight.close.body
  assert.equal(retryBody.version, versionBefore)
  assert.equal(closeBody.version, versionBefore)
  assert.equal(closeBody.in_flight_sha256, createHash('sha256').update(retryBody.content, 'utf8').digest('hex'))
  assert.ok(retryBody.content.includes(reloadedText + baseText))
  assert.ok(closeBody.content.includes(reloadedText + baseText + extraText))
  const reload = page.reload()
  inflight.retry.release.resolve(applyNoteSave(note, retryBody))
  inflight.close.release.resolve(applyNoteSave(note, closeBody))
  inflight.contentGate.resolve()
  await reload
  const closedText = reloadedText + baseText + extraText
  await editor.getByText(closedText, { exact: true }).waitFor()
  assert.ok(note.content.includes(closedText))
  assert.deepEqual(
    note.writes.slice(writesBefore).map((write) => write.status),
    [200, 200],
  )
  assert.equal(note.version, versionBefore + 2)
  inflight = null
  await checkpoint('database-resume-inflight')

  await open(page, 'chat')
  await page.getByPlaceholder('Ask anything...').waitFor()
  const firstTurn = page.waitForResponse(isTurnRequest)
  await page.getByPlaceholder('Ask anything...').fill(question)
  await button(page, 'Send message').click()
  assert.equal((await firstTurn).status(), 503)
  await checkpoint('database-resume-chat-retrying')
  await page.getByText(answer, { exact: true }).waitFor()
  await button(page, 'Send message').waitFor()
  await checkpoint('database-resume-chat-replied')
  checkAttempts()
  assert.equal(await page.getByText(answer, { exact: true }).count(), 1)
  assert.ok(!(await page.locator('body').innerText()).includes('Proxy error'))

  const firstSharedAttempt = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/html_notes/shared/share-smoke',
  )
  await page.goto('/shared/share-smoke')
  assert.equal((await firstSharedAttempt).status(), 503)
  assert.equal(new URL(page.url()).pathname, '/shared/share-smoke')
  await checkpoint('database-resume-share-waiting')
  await page.getByText(savedSharedBody, { exact: true }).waitFor()
  assert.equal(new URL(page.url()).pathname, '/shared/share-smoke')
  // The document never scrolls, so a shared note longer than the screen needs its own scroll area.
  await page.getByText(savedSharedBody, { exact: true }).hover()
  await page.mouse.wheel(0, 20_000)
  await page.waitForFunction(() => {
    const end = [...document.querySelectorAll('p')].find((p) => p.textContent === 'End of the shared note.')
    const box = end?.getBoundingClientRect()
    return box && box.bottom <= innerHeight
  })
  await checkpoint('database-resume-share-loaded')
  assert.equal(shareRequests, 3)
  // A page reached from a scrolled one inside the app starts at its own top.
  const scrollTop = () => page.evaluate(() => document.querySelector('#root .overflow-y-auto')?.scrollTop)
  assert.ok((await scrollTop()) > 0)
  await page.evaluate(() => {
    history.pushState({}, '', '/tokens')
    dispatchEvent(new PopStateEvent('popstate'))
  })
  await page.getByRole('heading', { name: 'No model calls in the last 30 days' }).waitFor()
  await expect(page.getByRole('heading', { level: 1, name: 'Usage' }), 'Usage title is on screen').toBeInViewport()
  assert.equal(await page.getByRole('main').evaluate((main) => main.scrollTop), 0)

  cancel = true
  attempts.length = 0
  await open(page, 'chat')
  await page.getByText(answer, { exact: true }).waitFor()
  await page.getByPlaceholder('Ask anything...').waitFor()
  const firstCancelledTurn = page.waitForResponse(isTurnRequest)
  await page.getByPlaceholder('Ask anything...').fill(question)
  await button(page, 'Send message').click()
  assert.equal((await firstCancelledTurn).status(), 503)
  const stop = button(page, 'Stop generating')
  await stop.waitFor()
  await checkpoint('database-resume-chat-cancelling')
  // Stopping a pending submission aborts it locally and checks the server for the turn behind it.
  const stopPath = '/api/agent/turns/' + attempts[0].body.turn_id + '/stop'
  const stopped = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === stopPath)
  await stop.click()
  const stoppedResponse = await stopped
  assert.equal(stoppedResponse.status(), 404)
  assert.deepEqual(await stoppedResponse.json(), { detail: 'Turn not found' })
  await page.getByText('Stopped', { exact: true }).waitFor()
  await button(page, 'Send message').waitFor()
  await checkpoint('database-resume-chat-stopped')
  await expect(page.getByText(question, { exact: true }), 'The stopped question stays on screen').toHaveCount(2)
  // Wait past Retry-After so an automatic resubmission would have happened by now.
  const quietUntil = attempts[0].time + Number(RESUMING_HEADERS['Retry-After']) * 1000 + 1500
  const quietRemaining = quietUntil - Date.now()
  if (quietRemaining > 0) await page.waitForTimeout(quietRemaining)
  assert.equal(attempts.length, 1, 'Stopping ends the pending submission')
  assert.equal(starts.size, 1, 'The stopped submission starts no turn')
  cancel = false
  const retriedTurn = page.waitForResponse(isTurnRequest)
  await button(page, 'Retry').click()
  assert.equal((await retriedTurn).status(), 503)
  await expect(page.getByText(answer, { exact: true }), 'The retried turn shows its answer').toHaveCount(2)
  await button(page, 'Send message').waitFor()
  await expect(page.getByText('Stopped', { exact: true }), 'The answer replaces the stopped reply').toHaveCount(0)
  await expect(page.getByText(question, { exact: true }), 'The question appears once more').toHaveCount(2)
  checkAttempts()
  assert.equal(starts.size, 2)
}
