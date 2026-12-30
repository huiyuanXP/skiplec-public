// @vitest-environment node
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'

const root = fileURLToPath(new URL('../', import.meta.url))

async function runSmoke(diagnosisFails) {
  const state = { sequence: 0, calls: 0, videos: 0 }
  const write = (file) => writeFile(file, String(++state.sequence))
  const logs = []
  const argv = process.argv
  const exitCode = process.exitCode
  const engine = process.env.SMOKE_BROWSER
  const listeners = process.listeners('unhandledRejection')
  vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)

  vi.doMock('./isolated-network.mjs', () => ({}))
  vi.doMock('./vite-server.mjs', () => ({
    startBuiltServers: async () => ({
      editBaseURL: 'http://127.0.0.1:4173',
      readBaseURL: 'http://127.0.0.1:4174',
      close: async () => undefined,
    }),
    startViteServer: async () => {
      throw new Error('The diagnosis test runs the built smoke')
    },
  }))
  vi.doMock('./workbench-outline.mjs', () => ({
    default: async () => {
      state.calls += 1
      if (state.calls === 1 || diagnosisFails) throw new Error('outline failure ' + state.calls)
    },
  }))
  vi.doMock('playwright', () => {
    const launch = async () => ({
      close: async () => undefined,
      newContext: async (options) => {
        const pages = []
        const handlers = new Map()
        const context = {
          setDefaultTimeout: () => undefined,
          route: async () => undefined,
          on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
          pages: () => pages,
          newPage: async () => {
            const video = options.recordVideo && path.join(options.recordVideo.dir, `video-${++state.videos}.webm`)
            const page = {
              screenshot: ({ path: file }) => write(file),
              video: () => (video ? { path: async () => (await write(video), video) } : null),
            }
            pages.push(page)
            for (const handler of handlers.get('page') ?? []) handler(page)
            return page
          },
          tracing: {
            start: async () => undefined,
            stop: async ({ path: file } = {}) => {
              if (file) await write(file)
            },
          },
          close: async () => undefined,
        }
        return context
      },
    })
    return { chromium: { launch, executablePath: () => '' }, webkit: { launch } }
  })

  let folder
  const files = {}
  let status
  try {
    process.argv = ['node', 'e2e/workbench-smoke.mjs', '--built', 'outline']
    process.exitCode = 0
    process.env.SMOKE_BROWSER = 'chromium'
    vi.resetModules()
    await import('./workbench-smoke.mjs')
    status = process.exitCode
    const line = logs.find(([first]) => typeof first === 'string' && first.startsWith('Workbench artifacts: '))
    if (line) {
      folder = path.resolve(root, line[0].slice('Workbench artifacts: '.length))
      for (const name of await readdir(folder)) files[name] = await readFile(path.join(folder, name), 'utf8')
    }
  } finally {
    process.argv = argv
    process.exitCode = exitCode
    if (engine === undefined) delete process.env.SMOKE_BROWSER
    else process.env.SMOKE_BROWSER = engine
    for (const listener of process.listeners('unhandledRejection')) {
      if (!listeners.includes(listener)) process.off('unhandledRejection', listener)
    }
    vi.restoreAllMocks()
    if (folder) await rm(folder, { recursive: true, force: true })
  }
  return { status, files, logs }
}

it.each([
  ['passed', false, ['failure-0.png', 'outline.webm', 'trace.zip']],
  ['failed', true, ['diagnosis-0.png', 'failure-0.png', 'outline.webm', 'trace.zip']],
])('records the %s diagnosis run', async (outcome, diagnosisFails, expected) => {
  const { status, files, logs } = await runSmoke(diagnosisFails)
  const text = logs.map((args) => args.map(String).join(' ')).join('\n')
  expect(status).toBe(1)
  expect(Object.keys(files).sort()).toEqual(expected)
  expect(files['failure-0.png']).toBe('1')
  expect(text).toContain(`Workbench diagnosis run of outline: ${outcome}`)
  if (!diagnosisFails) return
  expect(files['diagnosis-0.png']).not.toBe('1')
  const diagnosis = logs.find(([first]) => first === 'Workbench diagnosis run of outline: failed')
  expect(diagnosis[1].message).toBe('outline failure 2')
})
