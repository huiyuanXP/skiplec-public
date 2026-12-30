import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../services/api/client'
import { PaperReaderTranslationRunner } from './paperReaderTranslationRunner'
import {
  acquirePaperReaderTranslationRunLock,
  createPaperReaderTranslationRun,
  endPaperReaderTranslationRun,
  listPaperReaderTranslationRunDocumentIds,
  paperReaderTranslationRunStorageKey,
  readPaperReaderTranslationRun,
  subscribePaperReaderTranslationRun,
  updatePaperReaderTranslationRunFailures,
  waitForPaperReaderTranslationRunLock,
  writePaperReaderTranslationRun,
  type PaperReaderTranslationRun,
  type PaperReaderTranslationRunLock,
} from './paperReaderTranslationRun'

const mockGeneratePaperReaderTranslations = vi.fn()
const mockRetranslatePaperReaderBlock = vi.fn()

vi.mock('../services/api', () => ({
  apiService: {
    generatePaperReaderTranslations: (...args: unknown[]) => mockGeneratePaperReaderTranslations(...args),
    retranslatePaperReaderBlock: (...args: unknown[]) => mockRetranslatePaperReaderBlock(...args),
  },
}))

const LEGACY_MARKER_KEY = 'paper-reader-local-running-translation-document'
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function abortError(): Error {
  const error = new Error('The request was aborted')
  error.name = 'AbortError'
  return error
}

/** A Web Locks stand-in honoring `ifAvailable`, queued requests and `signal`. */
function createFakeLocks() {
  interface Waiter {
    callback: (lock: { name: string; mode: string } | null) => unknown
    resolve: (value: unknown) => void
    reject: (reason: unknown) => void
  }
  const held = new Set<string>()
  const queues = new Map<string, Waiter[]>()

  const grantNext = (name: string) => {
    const queue = queues.get(name)
    while (queue && queue.length > 0) {
      const waiter = queue.shift()!
      held.add(name)
      Promise.resolve(waiter.callback({ name, mode: 'exclusive' }))
        .then(waiter.resolve, waiter.reject)
        .finally(() => {
          held.delete(name)
          grantNext(name)
        })
      return
    }
    queues.delete(name)
  }

  return {
    request(
      name: string,
      optionsOrCallback: { ifAvailable?: boolean; signal?: AbortSignal } | ((lock: unknown) => unknown),
      maybeCallback?: (lock: unknown) => unknown,
    ): Promise<unknown> {
      const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
      const callback =
        typeof optionsOrCallback === 'function' ? optionsOrCallback : (maybeCallback as (lock: unknown) => unknown)
      return new Promise((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(abortError())
          return
        }
        if (options.ifAvailable && held.has(name)) {
          Promise.resolve(callback(null)).then(resolve, reject)
          return
        }
        const waiter: Waiter = { callback, resolve, reject }
        if (!held.has(name) && (queues.get(name)?.length ?? 0) === 0) {
          held.add(name)
          Promise.resolve(callback({ name, mode: 'exclusive' }))
            .then(resolve, reject)
            .finally(() => {
              held.delete(name)
              grantNext(name)
            })
          return
        }
        const queue = queues.get(name) ?? []
        queue.push(waiter)
        queues.set(name, queue)
        options.signal?.addEventListener(
          'abort',
          () => {
            const index = queue.indexOf(waiter)
            if (index >= 0) queue.splice(index, 1)
            reject(abortError())
          },
          { once: true },
        )
      })
    },
  }
}

function installFakeLocks() {
  Object.defineProperty(navigator, 'locks', { value: createFakeLocks(), configurable: true })
}

function dispatchStorageEvent(key: string | null) {
  window.dispatchEvent(new StorageEvent('storage', { key }))
}

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  vi.stubEnv('VITE_AUTH_MODE', 'local')
})

afterEach(() => {
  Reflect.deleteProperty(navigator, 'locks')
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  window.localStorage.clear()
})

describe('paperReaderTranslationRun storage', () => {
  it('writes, reads and ends a run record with its failures', () => {
    const run = createPaperReaderTranslationRun('model-a', 'provider-a')
    expect(run.runId).toBeTruthy()
    expect(run.failures).toEqual({})

    expect(writePaperReaderTranslationRun('doc', run)).toBe(true)
    expect(readPaperReaderTranslationRun('doc')).toEqual(run)
    expect(listPaperReaderTranslationRunDocumentIds()).toEqual(['doc'])

    updatePaperReaderTranslationRunFailures('doc', run.runId, {
      b1: { key: 'Translation model truncated the reply' },
    })
    expect(readPaperReaderTranslationRun('doc')?.failures).toEqual({
      b1: { key: 'Translation model truncated the reply' },
    })

    endPaperReaderTranslationRun('doc', 'another-run')
    expect(readPaperReaderTranslationRun('doc')?.runId).toBe(run.runId)
    endPaperReaderTranslationRun('doc', run.runId)
    expect(readPaperReaderTranslationRun('doc')).toBeNull()
    expect(listPaperReaderTranslationRunDocumentIds()).toEqual([])
  })

  it('ignores an unreadable record and removes the legacy running marker on load', async () => {
    window.localStorage.setItem(paperReaderTranslationRunStorageKey('doc'), '{broken')
    expect(readPaperReaderTranslationRun('doc')).toBeNull()

    window.localStorage.setItem(LEGACY_MARKER_KEY, 'doc')
    vi.resetModules()
    await import('./paperReaderTranslationRun')
    expect(window.localStorage.getItem(LEGACY_MARKER_KEY)).toBeNull()
  })

  it('keeps translation working when localStorage throws', () => {
    const denied = () => {
      throw new Error('storage denied')
    }
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(denied)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(denied)
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(denied)
    const run = createPaperReaderTranslationRun('model-a', 'provider-a')

    expect(() => writePaperReaderTranslationRun('doc', run)).not.toThrow()
    expect(writePaperReaderTranslationRun('doc', run)).toBe(false)
    expect(readPaperReaderTranslationRun('doc')).toBeNull()
    expect(listPaperReaderTranslationRunDocumentIds()).toEqual([])
    expect(() => endPaperReaderTranslationRun('doc', run.runId)).not.toThrow()
  })

  it('keeps run records out of hosted pages', () => {
    vi.stubEnv('VITE_AUTH_MODE', 'clerk')
    const run = createPaperReaderTranslationRun('model-a', 'provider-a')

    expect(writePaperReaderTranslationRun('doc', run)).toBe(false)

    expect(window.localStorage.getItem(paperReaderTranslationRunStorageKey('doc'))).toBeNull()
    expect(readPaperReaderTranslationRun('doc')).toBeNull()
    expect(listPaperReaderTranslationRunDocumentIds()).toEqual([])
  })

  it('notifies a page when another page changes the record', () => {
    const changes: Array<PaperReaderTranslationRun | null> = []
    const unsubscribe = subscribePaperReaderTranslationRun('doc', (run) => changes.push(run))
    try {
      const run = createPaperReaderTranslationRun('model-a', 'provider-a')
      writePaperReaderTranslationRun('doc', run)
      dispatchStorageEvent(paperReaderTranslationRunStorageKey('doc'))
      expect(changes).toEqual([run])

      dispatchStorageEvent('unrelated-key')
      expect(changes).toHaveLength(1)

      endPaperReaderTranslationRun('doc', run.runId)
      dispatchStorageEvent(paperReaderTranslationRunStorageKey('doc'))
      expect(changes).toEqual([run, null])
    } finally {
      unsubscribe()
    }
  })
})

describe('paperReaderTranslationRun dispatch lock', () => {
  it('lets one page hold the dispatch lock and hands it to the waiting page on release', async () => {
    installFakeLocks()
    const first = await acquirePaperReaderTranslationRunLock('doc')
    expect(first).not.toBeNull()
    expect(await acquirePaperReaderTranslationRunLock('doc')).toBeNull()
    expect(await acquirePaperReaderTranslationRunLock('other')).not.toBeNull()

    const waiting = waitForPaperReaderTranslationRunLock('doc')
    let handed = false
    void waiting.then((lock) => {
      handed = lock !== null
    })
    await tick()
    expect(handed).toBe(false)

    first!.release()
    const second = await waiting
    expect(second).not.toBeNull()
    second!.release()
  })

  it('stops waiting when the page gives up and treats missing locks as acquired', async () => {
    installFakeLocks()
    const held = await acquirePaperReaderTranslationRunLock('doc')
    const controller = new AbortController()
    const waiting = waitForPaperReaderTranslationRunLock('doc', controller.signal)
    controller.abort()
    expect(await waiting).toBeNull()
    held!.release()

    Reflect.deleteProperty(navigator, 'locks')
    const unlocked = await acquirePaperReaderTranslationRunLock('doc')
    expect(unlocked).not.toBeNull()
    expect(() => unlocked!.release()).not.toThrow()
  })
})

describe('two pages sharing a paper translation run', () => {
  const document = { id: 'doc', taskId: 'task', fileName: 'paper.md' }
  const blocks = ['b1', 'b2', 'b3'].map((id) => ({ id, text: `Text ${id}` }))
  type Reply = { translations: Record<string, string> }
  interface PendingCall {
    id: string
    model: string
    provider: string
    resolve: (reply: Reply) => void
    reject: (reason: Error) => void
  }
  let pending: PendingCall[]

  const succeed = async (id: string, text = `译 ${id}`) => {
    pending.find((call) => call.id === id)!.resolve({ translations: { [id]: text } })
    await tick()
  }

  beforeEach(() => {
    pending = []
    mockGeneratePaperReaderTranslations.mockImplementation(
      (_taskId: string, request: { blocks: Array<{ id: string }>; model: string; provider: string }) =>
        new Promise<Reply>((resolve, reject) => {
          pending.push({ id: request.blocks[0].id, model: request.model, provider: request.provider, resolve, reject })
        }),
    )
    installFakeLocks()
  })

  function createPage() {
    const runner = new PaperReaderTranslationRunner()
    let lock: PaperReaderTranslationRunLock | null = null
    let activeRun: PaperReaderTranslationRun | null = null
    let started = false
    let lastFailures = ''
    let waitingController: AbortController | null = null
    let detachStorage = () => undefined
    let detachRunner = () => undefined
    let rereads = 0

    const release = () => {
      detachStorage()
      detachRunner()
      detachStorage = () => undefined
      detachRunner = () => undefined
      lock?.release()
      lock = null
      started = false
    }

    const startWithLock = (
      heldLock: PaperReaderTranslationRunLock,
      run: PaperReaderTranslationRun,
      initialTranslations: Record<string, string>,
    ) => {
      lock = heldLock
      activeRun = run
      detachStorage = subscribePaperReaderTranslationRun(document.id, (current) => {
        if (!activeRun) return
        if (current?.runId === run.runId) return
        if (started) runner.stop(document.id)
        release()
      })
      detachRunner = runner.subscribe((snapshot) => {
        if (snapshot.documentId !== document.id || !activeRun || !started) return
        if (snapshot.isTranslating) {
          const json = JSON.stringify(snapshot.blockFailures)
          if (json !== lastFailures) {
            lastFailures = json
            updatePaperReaderTranslationRunFailures(document.id, run.runId, snapshot.blockFailures)
          }
          return
        }
        endPaperReaderTranslationRun(document.id, run.runId)
        release()
      })
      started = true
      runner.start({
        document,
        blocks,
        initialTranslations,
        model: run.model,
        provider: run.provider,
        failures: run.failures,
        mayDispatch: () => readPaperReaderTranslationRun(document.id)?.runId === run.runId,
      })
    }

    return {
      runner,
      get holdsLock() {
        return lock !== null
      },
      get rereads() {
        return rereads
      },
      async claim(run: PaperReaderTranslationRun) {
        writePaperReaderTranslationRun(document.id, run)
        const held = await acquirePaperReaderTranslationRunLock(document.id)
        if (!held) return false
        startWithLock(held, run, {})
        return true
      },
      async follow(run: PaperReaderTranslationRun, savedTranslations: () => Promise<Record<string, string>>) {
        waitingController = new AbortController()
        const held = await waitForPaperReaderTranslationRunLock(document.id, waitingController.signal)
        waitingController = null
        if (!held) return false
        lock = held
        const current = readPaperReaderTranslationRun(document.id)
        if (!current || current.runId !== run.runId) {
          held.release()
          lock = null
          return false
        }
        rereads += 1
        const initialTranslations = await savedTranslations()
        const still = readPaperReaderTranslationRun(document.id)
        if (!still || still.runId !== run.runId) {
          held.release()
          lock = null
          return false
        }
        startWithLock(held, current, initialTranslations)
        return true
      },
      stop() {
        waitingController?.abort()
        waitingController = null
        endPaperReaderTranslationRun(document.id)
        if (started) runner.stop(document.id)
        release()
        dispatchStorageEvent(paperReaderTranslationRunStorageKey(document.id))
      },
      close() {
        waitingController?.abort()
        waitingController = null
        detachStorage()
        detachRunner()
        if (started) runner.stop(document.id)
        release()
      },
    }
  }

  it('stops dispatching from the running page when the other page stops the run', async () => {
    const first = createPage()
    const run = createPaperReaderTranslationRun('model-a', 'provider-a')
    expect(await first.claim(run)).toBe(true)
    expect(pending.map((call) => call.id)).toEqual(['b1'])

    const second = createPage()
    const following = second.follow(run, async () => ({}))
    await tick()
    expect(second.holdsLock).toBe(false)
    expect(pending.map((call) => call.id)).toEqual(['b1'])

    second.stop()
    expect(await following).toBe(false)
    expect(first.holdsLock).toBe(false)
    expect(readPaperReaderTranslationRun(document.id)).toBeNull()

    await succeed('b1')
    expect(pending.map((call) => call.id)).toEqual(['b1'])
    expect(first.runner.getSnapshot(document.id)).toMatchObject({ isTranslating: false, activeCount: 0 })
  })

  it('continues on the second page with the recorded source and skips translated blocks', async () => {
    const first = createPage()
    const run = createPaperReaderTranslationRun('model-a', 'provider-a')
    expect(await first.claim(run)).toBe(true)
    await succeed('b1')
    expect(pending.map((call) => call.id)).toEqual(['b1', 'b2'])

    const second = createPage()
    const saved = { b1: '译 b1' }
    const before = pending.length
    const following = second.follow(run, async () => {
      expect(second.holdsLock).toBe(true)
      return saved
    })
    first.close()
    expect(await following).toBe(true)
    expect(second.rereads).toBe(1)
    await tick()
    const afterTakeover = pending.slice(before)
    expect(afterTakeover.map((call) => [call.id, call.model, call.provider])).toEqual([
      ['b2', 'model-a', 'provider-a'],
    ])

    pending.filter((call) => call.id === 'b2').at(-1)!.resolve({ translations: { b2: '译 b2' } })
    await tick()
    expect(second.runner.getSnapshot(document.id).translations).toMatchObject({
      b1: '译 b1',
      b2: '译 b2',
    })
    expect(pending.slice(before).map((call) => [call.id, call.model, call.provider])).toEqual([
      ['b2', 'model-a', 'provider-a'],
      ['b3', 'model-a', 'provider-a'],
    ])
    expect(pending.filter((call) => call.id === 'b1')).toHaveLength(1)
  })

  it('does not resend a failed block after resuming and sends it again only on a user retry', async () => {
    const first = createPage()
    const run = createPaperReaderTranslationRun('model-a', 'provider-a')
    expect(await first.claim(run)).toBe(true)
    pending.find((call) => call.id === 'b1')!.reject(new ApiError('upstream busy', 502, 'Bad Gateway'))
    await tick()
    expect(pending.map((call) => call.id)).toEqual(['b1', 'b2'])
    expect(readPaperReaderTranslationRun(document.id)?.failures.b1).toBeDefined()

    const second = createPage()
    const before = pending.length
    const following = second.follow(run, async () => ({}))
    first.close()
    expect(await following).toBe(true)
    await tick()
    expect(pending.slice(before).map((call) => call.id)).toEqual(['b2'])
    expect(second.runner.getSnapshot(document.id).blockFailures.b1).toBeDefined()
    expect(pending.filter((call) => call.id === 'b1')).toHaveLength(1)

    second.runner.translateBlocks(document.id, ['b1'], { model: 'model-a', provider: 'provider-a' })
    expect(pending.filter((call) => call.id === 'b1')).toHaveLength(2)
    expect(pending.at(-1)).toMatchObject({ id: 'b1', model: 'model-a', provider: 'provider-a' })
  })
})
