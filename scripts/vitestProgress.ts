import { relative } from 'node:path'
import type { File, Reporter, Task, TaskResultPack, Vitest } from 'vitest'

const INTERVAL_MS = 30_000
const SLOWEST_COUNT = 10

function isDone(state: string): boolean {
  return state === 'pass' || state === 'fail' || state === 'skip' || state === 'todo'
}

function countTests(task: Task): number {
  if (task.type === 'test') return 1
  if (task.type === 'suite') return task.tasks.reduce((sum, child) => sum + countTests(child), 0)
  return 0
}

function displayName(root: string, name: string, filepath: string): string {
  return name || relative(root, filepath).replaceAll('\\', '/')
}

function normalizeFileId(value: string): string {
  const withoutQuery = value.split(/[?#]/)[0].replaceAll('\\', '/')
  const withoutFs = withoutQuery.startsWith('/@fs/') ? withoutQuery.slice(4) : withoutQuery
  return /^\/[A-Za-z]:\//.test(withoutFs) ? withoutFs.slice(1) : withoutFs
}

export default class VitestProgressReporter implements Reporter {
  private root = process.cwd()
  private total = 0
  private done = new Set<string>()
  private names = new Map<string, string>()
  private testPaths = new Set<string>()
  private idToPath = new Map<string, string>()
  private started = new Map<string, number>()
  private wrapped = new WeakSet<object>()
  private timer: NodeJS.Timeout | undefined

  onInit(vitest: Vitest): void {
    this.root = vitest.config.root
    // Vitest 1.6 reports nothing for a file until it has been collected, so the
    // only signal that a worker picked the file up is the module fetch in the
    // main process.
    for (const project of vitest.projects ?? []) this.watchVitenode(project.vitenode)
  }

  private watchVitenode(vitenode: Vitest['vitenode'] | undefined): void {
    if (!vitenode || this.wrapped.has(vitenode)) return
    this.wrapped.add(vitenode)
    const fetchResult = vitenode.fetchResult
    vitenode.fetchResult = (id, mode) => {
      this.markStarted(id)
      return fetchResult.call(vitenode, id, mode)
    }
  }

  private markStarted(id: string): void {
    const path = normalizeFileId(id)
    if (!this.testPaths.has(path) || this.started.has(path) || this.done.has(path)) return
    this.started.set(path, Date.now())
  }

  private finish(path: string): void {
    this.started.delete(path)
    this.done.add(path)
  }

  onPathsCollected(paths: string[] = []): void {
    if (this.timer) clearInterval(this.timer)
    this.total = paths.length
    for (const path of paths) {
      const normalized = normalizeFileId(path)
      this.testPaths.add(normalized)
      this.names.set(normalized, displayName(this.root, '', normalized))
    }
    this.timer = setInterval(() => this.printProgress(), INTERVAL_MS)
    // The timer must not keep a finished CI process alive.
    this.timer.unref()
  }

  onCollected(files: File[] = []): void {
    for (const file of files) {
      const path = normalizeFileId(file.filepath)
      this.idToPath.set(file.id, path)
      this.names.set(path, displayName(this.root, file.name, file.filepath))
      if (file.result && isDone(file.result.state)) this.finish(path)
    }
  }

  onTaskUpdate(packs: TaskResultPack[]): void {
    for (const [id, result] of packs) {
      if (!result || !isDone(result.state)) continue
      const path = this.idToPath.get(id)
      if (path) this.finish(path)
    }
  }

  onFinished(files: File[] = []): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    const slowest = files
      .map((file) => ({
        name: displayName(this.root, file.name, file.filepath),
        duration: (file.result?.duration ?? 0) + (file.collectDuration ?? 0),
        tests: countTests(file),
      }))
      .sort((a, b) => b.duration - a.duration)
      .slice(0, SLOWEST_COUNT)
    console.log('[vitest] slowest files:')
    for (const file of slowest) {
      console.log(`[vitest]   ${(file.duration / 1000).toFixed(1)}s ${file.name} (${file.tests} tests)`)
    }
  }

  private printProgress(): void {
    const now = Date.now()
    const running = [...this.started.entries()]
      .map(([path, startTime]) => ({ name: this.names.get(path) ?? path, elapsed: now - startTime }))
      .sort((a, b) => b.elapsed - a.elapsed)
    const active = running.length
      ? `${running.length} running: ${running
          .map((file) => `${file.name} ${Math.floor(file.elapsed / 1000)}s`)
          .join(', ')}`
      : '0 running'
    // UTC makes CI log timestamps comparable across runners.
    const clock = new Date(now).toISOString().slice(11, 19)
    console.log(`[vitest] ${clock} ${this.done.size}/${this.total} files done, ${active}`)
  }
}
