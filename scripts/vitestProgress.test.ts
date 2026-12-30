// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { File, Task, TaskResultPack, Vitest } from 'vitest'
import VitestProgressReporter from './vitestProgress'

const ROOT = '/repo'

function makeFile(id: string, name: string, overrides: Partial<File> = {}): File {
  return {
    id,
    name,
    filepath: `${ROOT}/${name}`,
    type: 'suite',
    mode: 'run',
    tasks: [],
    meta: {},
    projectName: '',
    ...overrides,
  }
}

function makeTests(prefix: string, count: number): Task[] {
  return Array.from({ length: count }, (_, index) => {
    const id = `${prefix}-${index}`
    return { type: 'test', id, name: id, mode: 'run', meta: {} } as unknown as Task
  })
}

function pack(id: string, state: NonNullable<TaskResultPack[1]>['state'], startTime?: number): TaskResultPack {
  return [id, state === 'run' ? { state, startTime: startTime ?? Date.now() } : { state }, {}]
}

function lines(log: { mock: { calls: unknown[][] } }): string[] {
  return log.mock.calls.map((call) => String(call[0]))
}

function makeProject() {
  const original = vi.fn(async () => ({ code: 'transformed' }))
  const vitenode = { fetchResult: original } as unknown as Vitest['vitenode']
  return { vitenode, original }
}

function startReporter(paths: string[], project = makeProject()) {
  const reporter = new VitestProgressReporter()
  reporter.onInit({ config: { root: ROOT }, projects: [{ vitenode: project.vitenode }] } as unknown as Vitest)
  reporter.onPathsCollected(paths)
  return { reporter, vitenode: project.vitenode, original: project.original }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('VitestProgressReporter', () => {
  it('lists a file from the start of loading even if it is never collected', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-02T12:00:00Z'))
    const hang = makeFile('hang', 'frontend/pages/Hang.test.tsx')
    const { vitenode } = startReporter([`${ROOT}/${hang.name}`])
    await vitenode.fetchResult(`/@fs${ROOT}/${hang.name}?t=1`, 'web')

    vi.advanceTimersByTime(30_000)
    expect(lines(log)).toEqual(['[vitest] 12:00:30 0/1 files done, 1 running: frontend/pages/Hang.test.tsx 30s'])

    vi.advanceTimersByTime(30_000)
    expect(lines(log)[1]).toBe('[vitest] 12:01:00 0/1 files done, 1 running: frontend/pages/Hang.test.tsx 60s')
  })

  it('prints files as running from when they start loading, every 30 seconds', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-02T12:03:00Z'))
    const a = makeFile('a', 'frontend/pages/A.test.tsx')
    const b = makeFile('b', 'frontend/lib/b.test.ts')
    const c = makeFile('c', 'frontend/lib/c.test.ts')
    const { reporter, vitenode } = startReporter(
      [`${ROOT}/${a.name}`, `${ROOT}/${b.name}`, `${ROOT}/${c.name}`],
      makeProject(),
    )
    reporter.onCollected([a, b, c])
    await vitenode.fetchResult(a.filepath, 'web')
    await vitenode.fetchResult(c.filepath, 'web')
    vi.advanceTimersByTime(15_000)
    await vitenode.fetchResult(b.filepath, 'web')
    reporter.onTaskUpdate([pack('c', 'pass')])

    vi.advanceTimersByTime(15_000)
    expect(lines(log)).toEqual([
      '[vitest] 12:03:30 1/3 files done, 2 running: frontend/pages/A.test.tsx 30s, frontend/lib/b.test.ts 15s',
    ])

    vi.advanceTimersByTime(30_000)
    expect(lines(log)).toEqual([
      '[vitest] 12:03:30 1/3 files done, 2 running: frontend/pages/A.test.tsx 30s, frontend/lib/b.test.ts 15s',
      '[vitest] 12:04:00 1/3 files done, 2 running: frontend/pages/A.test.tsx 60s, frontend/lib/b.test.ts 45s',
    ])
  })

  it('counts failed files as done and reports zero running once all finish', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-02T13:00:00Z'))
    const d = makeFile('d', 'frontend/pages/D.test.ts')
    const e = makeFile('e', 'frontend/pages/E.test.ts')
    const { reporter, vitenode } = startReporter([`${ROOT}/${d.name}`, `${ROOT}/${e.name}`])
    reporter.onCollected([d, e])
    await vitenode.fetchResult(d.filepath, 'web')
    await vitenode.fetchResult(e.filepath, 'web')
    vi.advanceTimersByTime(15_000)
    reporter.onTaskUpdate([pack('e', 'fail')])
    vi.advanceTimersByTime(15_000)
    expect(lines(log)).toEqual(['[vitest] 13:00:30 1/2 files done, 1 running: frontend/pages/D.test.ts 30s'])

    vi.advanceTimersByTime(10_000)
    reporter.onTaskUpdate([pack('d', 'fail')])
    vi.advanceTimersByTime(20_000)
    expect(lines(log)[1]).toBe('[vitest] 13:01:00 2/2 files done, 0 running')
  })

  it('stops listing a file that fails collection as running', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-02T13:30:00Z'))
    const x = makeFile('x', 'frontend/pages/X.test.ts')
    const { reporter, vitenode } = startReporter([`${ROOT}/${x.name}`])
    await vitenode.fetchResult(x.filepath, 'web')
    vi.advanceTimersByTime(30_000)
    expect(lines(log)[0]).toBe('[vitest] 13:30:30 0/1 files done, 1 running: frontend/pages/X.test.ts 30s')

    reporter.onCollected([{ ...x, result: { state: 'fail' } as NonNullable<File['result']> }])
    vi.advanceTimersByTime(30_000)
    expect(lines(log)[1]).toBe('[vitest] 13:31:00 1/1 files done, 0 running')
  })

  it('returns fetch results unchanged, passes arguments through and ignores non-test modules', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-02T14:00:00Z'))
    const result = { code: 'transformed', id: '/tmp/x' }
    const original = vi.fn(async () => result)
    const vitenode = { fetchResult: original } as unknown as Vitest['vitenode']
    const vitest = { config: { root: ROOT }, projects: [{ vitenode }] } as unknown as Vitest
    const reporter = new VitestProgressReporter()
    reporter.onInit(vitest)
    const wrapped = vitenode.fetchResult
    reporter.onInit(vitest)
    expect(vitenode.fetchResult).toBe(wrapped)
    reporter.onPathsCollected([`${ROOT}/frontend/lib/a.test.ts`])

    const helper = await vitenode.fetchResult('/frontend/lib/helper.ts?raw', 'ssr')
    expect(helper).toBe(result)
    expect(original).toHaveBeenCalledWith('/frontend/lib/helper.ts?raw', 'ssr')

    original.mockClear()
    const testFile = await vitenode.fetchResult(`${ROOT}/frontend/lib/a.test.ts`, 'web')
    expect(testFile).toBe(result)
    expect(original).toHaveBeenCalledWith(`${ROOT}/frontend/lib/a.test.ts`, 'web')

    vi.advanceTimersByTime(30_000)
    expect(lines(log)).toEqual(['[vitest] 14:00:30 0/1 files done, 1 running: frontend/lib/a.test.ts 30s'])
  })

  it('stops the timer on finish and prints the ten slowest files', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-02T14:00:00Z'))
    const files = Array.from({ length: 12 }, (_, index) => {
      const id = `f${index}`
      const duration = (index + 1) * 1000
      if (index === 11) {
        const nestedSuite = {
          type: 'suite',
          id: `${id}-suite`,
          name: 'suite',
          mode: 'run',
          meta: {},
          projectName: '',
          tasks: makeTests(`${id}-nested`, 11),
        } as unknown as Task
        return makeFile(id, `frontend/f${index}.test.ts`, {
          tasks: [nestedSuite, ...makeTests(`${id}-top`, 1)],
          result: { state: 'pass', duration },
          collectDuration: 2000,
        })
      }
      return makeFile(id, `frontend/f${index}.test.ts`, {
        tasks: makeTests(id, index + 1),
        result: { state: 'pass', duration },
      })
    })
    const { reporter } = startReporter(
      files.map((file) => file.filepath),
      makeProject(),
    )
    reporter.onFinished(files)
    expect(lines(log)).toEqual([
      '[vitest] slowest files:',
      '[vitest]   14.0s frontend/f11.test.ts (12 tests)',
      '[vitest]   11.0s frontend/f10.test.ts (11 tests)',
      '[vitest]   10.0s frontend/f9.test.ts (10 tests)',
      '[vitest]   9.0s frontend/f8.test.ts (9 tests)',
      '[vitest]   8.0s frontend/f7.test.ts (8 tests)',
      '[vitest]   7.0s frontend/f6.test.ts (7 tests)',
      '[vitest]   6.0s frontend/f5.test.ts (6 tests)',
      '[vitest]   5.0s frontend/f4.test.ts (5 tests)',
      '[vitest]   4.0s frontend/f3.test.ts (4 tests)',
      '[vitest]   3.0s frontend/f2.test.ts (3 tests)',
    ])

    vi.advanceTimersByTime(120_000)
    expect(lines(log)).toHaveLength(11)
  })
})
