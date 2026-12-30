import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync } from 'node:fs'
import { constants } from 'node:os'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

const smoke = fileURLToPath(new URL('./workbench-smoke.mjs', import.meta.url))
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']

export function parseOptions(env) {
  const scenarios = (env.WORKBENCH_SCENARIOS ?? '').trim().split(/\s+/)
  const repeat = env.WORKBENCH_REPEAT
  const skip = env.WORKBENCH_SKIP ?? '0'
  if (scenarios.some((name) => !/^[a-z][a-z0-9-]*$/.test(name))) {
    throw new Error('Expected space-separated names in WORKBENCH_SCENARIOS')
  }
  if (!/^[1-9]\d*$/.test(repeat) || scenarios.length * repeat > 60) {
    throw new Error('Expected a positive WORKBENCH_REPEAT with at most 60 runs')
  }
  if (!/^\d+$/.test(skip) || Number(skip) > scenarios.length * repeat) {
    throw new Error('Expected WORKBENCH_SKIP between 0 and the total number of runs')
  }
  return { scenarios, repeat: Number(repeat), skip: Number(skip), runsFile: env.WORKBENCH_RUNS_FILE }
}

export function plan({ scenarios, repeat }) {
  return Array.from({ length: repeat }, (_, i) => scenarios.map((scenario) => ({ scenario, attempt: i + 1 }))).flat()
}

export function failureSummary(output, scenario, timeoutMs) {
  const text = stripVTControlCharacters(output).trim()
  const start = text.indexOf('Workbench smoke failed: ' + scenario)
  if (timeoutMs || start < 0) {
    const prefix = timeoutMs ? `超过 ${timeoutMs / 1000} 秒\n` : ''
    return (prefix + [...text].slice(prefix.length - 600).join('')).trim()
  }
  const message = text.slice(start)
  const chars = [...message]
  if (chars.length <= 600) return message

  // Assertion details can follow a long diff or a stack of framework calls.
  const details = [
    message.match(/^[ \t]*expected:.*$/im),
    message.match(/^[ \t]*(?:received|actual):.*$/im),
    message.match(/^[ \t]*at .*\be2e\/.*:\d+.*$/m),
  ]
    .filter(Boolean)
    .sort((a, b) => b.index - a.index)
  let head = chars.slice(0, 600).join('')
  let suffix = ''
  for (const [line] of details) {
    if (head.includes(line)) continue
    const excerpt = line.trimStart().startsWith('at ') ? [...line].slice(-160) : [...line].slice(0, 120)
    suffix = '\n' + excerpt.join('') + suffix
    head = chars.slice(0, 600 - [...suffix].length).join('')
  }
  return head + suffix
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

async function runOnce(script, scenario, timeoutMs) {
  const started = performance.now()
  const child = spawn(process.execPath, [script, scenario], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  for (const name of ['stdout', 'stderr']) {
    child[name].setEncoding('utf8').on('data', (chunk) => {
      process[name].write(chunk)
      output += chunk
    })
  }

  let interrupted, forceKill
  function stop(signal) {
    interrupted ??= signal
    if (forceKill) return
    // Give Docker time to forward SIGTERM to the isolated browser before killing stragglers.
    signalGroup(child.pid, 'SIGTERM')
    forceKill = setTimeout(() => signalGroup(child.pid, 'SIGKILL'), 2000)
  }
  for (const signal of signals) process.on(signal, stop)
  const deadline = setTimeout(stop, timeoutMs)
  try {
    const [code, signal] = await once(child, 'close')
    if (interrupted) return { interrupted }
    const seconds = Math.round(performance.now() - started) / 1000
    if (code === 0 && !forceKill) return { result: 'PASS', seconds }
    const failure =
      failureSummary(output, scenario, forceKill ? timeoutMs : undefined) || `Exited with ${signal ?? code}`
    return { result: 'FAIL', seconds, failure }
  } finally {
    clearTimeout(deadline)
    clearTimeout(forceKill)
    if (forceKill) signalGroup(child.pid, 'SIGKILL')
    for (const signal of signals) process.off(signal, stop)
  }
}

export async function runPlan(options, script, timeoutMs) {
  const runs = plan(options)
  let status = 0
  for (let i = options.skip; i < runs.length; i++) {
    const { scenario, attempt } = runs[i]
    const run = await runOnce(script, scenario, timeoutMs)
    if (run.interrupted) return 128 + constants.signals[run.interrupted]
    if (run.result === 'FAIL') status = 1
    if (options.runsFile) appendFileSync(options.runsFile, JSON.stringify({ scenario, attempt, ...run }) + '\n')
    console.log(`[${i + 1}/${runs.length}] ${scenario} 第 ${attempt} 轮 ${run.result} ${run.seconds}s`)
  }
  return status
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const options = parseOptions(process.env)
    // The smoke owns the registry. Listing it needs neither a browser nor Docker.
    const help = execFileSync(process.execPath, [smoke, '--help'], {
      env: { ...process.env, SMOKE_NETWORK: 'host' },
      encoding: 'utf8',
    })
    const names = help.match(/^Scenarios: (.+)$/m)[1].split(', ')
    const unknown = options.scenarios.find((name) => !names.includes(name))
    if (unknown) throw new Error('Unknown WORKBENCH_SCENARIOS entry: ' + unknown)
    if (options.runsFile) appendFileSync(options.runsFile, '')
    process.exitCode = await runPlan(options, smoke, 300_000)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
