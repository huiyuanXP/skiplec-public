import { main } from './skiplec/main'
import type { CliDeps } from './skiplec/client'

const interrupt = new AbortController()
// The first signal stops the run and lets cleanup (provider deletion) finish; a second one exits at once.
let signalled = false
for (const name of ['SIGINT', 'SIGTERM'] as const) {
  process.on(name, () => {
    if (signalled) process.exit(130)
    signalled = true
    process.stderr.write(`[skiplec] ${name} received, cleaning up\n`)
    interrupt.abort()
  })
}

const deps: CliDeps = {
  fetch: (input, init) => fetch(input, init),
  sleep: (ms) =>
    new Promise((resolve) => {
      if (interrupt.signal.aborted) return resolve()
      const timer = setTimeout(resolve, ms)
      interrupt.signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true })
    }),
  log: (line) => process.stderr.write(`[skiplec] ${line}\n`),
  signal: interrupt.signal,
}

const result = await main(process.argv.slice(2), deps, {
  stderr: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
})
if (result.stdout) process.stdout.write(result.stdout)
process.exit(result.exitCode)
