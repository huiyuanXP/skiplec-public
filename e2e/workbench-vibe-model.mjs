import assert from 'node:assert/strict'

export const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

/** The events of a reply that is `text` from start to end. */
export const reply = (text) => [
  { type: 'start' },
  { type: 'text_start', contentIndex: 0 },
  { type: 'text_delta', contentIndex: 0, delta: text },
  { type: 'text_end', contentIndex: 0 },
  { type: 'done', reason: 'stop', usage },
]

/**
 * A model whose replies the scenario releases piece by piece: a routed response could only arrive whole.
 * Every document load starts with no requests; `turn` counts from 0.
 */
export async function installVibeModel(page) {
  await page.addInitScript(() => {
    const passThrough = window.fetch.bind(window)
    const turns = []
    const encoder = new TextEncoder()
    window.__vibeModel = {
      requests: () => turns.length,
      body: (turn) => turns[turn].body,
      aborted: (turn) => turns[turn].signal.aborted,
      send(turn, events, end) {
        const { controller } = turns[turn]
        for (const event of events) controller.enqueue(encoder.encode('data: ' + JSON.stringify(event) + '\n\n'))
        if (end) controller.close()
      },
    }
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : (input.url ?? String(input))
      if (!url.endsWith('/api/chat/pi/api/stream')) return passThrough(input, init)
      const body = new ReadableStream({
        start: (controller) => void turns.push({ controller, body: JSON.parse(init.body), signal: init.signal }),
      })
      return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
    }
  })
  const requests = () => page.evaluate(() => window.__vibeModel.requests())
  return {
    requests,
    /** Waits for the page's `count`th request and checks that there are no more. */
    async asked(count, message) {
      await page
        .waitForFunction((n) => window.__vibeModel.requests() >= n, count)
        .catch((error) => {
          if (error.name !== 'TimeoutError') throw error
        })
      assert.equal(await requests(), count, message)
    },
    body: (turn) => page.evaluate((t) => window.__vibeModel.body(t), turn),
    aborted: (turn) => page.evaluate((t) => window.__vibeModel.aborted(t), turn),
    send: (turn, events, end = false) =>
      page.evaluate(([t, e, done]) => window.__vibeModel.send(t, e, done), [turn, events, end]),
  }
}
