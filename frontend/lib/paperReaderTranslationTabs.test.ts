import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Reply = { translations: Record<string, string> }
type PendingCall = { page: string; id: string; resolve: (reply: Reply) => void; reject: (reason: Error) => void }
type Block = { id: string; text: string }
type Page = {
  name: string
  host: typeof import('./paperReaderTranslationRunHost')
  run: typeof import('./paperReaderTranslationRun')
  runner: import('./paperReaderTranslationRunner').PaperReaderTranslationRunner
  ApiError: typeof import('../services/api/client').ApiError
  document: { id: string; taskId: string; fileName: string }
}

const pending: PendingCall[] = []
const mockGeneratePaperReaderTranslations = vi.fn()
vi.mock('../services/api', () => ({
  apiService: {
    generatePaperReaderTranslations: (...args: unknown[]) => mockGeneratePaperReaderTranslations(...args),
  },
}))
const DOC_ID = 'doc'
const CONFIG = { model: 'model-a', provider: 'provider-a' }
const blocks = (count: number): Block[] =>
  Array.from({ length: count }, (_, index) => ({ id: `b${index + 1}`, text: `Text ${index + 1}` }))
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const syncTabs = () => window.dispatchEvent(new StorageEvent('storage', { key: null }))
const callsFor = (page: string, id?: string) =>
  pending.filter((call) => call.page === page && (id === undefined || call.id === id))
let pages: Page[] = []

async function loadPage(name: string): Promise<Page> {
  vi.resetModules()
  const client = await import('../services/api/client')
  const host = await import('./paperReaderTranslationRunHost')
  const run = await import('./paperReaderTranslationRun')
  const runner = await import('./paperReaderTranslationRunner')
  const page: Page = {
    name,
    host,
    run,
    runner: runner.paperReaderTranslationRunner,
    ApiError: client.ApiError,
    document: { id: DOC_ID, taskId: name, fileName: 'paper.md' },
  }
  pages.push(page)
  return page
}

function askBlocks(page: Page, all: Block[], ids: string[]) {
  page.runner.setDocumentContext(page.document, all, {})
  page.runner.translateBlocks(DOC_ID, ids, CONFIG)
}
function startFullText(page: Page, all: Block[]) {
  const run = page.run.createPaperReaderTranslationRun(CONFIG.model, CONFIG.provider)
  page.run.writePaperReaderTranslationRun(DOC_ID, run)
  const held = page.host.holdPaperReaderTranslationRun(DOC_ID, run, null)
  held.markStarted()
  page.runner.start({
    document: page.document,
    blocks: all,
    initialTranslations: {},
    model: run.model,
    provider: run.provider,
    failures: {},
    mayDispatch: () => page.run.readPaperReaderTranslationRun(DOC_ID)?.runId === run.runId,
  })
}

const latest = (page: string, id: string): PendingCall =>
  [...pending].reverse().find((item) => item.page === page && item.id === id) as PendingCall

async function succeed(page: string, id: string) {
  latest(page, id).resolve({ translations: { [id]: `译 ${id}` } })
  await tick()
}
beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  vi.stubEnv('VITE_AUTH_MODE', 'local')
  pages = []
  pending.length = 0
  mockGeneratePaperReaderTranslations.mockImplementation(
    (taskId: string, request: { blocks: Array<{ id: string }> }) =>
      new Promise<Reply>((resolve, reject) => {
        pending.push({ page: taskId, id: request.blocks[0].id, resolve, reject })
      }),
  )
})

afterEach(() => {
  for (const page of pages) {
    page.host.resetPaperReaderTranslationRunHostForTest()
    page.runner.resetForTest()
  }
  pages = []
  pending.length = 0
  window.localStorage.clear()
  vi.unstubAllEnvs()
})

describe('two pages sharing a paper translation', () => {
  it('stops requested blocks on both pages when one page stops the translation', async () => {
    const a = await loadPage('A')
    const b = await loadPage('B')
    const all = blocks(5)
    startFullText(a, blocks(4))
    askBlocks(b, all, all.map((block) => block.id))
    expect(callsFor('A').map((call) => call.id)).toEqual(['b1'])
    expect(callsFor('B').map((call) => call.id)).toEqual(['b1', 'b2', 'b3'])
    a.host.stopAllPaperReaderTranslation(DOC_ID)
    syncTabs()
    for (const id of ['b1', 'b2', 'b3']) latest('B', id).resolve({ translations: { [id]: `译 ${id}` } })
    await tick()
    expect(pending).toHaveLength(4)
    expect(b.runner.getSnapshot(DOC_ID)).toMatchObject({ isTranslatingBlocks: false, activeCount: 0 })
    expect(a.runner.getSnapshot(DOC_ID).isTranslating).toBe(false)
  })
  it('shows the other page queue and lets the page ask new blocks after a stop', async () => {
    const a = await loadPage('A')
    const b = await loadPage('B')
    const all = blocks(5)
    askBlocks(a, all, all.map((block) => block.id))
    expect(b.host.isPaperReaderBlockQueueActiveElsewhere(DOC_ID)).toBe(true)
    expect(a.host.isPaperReaderBlockQueueActiveElsewhere(DOC_ID)).toBe(false)
    b.host.stopAllPaperReaderTranslation(DOC_ID)
    syncTabs()
    for (const id of ['b1', 'b2', 'b3']) latest('A', id).resolve({ translations: { [id]: `译 ${id}` } })
    await tick()
    expect(pending).toHaveLength(3)
    expect(a.runner.getSnapshot(DOC_ID).isTranslatingBlocks).toBe(false)
    a.runner.translateBlocks(DOC_ID, ['b4'], CONFIG)
    expect(callsFor('A').map((call) => call.id)).toEqual(['b1', 'b2', 'b3', 'b4'])
    await succeed('A', 'b4')
    expect(b.host.isPaperReaderBlockQueueActiveElsewhere(DOC_ID)).toBe(false)
  })
  it('clears the queue when the shared window leaves the page', async () => {
    const a = await loadPage('A')
    const b = await loadPage('B')
    askBlocks(a, blocks(3), ['b1', 'b2'])
    expect(b.host.isPaperReaderBlockQueueActiveElsewhere(DOC_ID)).toBe(true)
    window.dispatchEvent(new Event('pagehide'))
    expect(b.host.isPaperReaderBlockQueueActiveElsewhere(DOC_ID)).toBe(false)
  })
  it('skips a block another page failed before dispatching it in the run', async () => {
    const a = await loadPage('A')
    const b = await loadPage('B')
    const all = blocks(4)
    startFullText(a, all)
    askBlocks(b, all, ['b4'])
    latest('B', 'b4').reject(new b.ApiError('upstream busy', 502, 'Bad Gateway'))
    await tick()
    expect(a.run.readPaperReaderTranslationRun(DOC_ID)?.failures.b4).toBeDefined()
    syncTabs()
    await succeed('A', 'b1')
    await succeed('A', 'b2')
    await succeed('A', 'b3')
    expect(callsFor('A').map((call) => call.id)).toEqual(['b1', 'b2', 'b3'])
    expect(a.runner.getSnapshot(DOC_ID)).toMatchObject({ isTranslating: false, activeCount: 0 })
    expect(a.runner.getSnapshot(DOC_ID).blockFailures.b4).toBeDefined()
    expect(a.host.hasPaperReaderTranslationRun(DOC_ID)).toBe(false)
  })
  it('lets the other page retry a failed block without resending it from the run', async () => {
    const a = await loadPage('A')
    const b = await loadPage('B')
    const all = blocks(4)
    startFullText(a, all)
    askBlocks(b, all, ['b4'])
    latest('B', 'b4').reject(new b.ApiError('upstream busy', 502, 'Bad Gateway'))
    await tick()
    syncTabs()
    expect(a.run.readPaperReaderTranslationRun(DOC_ID)?.failures.b4).toBeDefined()
    b.runner.translateBlocks(DOC_ID, ['b4'], CONFIG)
    expect(callsFor('B', 'b4')).toHaveLength(2)
    expect(callsFor('A', 'b4')).toHaveLength(0)
    await succeed('B', 'b4')
    expect(a.run.readPaperReaderTranslationRun(DOC_ID)?.failures).toEqual({})
    await succeed('A', 'b1')
    await succeed('A', 'b2')
    await succeed('A', 'b3')
    expect(callsFor('A').map((call) => call.id)).toEqual(['b1', 'b2', 'b3'])
    expect(callsFor('B', 'b4')).toHaveLength(2)
  })
  it('sends a block that failed before the run again when full-text translation starts', async () => {
    const a = await loadPage('A')
    const b = await loadPage('B')
    const all = blocks(4)
    askBlocks(b, all, ['b4'])
    latest('B', 'b4').reject(new b.ApiError('upstream busy', 502, 'Bad Gateway'))
    await tick()

    startFullText(a, all)
    // A later result on the other page shares that result only, not the failure the reader chose to retry.
    b.runner.translateBlocks(DOC_ID, ['b3'], CONFIG)
    await succeed('B', 'b3')
    syncTabs()
    expect(a.run.readPaperReaderTranslationRun(DOC_ID)?.failures).toEqual({})
    for (const id of ['b1', 'b2', 'b3', 'b4']) await succeed('A', id)
    expect(callsFor('A').map((call) => call.id)).toEqual(['b1', 'b2', 'b3', 'b4'])
  })
})
