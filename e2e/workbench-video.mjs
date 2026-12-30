import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { expect, stableBox } from './workbench-wait.mjs'

const videoFile = 'sample-video-5s.webm'
const videoBytes = readFileSync(fileURLToPath(new URL('../backend/tests/fixtures/' + videoFile, import.meta.url)))
const frameBytes = readFileSync(
  fileURLToPath(new URL('../backend/tests/fixtures/sample-video-frame-00-02.jpg', import.meta.url)),
)
const pdfBytes = readFileSync(
  fileURLToPath(new URL('../backend/tests/fixtures/sample-slides.pdf', import.meta.url)),
)
const GATE_FIRST_BYTES = 65536

function byteResponse(buffer, request, contentType) {
  const method = request.method()
  const headers = { 'Accept-Ranges': 'bytes', 'Content-Type': contentType }
  const range = request.headers()['range']
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range)
    if (!match) {
      return { status: 416, headers: { ...headers, 'Content-Range': 'bytes */' + buffer.length } }
    }
    const start = Number(match[1])
    const end = match[2] ? Math.min(Number(match[2]), buffer.length - 1) : buffer.length - 1
    if (start >= buffer.length || end < start) {
      return { status: 416, headers: { ...headers, 'Content-Range': 'bytes */' + buffer.length } }
    }
    return {
      status: 206,
      headers: {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${buffer.length}`,
        'Content-Length': String(end - start + 1),
      },
      body: method === 'HEAD' ? undefined : buffer.subarray(start, end + 1),
    }
  }
  return {
    status: 200,
    headers: { ...headers, 'Content-Length': String(buffer.length) },
    body: method === 'HEAD' ? undefined : buffer,
  }
}

async function retryAttempt(page) {
  return page.evaluate(() => {
    const video = document.querySelector('[data-testid="video-player"]')
    const value = video ? new URL(video.src).searchParams.get('retry') : null
    return value ? Number(value) : 0
  })
}

async function currentTimeNear(page, target, tolerance = 1.5) {
  await page.waitForFunction(
    ({ target, tolerance }) => {
      const video = document.querySelector('[data-testid="video-player"]')
      return video && video.readyState >= 1 && Math.abs(video.currentTime - target) <= tolerance
    },
    { target, tolerance },
  )
}

/** What the player is doing now; `playedTo` is how far it has really played, however late it is read. */
function playback(page) {
  return page.evaluate(() => {
    const video = document.querySelector('[data-testid="video-player"]')
    if (!video) return {}
    const { played, paused, currentTime } = video
    const retry = Number(new URL(video.src).searchParams.get('retry'))
    return { retry, paused, currentTime, playedTo: played.length ? played.end(played.length - 1) : 0 }
  })
}

/**
 * Object-storage fixture: the API answers 302 to a signed object URL served by a local HTTP server.
 * Streams keyed by retry can expire to return 403 and a gated stream serves only the first bytes, holding the
 * remaining range request so a seek after expiry exercises the player's refresh path.
 */
function createObjectServer() {
  let issuedTokens = 0
  let expiredAll = false
  const streams = new Map()
  const tokens = new Map()

  function reject(response) {
    if (response.writableEnded || response.destroyed) return
    response.writeHead(403, { 'Content-Type': 'text/plain' })
    response.end('Forbidden')
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    if (url.pathname !== '/video') {
      response.statusCode = 404
      response.end()
      return
    }
    const token = Number(url.searchParams.get('token'))
    const stream = tokens.get(token)
    if (!stream || expiredAll || stream.expired) {
      reject(response)
      return
    }
    const headers = { 'Accept-Ranges': 'bytes', 'Content-Type': 'video/webm' }
    const range = request.headers.range
    let start = 0
    let end = videoBytes.length - 1
    let status = 200
    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range)
      if (!match) {
        response.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + videoBytes.length })
        response.end()
        return
      }
      start = Number(match[1])
      end = match[2] ? Math.min(Number(match[2]), videoBytes.length - 1) : videoBytes.length - 1
      if (start >= videoBytes.length || end < start) {
        response.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + videoBytes.length })
        response.end()
        return
      }
      status = 206
    }
    if (stream.gated) {
      if (start > 0) {
        stream.held.push(response)
        response.on('close', () => {
          if (stream.held.includes(response)) stream.held.splice(stream.held.indexOf(response), 1)
        })
        return
      }
      end = Math.min(end, start + GATE_FIRST_BYTES - 1)
    }
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${videoBytes.length}`
    headers['Content-Length'] = String(end - start + 1)
    response.writeHead(status, headers)
    response.end(request.method === 'HEAD' ? undefined : videoBytes.subarray(start, end + 1))
  })

  return {
    server,
    nextToken(attempt) {
      if (!streams.has(attempt)) streams.set(attempt, { gated: false, expired: false, held: [] })
      tokens.set(++issuedTokens, streams.get(attempt))
      return issuedTokens
    },
    gate(...attempts) {
      for (const attempt of attempts) streams.set(attempt, { gated: true, expired: false, held: [] })
    },
    expire(attempt) {
      const stream = streams.get(attempt)
      stream.expired = true
      stream.held.splice(0).forEach(reject)
    },
    expireAll() {
      expiredAll = true
      for (const stream of streams.values()) stream.held.splice(0).forEach(reject)
    },
    held: (attempt) => streams.get(attempt)?.held.length ?? 0,
  }
}

export default async function video({ page, context, api, open, reload, note, checkpoint }) {
  note.content = [
    `# ${note.title}`,
    'A lecture recording with timestamped video references.',
    '## Key moment',
    'The worked example starts at <span data-video-citation="" data-time="3" data-label="00:03" data-video="sample-video-5s.webm"></span> in the recording.',
    '![Frame at 00:02](frames/frame_00_02.jpg)',
    '## Notes',
    'The frame screenshot above links back to its moment in the video.',
  ].join('\n\n')

  const task = '/api/html_notes/task/' + note.taskId
  const objects = createObjectServer()
  objects.server.listen(0, '127.0.0.1')
  await once(objects.server, 'listening')
  const objectOrigin = `http://127.0.0.1:${objects.server.address().port}`
  context.once('close', () => objects.server.close())
  let hasPdf = false
  api(({ method, path, request, url }) => {
    if (method === 'GET' && path === task + '/video-manifest') {
      return {
        json: {
          videos: [
            {
              file_name: videoFile,
              content_type: 'video/webm',
              size: videoBytes.length,
              modified_at: 1735689600,
            },
          ],
        },
      }
    }
    if (path === task + '/video/' + videoFile) {
      const token = objects.nextToken(url.searchParams.get('retry') ?? '0')
      return {
        status: 302,
        headers: { Location: `${objectOrigin}/video?token=${token}`, 'Cache-Control': 'private, no-store' },
        body: '',
      }
    }
    if (method === 'GET' && /^\/api\/html_notes\/task\/[^/]+\/file\/frames\/frame_\d+_\d+\.jpg$/.test(path)) {
      return { contentType: 'image/jpeg', body: frameBytes }
    }
    if (method === 'GET' && path === task + '/pdf-manifest') {
      return {
        json: hasPdf
          ? { hashA: { original_name: 'lecture.pdf', hash_name: 'placeholder.pdf', pages: 1 } }
          : {},
      }
    }
    if (path === task + '/file/placeholder.pdf') return byteResponse(pdfBytes, request, 'application/pdf')
  })

  await open(page, 'notes')
  const videoIcon = page.locator('[data-panel-icon="video"]')
  await page.waitForFunction(() => {
    const icon = document.querySelector('[data-panel-icon="video"]')
    return icon && !icon.disabled && icon.getAttribute('aria-disabled') !== 'true'
  })
  assert.equal(await page.getByTestId('video-player').count(), 0, 'Video stays closed until a citation opens it')

  const playbackAt = page.getByRole('button', { name: 'Jump to 00:03 in video' })
  await playbackAt.waitFor()
  await checkpoint('video-before-citation')
  await playbackAt.click()
  await page.mouse.move(1000, 850)

  const player = page.getByTestId('video-player')
  await player.waitFor()
  await currentTimeNear(page, 3)
  let storedTime = 0
  await expect
    .poll(
      async () => (storedTime = Number(await page.evaluate(() => new URLSearchParams(location.search).get('t')))),
      'URL t records the jump offset',
    )
    .toBeGreaterThanOrEqual(3)
  assert.ok(Number.isInteger(storedTime) && storedTime <= 5, 'URL t records the jump offset: ' + storedTime)
  await checkpoint('video-after-citation')
  await checkpoint('video-panel-alone')

  await reload(page)
  await player.waitFor()
  await currentTimeNear(page, storedTime)
  await checkpoint('video-restored')

  const frameCitation = page.getByRole('button', { name: 'Jump to 00:02 in video' })
  await frameCitation.waitFor()
  await frameCitation.click()
  await currentTimeNear(page, 2)

  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await page.waitForFunction(() => document.documentElement.classList.contains('dark'))
  await checkpoint('video-dark')
  await page.getByRole('button', { name: 'Dark', exact: true }).click()
  await page.waitForFunction(() => !document.documentElement.classList.contains('dark'))

  hasPdf = true
  await reload(page)
  const left = page.locator('[data-slot="left"]')
  // The saved layout keeps Video open from the reading position; PDF opens from its icon.
  const pdfIcon = page.locator('[data-panel-icon="pdf"]')
  await page.waitForFunction(() => {
    const icon = document.querySelector('[data-panel-icon="pdf"]')
    return icon && !icon.disabled && icon.getAttribute('aria-disabled') !== 'true'
  })
  await pdfIcon.click()
  await left.locator('[data-panel="pdf"] canvas').first().waitFor({ timeout: 30_000 })
  await videoIcon.click({ modifiers: ['Shift'] })
  const pdfPanel = left.locator('[data-panel="pdf"]')
  const videoPanel = left.locator('[data-panel="video"]')
  await videoPanel.getByTestId('video-player').waitFor()
  const pdfBox = await stableBox(pdfPanel)
  const videoBox = await stableBox(videoPanel)
  assert.ok(pdfBox && videoBox, 'Both split panels have a box')
  assert.ok(pdfBox.y + pdfBox.height <= videoBox.y + 1, 'PDF sits above Video in the left slot')
  assert.ok(Math.abs(pdfBox.x - videoBox.x) < 2, 'PDF and Video share the left slot column')

  const splitCitation = page.getByRole('button', { name: 'Jump to 00:03 in video' })
  await splitCitation.click()
  await page.mouse.move(1150, 850)
  await currentTimeNear(page, 3)
  await page.waitForTimeout(300)
  await checkpoint('pdf-video-split')

  await page.evaluate(() => localStorage.removeItem('skiplec.workbench.layout'))
  objects.gate('0', '1')
  await open(page)
  assert.equal(await page.getByTestId('video-player').count(), 0, 'Video is closed after resetting the layout')
  await page.getByRole('button', { name: 'Jump to 00:03 in video' }).click()
  const recoveryPlayer = page.getByTestId('video-player')
  await recoveryPlayer.waitFor()
  // A gated stream holds the data past its first bytes, so the player waits at the position it was sent to.
  await expect
    .poll(() => playback(page), 'Gated stream starts at 3s')
    .toMatchObject({ retry: 0, paused: false, currentTime: expect.closeTo(3, 0) })
  await expect.poll(() => objects.held('0'), 'Fixture received the gated range request').toBeGreaterThan(0)

  await page.evaluate(() => {
    const video = document.querySelector('[data-testid="video-player"]')
    if (video) video.currentTime = 2
  })
  objects.expire('0')
  await expect.poll(() => retryAttempt(page), 'First expired stream reloads with retry=1').toBe(1)
  await expect
    .poll(() => playback(page), 'First expired stream resumes at 2s')
    .toMatchObject({ retry: 1, paused: false, currentTime: expect.closeTo(2, 0) })
  assert.equal(await page.getByRole('alert').count(), 0, 'First expired stream shows no error')
  await expect.poll(() => objects.held('1'), 'Fixture received the gated range request for retry=1').toBeGreaterThan(0)

  await page.evaluate(() => {
    const video = document.querySelector('[data-testid="video-player"]')
    if (video) video.currentTime = 1.5
  })
  objects.expire('1')
  await expect.poll(() => retryAttempt(page), 'Second expired stream reloads with a fresh retry nonce')
    .toBeGreaterThan(1)
  await expect
    .poll(async () => (await playback(page)).playedTo, 'Second expired stream resumes playing past 2.6s')
    .toBeGreaterThan(2.6)
  assert.equal(await page.getByRole('alert').count(), 0, 'Second recovered expired stream shows no error')

  objects.expireAll()
  await page.evaluate(() => localStorage.removeItem('skiplec.workbench.layout'))
  await open(page)
  if ((await page.getByRole('alert').count()) === 0) {
    await page.getByRole('button', { name: 'Jump to 00:03 in video' }).click()
  }
  await page.getByRole('alert').waitFor({ timeout: 15_000 })
  assert.equal(await page.getByTestId('video-player').count(), 0, 'Persistent 403 removes the frozen player')
  assert.match(
    await page.getByRole('alert').textContent(),
    /Unable to load the video|cannot play this video format/,
    'Persistent 403 shows a playback error prompt',
  )
}
