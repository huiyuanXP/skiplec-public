// @vitest-environment node
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { failureSummary, parseOptions, plan } from './workbench-repeat.mjs'

const runner = new URL('./workbench-repeat.mjs', import.meta.url)
const env = { WORKBENCH_SCENARIOS: ' layout  paper-layout ', WORKBENCH_REPEAT: '2' }

it('schedules whole rounds in the given order, including the sixtieth run', () => {
  const options = parseOptions(env)
  expect(options.skip).toBe(0)
  expect(plan(options)).toEqual([
    { scenario: 'layout', attempt: 1 },
    { scenario: 'paper-layout', attempt: 1 },
    { scenario: 'layout', attempt: 2 },
    { scenario: 'paper-layout', attempt: 2 },
  ])
  expect(plan(parseOptions({ ...env, WORKBENCH_REPEAT: '30' }))[59]).toEqual({ scenario: 'paper-layout', attempt: 30 })
})

it.each([
  ['WORKBENCH_SCENARIOS', '  '],
  ['WORKBENCH_SCENARIOS', 'layout --record'],
  ['WORKBENCH_REPEAT', undefined],
  ['WORKBENCH_REPEAT', '0'],
  ['WORKBENCH_REPEAT', '1.5'],
  ['WORKBENCH_REPEAT', '31'],
  ['WORKBENCH_SKIP', '-1'],
  ['WORKBENCH_SKIP', '1e0'],
  ['WORKBENCH_SKIP', '5'],
])('rejects %s=%s', (key, value) => {
  expect(() => parseOptions({ ...env, [key]: value })).toThrow(key)
})

it('rejects an unknown scenario before running any smoke', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(runner)], {
    env: { ...process.env, ...env, WORKBENCH_SCENARIOS: 'toolbar missing-scenario' },
    encoding: 'utf8',
  })
  expect(result.status).toBe(2)
  expect(result.stderr).toContain('missing-scenario')
  expect(result.stdout).toBe('')
})

it('keeps the assertion, values and first e2e frame within 600 Unicode code points', () => {
  const header = 'Workbench smoke failed: layout AssertionError: wrong size'
  const frame = '    at layout (file:///app/e2e/workbench-layout.mjs:21:9)'
  const output = `vite\n\x1b[31m${header}\x1b[0m\n${'🌳'.repeat(700)}\n${frame}\n    at /app/e2e/other.mjs:1:2\nExpected: 1\nReceived: 2`
  const summary = failureSummary(output, 'layout')
  expect(summary.startsWith(header)).toBe(true)
  expect(summary).toContain(frame)
  expect(summary).toContain('Expected: 1\nReceived: 2')
  expect([...summary]).toHaveLength(600)
  expect(summary).not.toMatch(/[\ud800-\udfff]/u)
})

it('keeps the file and line number in a long checkout path', () => {
  const frame = 'e2e/workbench-layout.mjs:41:2'
  const output = `Workbench smoke failed: layout Error: ${'x'.repeat(700)}\n    at /${'a'.repeat(200)}/${frame}`
  expect(failureSummary(output, 'layout')).toContain(frame)
})

it('takes the tail when the smoke has no marker or times out', () => {
  const tail = '🔥'.repeat(600)
  const output = 'Workbench smoke failed: other\n' + tail + '\x1b[0m'
  expect(failureSummary(output, 'layout')).toBe(tail)
  const timeout = failureSummary(output, 'other', 300_000)
  expect(timeout.startsWith('超过 300 秒\n')).toBe(true)
  expect([...timeout]).toHaveLength(600)
})

function start(scenarios, repeat, skip, timeoutMs) {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-repeat-'))
  const script = join(dir, 'fake.mjs')
  const runsFile = join(dir, 'runs.jsonl')
  writeFileSync(runsFile, '')
  writeFileSync(
    script,
    `
    import { spawn } from 'node:child_process'
    import { readFileSync } from 'node:fs'
    const scenario = process.argv[2]
    if (scenario === 'hang') {
      spawn(process.execPath, ['-e', \`
        process.on('SIGTERM', () => { console.log('stopped'); process.exit(0) })
        console.log('ready')
        setTimeout(() => process.exit(1), 8000)
      \`], { stdio: 'inherit' })
    } else {
      const rows = readFileSync(new URL('runs.jsonl', import.meta.url), 'utf8')
      console.log('previous=' + (rows.split('\\n').length - 1))
      if (scenario === 'bad') {
        console.error('Workbench smoke failed: bad wrong size')
        process.exitCode = 1
      }
    }
  `,
  )
  const options = { scenarios, repeat, skip, runsFile }
  const source = `import { runPlan } from '${runner}'
    process.exitCode = await runPlan(${JSON.stringify(options)}, ${JSON.stringify(script)}, ${timeoutMs})`
  const child = spawn(process.execPath, ['--input-type=module', '-e', source])
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  onTestFinished(() => {
    child.kill()
    rmSync(dir, { recursive: true, force: true })
  })
  const done = once(child, 'close').then(([code]) => {
    const rows = readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
    return { code, rows, stdout, stderr }
  })
  return { child, done }
}

it('resumes mid-round, appends before the next process starts and continues after failure', async () => {
  const { code, rows, stdout, stderr } = await start(['bad', 'ok'], 2, 1, 5000).done
  expect(code).toBe(1)
  expect(rows).toEqual([
    { scenario: 'ok', attempt: 1, result: 'PASS', seconds: expect.any(Number) },
    { scenario: 'bad', attempt: 2, result: 'FAIL', seconds: expect.any(Number), failure: stderr.trim() },
    { scenario: 'ok', attempt: 2, result: 'PASS', seconds: expect.any(Number) },
  ])
  expect(stderr).toBe('Workbench smoke failed: bad wrong size\n')
  expect(stdout.match(/previous=\d/g)).toEqual(['previous=0', 'previous=1', 'previous=2'])
  expect(stdout).toContain('[4/4] ok 第 2 轮 PASS')
})

it('returns success when all remaining runs pass', async () => {
  expect((await start(['bad', 'ok'], 1, 1, 5000).done).code).toBe(0)
})

it('terminates the whole group on timeout and records the last output', async () => {
  const { code, rows } = await start(['hang'], 1, 0, 1000).done
  expect(code).toBe(1)
  expect(rows[0]).toMatchObject({ result: 'FAIL', failure: '超过 1 秒\nready\nstopped' })
})

it.each([
  ['SIGTERM', 143],
  ['SIGINT', 130],
  ['SIGHUP', 129],
])('stops the group without recording an interrupted run on %s', async (signal, status) => {
  const { child, done } = start(['hang', 'ok'], 1, 0, 5000)
  await once(child.stdout, 'data')
  child.kill(signal)
  const { code, rows, stdout } = await done
  expect(code).toBe(status)
  expect(rows).toEqual([])
  expect(stdout).toContain('stopped')
})
