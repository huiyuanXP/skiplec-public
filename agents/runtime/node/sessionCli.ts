import { createInterface } from 'node:readline'
import { runSession, type SessionEvent, type SessionInput } from './sessionRun.ts'

// The SDK can log raw SSE frames when parsing fails.
process.env.OPENAI_LOG = 'off'

// Move first-use HTTP initialization into the spare's idle time.
void fetch('data:,')

const controller = new AbortController()
const lines = createInterface({ input: process.stdin })
lines.once('close', () => controller.abort())
process.stdout.once('error', () => process.exit(1))

function write(event: SessionEvent) {
  process.stdout.write(`${JSON.stringify(event)}\n`)
}

async function run(line: string): Promise<number> {
  let input: SessionInput
  try {
    input = JSON.parse(line)
  } catch {
    write({ event: 'error', kind: 'failed', message: 'Invalid session JSON', final_text: '' })
    return 1
  }
  return runSession(input, write, { signal: controller.signal })
}

lines.once('line', async (line) => {
  const code = await run(line)
  // The parent keeps stdin open until the child exits. Flush queued protocol lines first.
  process.stdout.write('', () => process.exit(code))
})
