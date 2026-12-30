import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocaleI18n } from '../test/localeI18n'
import { ApiError, toApiError } from '../services/api/client'
import { PaperReaderTranslationRunner, paperReaderTranslationRunner } from './paperReaderTranslationRunner'
import { localizeTranslationFailure, type TranslationFailure } from './translationFailure'

const mockGeneratePaperReaderTranslations = vi.fn()
const mockRetranslatePaperReaderBlock = vi.fn()

vi.mock('../services/api', () => ({
  apiService: {
    generatePaperReaderTranslations: (...args: unknown[]) => mockGeneratePaperReaderTranslations(...args),
    retranslatePaperReaderBlock: (...args: unknown[]) => mockRetranslatePaperReaderBlock(...args),
  },
}))

/** The sentence a reader sees for the snapshot's error. */
function errorText(documentId?: string): string {
  const error = paperReaderTranslationRunner.getSnapshot(documentId).error
  if (!error) return ''
  if ('agent' in error) return error.retry ? `${error.agent} ${error.retry}` : error.agent
  const reason = error.key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(error.values?.[name] ?? ''))
  return error.retry ? `${reason} ${error.retry}` : reason
}

const RUN_RETRY = 'Retry with "Full-text translation" or "Continue translation" in the title row.'
const daemonOffline =
  "The Skiplec daemon is not running at http://host.docker.internal:8788 (ConnectError: [Errno 111] Connection refused). Start it on the host with 'npm run -s skiplec -- daemon start'."
const quotaExhausted = "Agent Provider 'Claude Code' exhausted its quota: usage limit reached."

function gatewayFailure(status: number, code: string, message: string) {
  return toApiError(
    new Response(JSON.stringify({ error: { code, message }, detail: message }), {
      status,
      statusText: 'Error',
      headers: { 'Content-Type': 'application/json' },
    }),
  )
}

describe('paperReaderTranslationRunner', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    paperReaderTranslationRunner.resetForTest()
  })

  it('stops retrying and explains how to recover when the selected provider is gone', async () => {
    mockGeneratePaperReaderTranslations.mockRejectedValue(new ApiError('Unknown endpoint: mine', 404, 'Not Found'))
    paperReaderTranslationRunner.start({
      document: { id: 'doc', taskId: 'task', fileName: 'paper.md' },
      blocks: [{ id: 'b1', text: 'Text' }],
      initialTranslations: {},
      model: 'm',
      provider: 'mine',
    })
    try {
      await vi.waitFor(() =>
        expect(errorText()).toBe('This model endpoint is unavailable. Refresh the page and select another endpoint.'),
      )
      expect(paperReaderTranslationRunner.getSnapshot().isTranslating).toBe(false)
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledOnce()
    } finally {
      paperReaderTranslationRunner.resetForTest()
    }
  })

  it.each([
    ['endpoint_missing', 'Endpoint mine no longer exists. Choose another endpoint.'],
    ['endpoint_disabled', 'Endpoint mine is disabled. Enable it or choose another endpoint.'],
  ])('stops after a 422 %s rejection without sending the remaining blocks', async (code, message) => {
    mockGeneratePaperReaderTranslations.mockRejectedValue(
      new ApiError('x', 422, 'Unprocessable Entity', { code, message, endpoint_id: 'mine', model: null }),
    )
    paperReaderTranslationRunner.start({
      document: { id: 'doc', taskId: 'task', fileName: 'paper.md' },
      blocks: [
        { id: 'b1', text: 'One.' },
        { id: 'b2', text: 'Two.' },
        { id: 'b3', text: 'Three.' },
        { id: 'b4', text: 'Four.' },
      ],
      initialTranslations: {},
      model: 'm',
      provider: 'mine',
    })
    try {
      await vi.waitFor(() =>
        expect(errorText()).toBe('This model endpoint is unavailable. Refresh the page and select another endpoint.'),
      )
      expect(paperReaderTranslationRunner.getSnapshot().isTranslating).toBe(false)
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledOnce()
    } finally {
      paperReaderTranslationRunner.resetForTest()
    }
  })

  it.each([
    ['an insufficient balance rejection', new ApiError('negative balance', 402, 'Payment Required'), 402],
    ['a permission rejection', new ApiError('model not on the list', 403, 'Forbidden'), 403],
  ])('stops after %s and never requeues automatically', async (_name, rejection) => {
    vi.useFakeTimers()
    try {
      mockGeneratePaperReaderTranslations.mockRejectedValue(rejection)
      paperReaderTranslationRunner.start({
        document: { id: 'doc', taskId: 'task', fileName: 'paper.md' },
        blocks: [{ id: 'b1', text: 'Text' }],
        initialTranslations: {},
        model: 'm',
        provider: 'builtin',
      })
      await vi.advanceTimersByTimeAsync(50)
      expect(paperReaderTranslationRunner.getSnapshot().isTranslating).toBe(false)
      expect(errorText()).toMatch(/Retry with "Full-text translation" or "Continue translation" in the title row\.$/)
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledOnce()

      // The failed attempt never requeues itself, whatever the wait.
      await vi.advanceTimersByTimeAsync(30_000)
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledOnce()

      // The explicit retry (the full-text button) re-queues the missing block.
      paperReaderTranslationRunner.start({
        document: { id: 'doc', taskId: 'task', fileName: 'paper.md' },
        blocks: [{ id: 'b1', text: 'Text' }],
        initialTranslations: {},
        model: 'm',
        provider: 'builtin',
      })
      await vi.advanceTimersByTimeAsync(50)
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
      paperReaderTranslationRunner.resetForTest()
    }
  })

  it('stops after an unconfigured-provider rejection without claiming a charge', async () => {
    vi.useFakeTimers()
    try {
      mockGeneratePaperReaderTranslations.mockRejectedValue(
        new ApiError('The platform model service is not configured yet. Please contact the administrator.', 503, 'Service Unavailable'),
      )
      paperReaderTranslationRunner.start({
        document: { id: 'doc', taskId: 'task', fileName: 'paper.md' },
        blocks: [{ id: 'b1', text: 'Text' }],
        initialTranslations: {},
        model: 'm',
        provider: 'builtin',
      })
      await vi.advanceTimersByTimeAsync(50)

      const error = errorText()
      expect(error).toContain('the Endpoint is not configured yet')
      expect(error).toMatch(/Retry with "Full-text translation" or "Continue translation" in the title row\.$/)
      expect(error).not.toMatch(/may already be billed/)
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      paperReaderTranslationRunner.resetForTest()
    }
  })

  it.each([
    [
      'daemon offline',
      503,
      'provider_unavailable',
      daemonOffline,
      'Skiplec daemon 未在 http://host.docker.internal:8788 运行',
      '请在宿主机运行 npm run -s skiplec -- daemon start 启动它',
    ],
    [
      'quota exhausted',
      429,
      'provider_quota_exhausted',
      quotaExhausted,
      'Agent Provider“Claude Code”额度已用完',
      '请等待额度重置，或选择其他模型',
    ],
  ])(
    'stops dispatching after an external Agent %s failure and explains how to recover',
    async (_name, status, code, message, zhReason, zhStep) => {
      mockGeneratePaperReaderTranslations.mockRejectedValue(await gatewayFailure(status, code, message))
      paperReaderTranslationRunner.start({
        document: { id: 'doc', taskId: 'task', fileName: 'paper.md' },
        blocks: [
          { id: 'b1', text: 'First.' },
          { id: 'b2', text: 'Second.' },
          { id: 'b3', text: 'Third.' },
        ],
        initialTranslations: {},
        model: 'm',
        provider: 'builtin',
      })

      await vi.waitFor(() => expect(paperReaderTranslationRunner.getSnapshot().isTranslating).toBe(false))
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledOnce()
      const snapshot = paperReaderTranslationRunner.getSnapshot()
      const failure = snapshot.error
      expect(failure).toEqual({ agent: message, retry: RUN_RETRY })
      expect(snapshot.blockFailures.b1).toEqual({ agent: message, retry: RUN_RETRY })
      if (!failure) throw new Error('expected an Agent translation failure')
      const zh = createLocaleI18n('zh')
      const translated = localizeTranslationFailure(failure, (key, options) => zh.t(key, options))
      expect(translated).toContain(zhReason)
      expect(translated).toContain(zhStep)
      expect(translated).not.toMatch(/可能已计费/)
    },
  )

  it('stops after three consecutive 503s and keeps the may-already-be-billed warning', async () => {
    mockGeneratePaperReaderTranslations.mockRejectedValue(new ApiError('upstream busy', 503, 'Service Unavailable'))
    paperReaderTranslationRunner.start({
      document: { id: 'doc', taskId: 'task', fileName: 'paper.md' },
      blocks: [
        { id: 'b1', text: 'First.' },
        { id: 'b2', text: 'Second.' },
        { id: 'b3', text: 'Third.' },
        { id: 'b4', text: 'Fourth.' },
      ],
      initialTranslations: {},
      model: 'm',
      provider: 'builtin',
    })
    await vi.waitFor(() => expect(errorText()).toMatch(/may already be billed/))

    expect(paperReaderTranslationRunner.getSnapshot().isTranslating).toBe(false)
    expect(paperReaderTranslationRunner.getSnapshot().error?.retry).toBe(
      'Retry with "Full-text translation" or "Continue translation" in the title row.',
    )
    expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(3)
  })

  it('stops after an uncertain network failure without requeueing', async () => {
    vi.useFakeTimers()
    try {
      mockGeneratePaperReaderTranslations.mockRejectedValue(new TypeError('fetch failed'))
      paperReaderTranslationRunner.start({
        document: { id: 'doc', taskId: 'task', fileName: 'paper.md' },
        blocks: [{ id: 'b1', text: 'Text' }],
        initialTranslations: {},
        model: 'm',
        provider: 'builtin',
      })
      await vi.advanceTimersByTimeAsync(50)
      expect(paperReaderTranslationRunner.getSnapshot().isTranslating).toBe(false)
      expect(errorText()).toContain('network failure: fetch failed.')
      await vi.advanceTimersByTimeAsync(30_000)
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      paperReaderTranslationRunner.resetForTest()
    }
  })

  it('keeps in-flight passages going for three seconds after beforeunload aborts network requests', async () => {
    vi.useFakeTimers()
    try {
      const rejections: Array<(reason: Error) => void> = []
      mockGeneratePaperReaderTranslations.mockImplementation(
        () => new Promise((_resolve, reject) => rejections.push(reject)),
      )
      paperReaderTranslationRunner.start({
        document: { id: 'doc', taskId: 'task', fileName: 'paper.md' },
        blocks: [
          { id: 'b1', text: 'First.' },
          { id: 'b2', text: 'Second.' },
          { id: 'b3', text: 'Third.' },
        ],
        initialTranslations: {},
        priorityBlockIds: ['b1', 'b2', 'b3'],
        model: 'm',
        provider: 'builtin',
      })
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(3)
      window.dispatchEvent(new Event('beforeunload'))
      rejections.forEach((reject) => reject(new TypeError('Failed to fetch')))

      await vi.advanceTimersByTimeAsync(2_500)
      expect(paperReaderTranslationRunner.getSnapshot()).toMatchObject({
        isTranslating: true,
        activeCount: 3,
      })
      expect(Object.keys(paperReaderTranslationRunner.getSnapshot().blockFailures)).toEqual([])
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
      paperReaderTranslationRunner.resetForTest()
    }
  })

  it('ends a full-text run three seconds after beforeunload when the page stays open', async () => {
    vi.useFakeTimers()
    try {
      const rejections: Array<(reason: Error) => void> = []
      mockGeneratePaperReaderTranslations.mockImplementation(
        () => new Promise((_resolve, reject) => rejections.push(reject)),
      )
      paperReaderTranslationRunner.start({
        document: { id: 'doc', taskId: 'task', fileName: 'paper.md' },
        blocks: [
          { id: 'b1', text: 'First.' },
          { id: 'b2', text: 'Second.' },
          { id: 'b3', text: 'Third.' },
        ],
        initialTranslations: {},
        priorityBlockIds: ['b1', 'b2', 'b3'],
        model: 'm',
        provider: 'builtin',
      })
      window.dispatchEvent(new Event('beforeunload'))
      rejections.forEach((reject) => reject(new TypeError('Failed to fetch')))

      await vi.advanceTimersByTimeAsync(2_999)
      expect(paperReaderTranslationRunner.getSnapshot().isTranslating).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      expect(paperReaderTranslationRunner.getSnapshot().isTranslating).toBe(false)
      expect(errorText()).toContain('network failure: Failed to fetch.')
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
      paperReaderTranslationRunner.resetForTest()
    }
  })

  it('stops immediately when the reader stops during the beforeunload wait', async () => {
    vi.useFakeTimers()
    try {
      const rejections: Array<(reason: Error) => void> = []
      mockGeneratePaperReaderTranslations.mockImplementation(
        () => new Promise((_resolve, reject) => rejections.push(reject)),
      )
      paperReaderTranslationRunner.start({
        document: { id: 'doc', taskId: 'task', fileName: 'paper.md' },
        blocks: [
          { id: 'b1', text: 'First.' },
          { id: 'b2', text: 'Second.' },
          { id: 'b3', text: 'Third.' },
        ],
        initialTranslations: {},
        priorityBlockIds: ['b1', 'b2', 'b3'],
        model: 'm',
        provider: 'builtin',
      })
      window.dispatchEvent(new Event('beforeunload'))
      rejections.forEach((reject) => reject(new TypeError('Failed to fetch')))
      await vi.advanceTimersByTimeAsync(1_000)

      paperReaderTranslationRunner.stop('doc')
      expect(paperReaderTranslationRunner.getSnapshot()).toMatchObject({
        isTranslating: false,
        activeCount: 0,
        error: null,
      })
      expect(Object.keys(paperReaderTranslationRunner.getSnapshot().blockFailures)).toEqual([])
      await vi.advanceTimersByTimeAsync(5_000)
      expect(paperReaderTranslationRunner.getSnapshot()).toMatchObject({
        isTranslating: false,
        activeCount: 0,
        error: null,
      })
      expect(Object.keys(paperReaderTranslationRunner.getSnapshot().blockFailures)).toEqual([])
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
      paperReaderTranslationRunner.resetForTest()
    }
  })

  it('keeps already fetched translations and stops when a later block fails', async () => {
    mockGeneratePaperReaderTranslations
      .mockImplementationOnce(async (_taskId, request) => ({
        translations: { [request.blocks[0].id]: 'translated b1' },
      }))
      .mockRejectedValue(new ApiError('cache write failed', 502, 'Bad Gateway'))
    paperReaderTranslationRunner.start({
      document: { id: 'doc', taskId: 'task', fileName: 'paper.md' },
      blocks: [
        { id: 'b1', text: 'First.' },
        { id: 'b2', text: 'Second.' },
      ],
      initialTranslations: {},
      model: 'm',
      provider: 'builtin',
    })
    await vi.waitFor(() => expect(paperReaderTranslationRunner.getSnapshot().isTranslating).toBe(false))
    const snapshot = paperReaderTranslationRunner.getSnapshot()
    expect(Object.keys(snapshot.blockFailures)).toEqual(['b2'])
    expect(snapshot.blockFailures.b2).toMatchObject({ values: { detail: expect.stringContaining('cache write failed') } })
    expect(snapshot.translations).toEqual({ b1: 'translated b1' })
    expect(snapshot.error).toMatchObject({ key: expect.stringContaining('Some passages could not be translated') })
    expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(2)
  })

  it('continues translation after subscribers detach and exposes progress to later subscribers', async () => {
    mockGeneratePaperReaderTranslations.mockImplementation(async (_taskId, request) => ({
      task_id: 'task-paper',
      file_name: 'paper.md',
      target_language: 'zh-CN',
      translations: {
        [request.blocks[0].id]: `translated ${request.blocks[0].id}`,
      },
    }))

    const unsubscribe = paperReaderTranslationRunner.subscribe(() => undefined)
    paperReaderTranslationRunner.start({
      document: { id: 'task-paper-paper.md', taskId: 'task-paper', fileName: 'paper.md' },
      blocks: [
        { id: 'p1-b1', text: 'First paragraph.' },
        { id: 'p1-b2', text: 'Second paragraph.' },
      ],
      initialTranslations: {},
      model: 'gpt-4o-mini',
      provider: 'research',
    })
    unsubscribe()

    await vi.waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(2)
    })

    const snapshots: Array<ReturnType<typeof paperReaderTranslationRunner.getSnapshot>> = []
    paperReaderTranslationRunner.subscribe((snapshot) => snapshots.push(snapshot))

    await vi.waitFor(() => {
      expect(snapshots.at(-1)).toMatchObject({
        documentId: 'task-paper-paper.md',
        isTranslating: false,
        queueCount: 0,
        activeCount: 0,
        translations: {
          'p1-b1': 'translated p1-b1',
          'p1-b2': 'translated p1-b2',
        },
      })
    })
  })

  it('keeps translations isolated for documents that reuse the same block ids', async () => {
    mockGeneratePaperReaderTranslations.mockImplementation(async (taskId, request) => ({
      task_id: taskId,
      file_name: request.file_name,
      target_language: 'zh-CN',
      translations: {
        [request.blocks[0].id]: `${taskId} translation`,
      },
    }))

    paperReaderTranslationRunner.start({
      document: { id: 'task-a-paper.md', taskId: 'task-a', fileName: 'paper.md' },
      blocks: [{ id: 'p1-b1', text: 'Same local block id in paper A.' }],
      initialTranslations: {},
      model: 'gpt-4o-mini',
      provider: 'research',
    })
    paperReaderTranslationRunner.start({
      document: { id: 'task-b-paper.md', taskId: 'task-b', fileName: 'paper.md' },
      blocks: [{ id: 'p1-b1', text: 'Same local block id in paper B.' }],
      initialTranslations: {},
      model: 'gpt-4o-mini',
      provider: 'research',
    })

    await vi.waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(2)
    })

    await vi.waitFor(() => {
      expect(paperReaderTranslationRunner.getSnapshot('task-a-paper.md').translations).toEqual({
        'p1-b1': 'task-a translation',
      })
      expect(paperReaderTranslationRunner.getSnapshot('task-b-paper.md').translations).toEqual({
        'p1-b1': 'task-b translation',
      })
    })
  })

  it('resumes only through an explicit start after a failure stopped the run', async () => {
    mockGeneratePaperReaderTranslations
      .mockRejectedValueOnce(new Error('old settings failure'))
      .mockImplementation(async (_taskId, request) => ({
        translations: {
          [request.blocks[0].id]: `translated ${request.blocks[0].id}`,
        },
      }))

    const document = { id: 'task-paper-paper.md', taskId: 'task-paper', fileName: 'paper.md' }
    paperReaderTranslationRunner.start({
      document,
      blocks: [{ id: 'p1-b1', text: 'Block included by old settings.' }],
      initialTranslations: {},
      model: 'gpt-4o-mini',
      provider: 'research',
    })

    await vi.waitFor(() => expect(errorText(document.id)).toContain('old settings failure'))
    expect(paperReaderTranslationRunner.getSnapshot(document.id).isTranslating).toBe(false)

    // A context refresh while stopped resumes nothing on its own.
    paperReaderTranslationRunner.setDocumentContext(
      document,
      [{ id: 'p1-b2', text: 'Block included by new settings.' }],
      {},
    )
    expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(1)

    // The explicit retry runs the queue built from the new settings.
    paperReaderTranslationRunner.start({
      document,
      blocks: [
        { id: 'p1-b1', text: 'Block included by old settings.' },
        { id: 'p1-b2', text: 'Block included by new settings.' },
      ],
      initialTranslations: {},
      model: 'gpt-4o-mini',
      provider: 'research',
    })

    await vi.waitFor(() => {
      expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(3)
    })

    expect(mockGeneratePaperReaderTranslations).toHaveBeenLastCalledWith(
      'task-paper',
      expect.objectContaining({
        blocks: [{ id: 'p1-b2', text: 'Block included by new settings.' }],
      }),
      { signal: expect.any(AbortSignal) },
    )
    expect(mockGeneratePaperReaderTranslations.mock.calls.map(([, request]) => request.blocks[0].id)).toEqual([
      'p1-b1',
      'p1-b1',
      'p1-b2',
    ])
  })

  it('forgets a document translation after it moved to the trash', () => {
    const document = { id: 'task-paper-paper.md', taskId: 'task-paper', fileName: 'paper.md' }
    paperReaderTranslationRunner.setDocumentContext(document, [{ id: 'p1-b1', text: 'First paragraph.' }], {
      'p1-b1': '已缓存译文',
    })
    expect(paperReaderTranslationRunner.getSnapshot(document.id).translations).toEqual({ 'p1-b1': '已缓存译文' })

    paperReaderTranslationRunner.clearTranslations(document.id)

    expect(paperReaderTranslationRunner.getSnapshot(document.id)).toMatchObject({
      documentId: document.id,
      translations: {},
      isTranslating: false,
      queueCount: 0,
      activeCount: 0,
    })
  })

  describe('blocks the reader asks for', () => {
    const document = { id: 'doc', taskId: 'task', fileName: 'paper.md' }
    const config = { model: 'm', provider: 'builtin' }
    const blocks = ['b1', 'b2', 'b3', 'b4', 'b5'].map((id) => ({ id, text: `Text ${id}` }))
    type Reply = { translations: Record<string, string> }
    let calls: Array<{ id: string; resolve: (reply: Reply) => void; reject: (error: Error) => void }>
    const snapshot = () => paperReaderTranslationRunner.getSnapshot(document.id)
    const succeed = async (id: string, text = `译 ${id}`) => {
      calls.find((call) => call.id === id)!.resolve({ translations: { [id]: text } })
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    const fail = async (id: string, error: Error = new ApiError('boom', 502, 'Bad Gateway')) => {
      calls.find((call) => call.id === id)!.reject(error)
      await new Promise((resolve) => setTimeout(resolve, 0))
    }

    beforeEach(() => {
      calls = []
      const hold = (id: string) =>
        new Promise<Reply>((resolve, reject) => {
          calls.push({ id, resolve, reject })
        })
      mockGeneratePaperReaderTranslations.mockImplementation((_task, request) => hold(request.blocks[0].id))
      mockRetranslatePaperReaderBlock.mockImplementation((_task, request) => hold(request.block.id))
      paperReaderTranslationRunner.setDocumentContext(document, blocks, {})
    })

    it('reports every asked block as busy at once, including the ones still waiting', () => {
      for (const id of ['b1', 'b2', 'b3', 'b4']) {
        paperReaderTranslationRunner.translateBlocks(document.id, [id], config)
      }

      expect(calls.map((call) => call.id)).toEqual(['b1', 'b2', 'b3'])
      expect([...snapshot().busyBlockIds].sort()).toEqual(['b1', 'b2', 'b3', 'b4'])
      expect(snapshot().isTranslating).toBe(false)
    })

    it('sends one request however often a busy block is asked for again', async () => {
      for (let click = 0; click < 5; click += 1) {
        paperReaderTranslationRunner.translateBlocks(document.id, ['b1'], config)
      }
      expect(calls).toHaveLength(1)

      await succeed('b1')
      expect(snapshot()).toMatchObject({ busyBlockIds: [], translations: { b1: '译 b1' } })
    })

    const ids = () => calls.map((call) => call.id)
    const askAll = () => {
      for (const id of ['b1', 'b2', 'b3', 'b4', 'b5']) {
        paperReaderTranslationRunner.translateBlocks(document.id, [id], config)
      }
    }

    it('sends waiting blocks in the order they were asked for', async () => {
      askAll()
      for (const id of ['b1', 'b2', 'b3']) await succeed(id)

      expect(ids()).toEqual(['b1', 'b2', 'b3', 'b4', 'b5'])
    })

    it.each([
      ['a server failure', new ApiError('boom', 500, 'Internal Server Error')],
      ['a gateway failure', new ApiError('boom', 502, 'Bad Gateway')],
      ['a rejected block', new ApiError('boom', 422, 'Unprocessable Entity')],
    ])('marks only the failed block after %s and keeps sending the waiting ones', async (_name, rejection) => {
      askAll()

      await fail('b1', rejection)
      expect(Object.keys(snapshot().blockFailures)).toEqual(['b1'])
      expect([...snapshot().busyBlockIds].sort()).toEqual(['b2', 'b3', 'b4', 'b5'])
      expect(errorText(document.id)).toMatch(/Retry from the failure notice after the passage\.$/)

      for (const id of ['b2', 'b3', 'b4', 'b5']) await succeed(id)
      expect(ids()).toEqual(['b1', 'b2', 'b3', 'b4', 'b5'])
      expect(Object.keys(snapshot().translations).sort()).toEqual(['b2', 'b3', 'b4', 'b5'])
      expect(snapshot().busyBlockIds).toEqual([])
      expect(Object.keys(snapshot().blockFailures)).toEqual(['b1'])
      expect(errorText(document.id)).toContain('boom.')

      paperReaderTranslationRunner.translateBlocks(document.id, ['b1'], config)
      expect(snapshot()).toMatchObject({ blockFailures: {}, busyBlockIds: ['b1'], error: null })
    })

    const sharedCauses: Array<[string, Error]> = [
      ['an insufficient balance', new ApiError('negative balance', 402, 'Payment Required')],
      ['a model the account may not call', new ApiError('model not on the list', 403, 'Forbidden')],
      ['a rejected model name', new ApiError('Model is required', 400, 'Bad Request')],
      ['an expired sign-in', new ApiError('token expired', 401, 'Unauthorized')],
      ['a missing provider', new ApiError('Unknown endpoint: mine', 404, 'Not Found')],
      ['an unconfigured provider', new ApiError('The service is not configured yet.', 503, 'Service Unavailable')],
      ['a network failure', new TypeError('fetch failed')],
    ]

    it.each(sharedCauses)('leaves the waiting blocks untranslated after %s', async (_name, rejection) => {
      askAll()

      await fail('b1', rejection)
      expect(Object.keys(snapshot().blockFailures)).toEqual(['b1'])
      expect([...snapshot().busyBlockIds].sort()).toEqual(['b2', 'b3'])
      expect(snapshot().queueCount).toBe(0)

      await succeed('b2')
      await succeed('b3')
      expect(ids()).toEqual(['b1', 'b2', 'b3'])
      expect(snapshot().busyBlockIds).toEqual([])
      expect(Object.keys(snapshot().blockFailures)).toEqual(['b1'])

      // A block that was never sent is asked for like any other.
      paperReaderTranslationRunner.translateBlocks(document.id, ['b4'], config)
      expect(ids()).toEqual(['b1', 'b2', 'b3', 'b4'])
    })

    it('keeps a dismissed failure away while the other requests answer', async () => {
      paperReaderTranslationRunner.translateBlocks(document.id, ['b1', 'b2'], config)
      await fail('b1')

      paperReaderTranslationRunner.dismissError(document.id)
      await succeed('b2')

      expect(snapshot().error).toBeNull()
      expect(Object.keys(snapshot().blockFailures)).toEqual(['b1'])
    })

    it('treats an answer without the asked translation as a failure beside the block only', async () => {
      paperReaderTranslationRunner.translateBlocks(document.id, ['b1'], config)
      await succeed('b1', '   ')

      expect(snapshot().error).toBeNull()
      expect(snapshot().busyBlockIds).toEqual([])
      expect(snapshot().blockFailures.b1).toEqual({ key: 'Translation model returned empty content' })
    })

    it('moves an asked block to the front of a full-text run', async () => {
      paperReaderTranslationRunner.start({ document, blocks, initialTranslations: {}, ...config })
      expect(calls.map((call) => call.id)).toEqual(['b1'])
      expect(snapshot().busyBlockIds).toEqual(['b1'])

      paperReaderTranslationRunner.translateBlocks(document.id, ['b4'], config)

      expect(calls.map((call) => call.id)).toEqual(['b1', 'b4'])
      expect([...snapshot().busyBlockIds].sort()).toEqual(['b1', 'b4'])
    })

    const clickDuringRun = () => {
      paperReaderTranslationRunner.start({ document, blocks, initialTranslations: {}, ...config })
      for (const id of ['b2', 'b3', 'b4', 'b5']) {
        paperReaderTranslationRunner.translateBlocks(document.id, [id], config)
      }
    }

    it('stops the full-text run at a fatal block and drops the clicked blocks still waiting', async () => {
      clickDuringRun()

      await fail('b2', new ApiError('negative balance', 402, 'Payment Required'))
      expect(snapshot().isTranslating).toBe(false)
      expect(Object.keys(snapshot().blockFailures)).toEqual(['b2'])
      expect(snapshot().busyBlockIds).toEqual(['b3'])
      expect(errorText(document.id)).toMatch(
        /Retry with "Full-text translation" or "Continue translation" in the title row\.$/,
      )

      await succeed('b3')
      expect(ids()).toEqual(['b1', 'b2', 'b3'])
      expect(snapshot().translations).toEqual({ b3: '译 b3' })
      expect(snapshot().busyBlockIds).toEqual([])
      expect(Object.keys(snapshot().blockFailures)).toEqual(['b2'])
      expect(snapshot().queueCount).toBe(0)
    })

    it('stops the full-text run after three consecutive gateway failures and finishes the clicked blocks', async () => {
      clickDuringRun()

      await fail('b2')
      expect(snapshot().isTranslating).toBe(true)
      await fail('b3')
      expect(snapshot().isTranslating).toBe(true)
      await fail('b4')
      expect(snapshot().isTranslating).toBe(false)
      expect(errorText(document.id)).toMatch(
        /Retry with "Full-text translation" or "Continue translation" in the title row\.$/,
      )
      expect(snapshot().busyBlockIds).toEqual(['b5'])

      await succeed('b5')
      expect(ids()).toEqual(['b1', 'b2', 'b3', 'b4', 'b5'])
      expect(snapshot().translations).toEqual({ b5: '译 b5' })
      expect(ids().length).toBe(5)
    })

    it('keeps the clicked requests in flight and drops the waiting ones when every block would fail', async () => {
      clickDuringRun()

      await fail('b2', new ApiError('negative balance', 402, 'Payment Required'))
      expect(snapshot().isTranslating).toBe(false)
      expect(snapshot().queueCount).toBe(0)
      expect(Object.keys(snapshot().blockFailures)).toEqual(['b2'])
      expect(snapshot().busyBlockIds).toEqual(['b3'])

      await succeed('b3')
      expect(ids()).toEqual(['b1', 'b2', 'b3'])
      expect(snapshot().translations).toEqual({ b3: '译 b3' })
      expect(snapshot().busyBlockIds).toEqual([])
      expect(Object.keys(snapshot().blockFailures)).toEqual(['b2'])
    })

    it('ends a full-text run at its own rejected block without asking for the rest', async () => {
      paperReaderTranslationRunner.start({ document, blocks, initialTranslations: {}, ...config })

      await fail('b1', new ApiError('negative balance', 402, 'Payment Required'))

      expect(ids()).toEqual(['b1'])
      expect(snapshot().isTranslating).toBe(false)
      expect(Object.keys(snapshot().blockFailures)).toEqual(['b1'])
      expect(snapshot().busyBlockIds).toEqual([])
      expect(snapshot().queueCount).toBe(0)
      expect(errorText(document.id)).toMatch(
        /Retry with "Full-text translation" or "Continue translation" in the title row\.$/,
      )
    })

    it('keeps the old translation and marks the block when retranslating fails', async () => {
      paperReaderTranslationRunner.replaceTranslations(document.id, { b1: '旧译文' })
      paperReaderTranslationRunner.retranslateBlock(document.id, 'b1', config)
      paperReaderTranslationRunner.retranslateBlock(document.id, 'b1', config)
      expect(calls).toHaveLength(1)
      expect(snapshot().busyBlockIds).toEqual(['b1'])

      await fail('b1')
      expect(snapshot()).toMatchObject({ translations: { b1: '旧译文' }, busyBlockIds: [] })
      expect(Object.keys(snapshot().blockFailures)).toEqual(['b1'])
      // The same cached text arriving again leaves the mark; new text clears it.
      paperReaderTranslationRunner.replaceTranslations(document.id, { b1: '旧译文' })
      expect(Object.keys(snapshot().blockFailures)).toEqual(['b1'])
      paperReaderTranslationRunner.replaceTranslations(document.id, { b1: '新译文' })
      expect(Object.keys(snapshot().blockFailures)).toEqual([])
    })

    it.each([
      ['another request', () => succeed('b1', '译 b1').then(() => undefined)],
      ['a saved read', async () => paperReaderTranslationRunner.replaceTranslations(document.id, { b2: '译 b2', b4: '译 b4' })],
    ])('stops the progress of waiting and in-flight blocks whose translation arrives with %s', async (name, arrive) => {
      paperReaderTranslationRunner.translateBlocks(document.id, ['b1', 'b2', 'b3', 'b4', 'b5'], config)
      if (name === 'another request') {
        calls.find((call) => call.id === 'b1')!.resolve({ translations: { b1: '译 b1', b2: '译 b2', b4: '译 b4' } })
      }
      await arrive()

      expect(snapshot().busyBlockIds).not.toContain('b2')
      expect(snapshot().busyBlockIds).not.toContain('b4')
      expect(snapshot().busyBlockIds).toEqual(expect.arrayContaining(['b3', 'b5']))

      // A later failure marks only the blocks that still have no translation.
      await fail('b2')
      await fail('b3')
      expect(snapshot().blockFailures.b2).toBeUndefined()
      expect(snapshot().blockFailures.b4).toBeUndefined()
      expect(snapshot().blockFailures.b3).toBeDefined()
    })

    it.each([
      ['a rejected balance', new ApiError('negative balance', 402, 'Payment Required')],
      ['a permission rejection', new ApiError('model not on the list', 403, 'Forbidden')],
      ['an unconfigured provider', new ApiError('not configured', 503, 'Service Unavailable')],
      ['a server failure', new ApiError('upstream busy', 500, 'Internal Server Error')],
      ['a network failure', new TypeError('fetch failed')],
    ])('points at the retranslate button after %s of a retranslation', async (_name, rejection) => {
      paperReaderTranslationRunner.replaceTranslations(document.id, { b1: '旧译文' })
      paperReaderTranslationRunner.retranslateBlock(document.id, 'b1', config)

      await fail('b1', rejection)

      expect(errorText(document.id)).toMatch(/Retry with the retranslate button beside the translation\.$/)
      expect(errorText(document.id)).not.toMatch(/failure notice|title row/)
    })

    it('keeps results for the paper that asked, while another paper is on screen', async () => {
      paperReaderTranslationRunner.replaceTranslations(document.id, { b1: '旧译文' })
      paperReaderTranslationRunner.retranslateBlock(document.id, 'b1', config)
      paperReaderTranslationRunner.translateBlocks(document.id, ['b2'], config)
      paperReaderTranslationRunner.setDocumentContext({ id: 'other', taskId: 'other', fileName: 'other.md' }, blocks, {})

      await succeed('b1', '新译文')
      await fail('b2')

      expect(snapshot()).toMatchObject({ translations: { b1: '新译文' } })
      expect(Object.keys(snapshot().blockFailures)).toEqual(['b2'])
      expect(paperReaderTranslationRunner.getSnapshot('other')).toMatchObject({ translations: {}, blockFailures: {} })
    })

    it('drops answers that arrive after the translations moved to the trash', async () => {
      paperReaderTranslationRunner.replaceTranslations(document.id, { b1: '旧译文' })
      paperReaderTranslationRunner.retranslateBlock(document.id, 'b1', config)
      paperReaderTranslationRunner.translateBlocks(document.id, ['b2'], config)

      paperReaderTranslationRunner.clearTranslations(document.id)
      await succeed('b1')
      await succeed('b2')

      expect(snapshot()).toMatchObject({ translations: {}, busyBlockIds: [], blockFailures: {} })
    })

    it('keeps the old translation and puts a rejected retranslation reason only beside the block', async () => {
      paperReaderTranslationRunner.replaceTranslations(document.id, { b1: '旧译文' })
      paperReaderTranslationRunner.retranslateBlock(document.id, 'b1', config)
      await fail(
        'b1',
        new ApiError('Translation model refused to translate', 502, 'Bad Gateway', {
          code: 'translation_rejected',
          message: 'Translation model refused to translate',
        }),
      )

      expect(snapshot().translations).toEqual({ b1: '旧译文' })
      expect(snapshot().blockFailures).toEqual({ b1: { key: 'Translation model refused to translate' } })
      expect(snapshot().error).toBeNull()
      expect(snapshot().busyBlockIds).toEqual([])
    })
  })

  it('keeps every error sentence the runner produces in both locale catalogs', async () => {
    const locale = (language: string) =>
      JSON.parse(
        readFileSync(resolve(process.cwd(), `frontend/public/locales/${language}/translation.json`), 'utf8'),
      ) as Record<string, string>
    const zh = locale('zh')
    const en = locale('en')
    const document = { id: 'locale-doc', taskId: 'task', fileName: 'paper.md' }
    const config = { model: 'm', provider: 'builtin' }
    const reject = (error: unknown) => () => {
      throw error
    }
    const rejectedMessages = [
      'Translation model returned empty content',
      'Translation model truncated the reply',
      'Translation model refused to translate',
      'Translation model answered instead of translating',
      'Translation did not keep the formulas intact',
    ]
    type Flow = 'full-text' | 'block' | 'retranslate'
    const failures: Array<[string, (flow: Flow) => () => unknown]> = [
      ['an empty reply', () => () => ({ translations: {} })],
      ['a network failure', () => reject(new TypeError('fetch failed'))],
      ['an insufficient balance', () => reject(new ApiError('negative balance', 402, 'Payment Required'))],
      ['a forbidden model', () => reject(new ApiError('model not on the list', 403, 'Forbidden'))],
      ['a rejected block', () => reject(new ApiError('text too long', 422, 'Unprocessable Entity'))],
      [
        'an unconfigured provider',
        () => reject(new ApiError('The service is not configured yet.', 503, 'Service Unavailable')),
      ],
      ['a server failure', () => reject(new ApiError('chunk 2 failed', 502, 'Bad Gateway'))],
      ['a missing Endpoint', () => reject(new ApiError('Unknown endpoint: mine', 404, 'Not Found'))],
      ...rejectedMessages.map((message): [string, (flow: Flow) => () => unknown] => [
        message,
        (flow) =>
          flow === 'retranslate'
            ? reject(
                new ApiError(message, 502, 'Bad Gateway', {
                  code: 'translation_rejected',
                  message,
                }),
              )
            : () => ({ translations: {}, failures: { b1: message } }),
      ]),
    ]
    const flows: Flow[] = ['full-text', 'block', 'retranslate']
    const keys = new Set<string>()
    const collect = () => {
      const snapshot = paperReaderTranslationRunner.getSnapshot(document.id)
      const add = (failure: TranslationFailure) => {
        if ('agent' in failure) {
          if (failure.retry) keys.add(failure.retry)
          return
        }
        keys.add(failure.key)
        if (failure.retry) keys.add(failure.retry)
      }
      if (snapshot.error) add(snapshot.error)
      for (const failure of Object.values(snapshot.blockFailures)) add(failure)
    }

    for (const flow of flows) {
      for (const [, failureFor] of failures) {
        paperReaderTranslationRunner.resetForTest()
        const fail = failureFor(flow)
        const reply = async () => fail()
        mockGeneratePaperReaderTranslations.mockImplementation(reply)
        mockRetranslatePaperReaderBlock.mockImplementation(reply)
        paperReaderTranslationRunner.setDocumentContext(document, [{ id: 'b1', text: 'Text' }], {})
        if (flow === 'full-text') {
          paperReaderTranslationRunner.start({
            document,
            blocks: [{ id: 'b1', text: 'Text' }],
            initialTranslations: {},
            ...config,
          })
        } else if (flow === 'block') {
          paperReaderTranslationRunner.translateBlocks(document.id, ['b1'], config)
        } else {
          paperReaderTranslationRunner.replaceTranslations(document.id, { b1: '旧译文' })
          paperReaderTranslationRunner.retranslateBlock(document.id, 'b1', config)
        }

        await vi.waitFor(() => {
          const snapshot = paperReaderTranslationRunner.getSnapshot(document.id)
          expect(snapshot.error !== null || Object.keys(snapshot.blockFailures).length > 0).toBe(true)
        })
        collect()
      }
    }

    paperReaderTranslationRunner.resetForTest()
    const stopBlocks = ['b1', 'b2', 'b3'].map((id) => ({ id, text: `Text ${id}` }))
    mockGeneratePaperReaderTranslations.mockRejectedValue(new ApiError('chunk 2 failed', 502, 'Bad Gateway'))
    paperReaderTranslationRunner.setDocumentContext(document, stopBlocks, {})
    paperReaderTranslationRunner.start({
      document,
      blocks: stopBlocks,
      initialTranslations: {},
      ...config,
    })
    await vi.waitFor(() => {
      const snapshot = paperReaderTranslationRunner.getSnapshot(document.id)
      expect(snapshot.isTranslating).toBe(false)
      expect(snapshot.error).toMatchObject({ values: { status: 502 } })
    })
    collect()

    expect(keys.size).toBe(15)
    expect([...keys].filter((key) => !Object.hasOwn(zh, key))).toEqual([])
    expect([...keys].filter((key) => !Object.hasOwn(en, key))).toEqual([])
  })
})

describe('paperReaderTranslationRunner full-text failures', () => {
  const document = { id: 'doc', taskId: 'task', fileName: 'paper.md' }
  const config = { model: 'm', provider: 'builtin' }
  const blocks = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'].map((id) => ({ id, text: `Text ${id}` }))
  const snapshot = () => paperReaderTranslationRunner.getSnapshot(document.id)

  beforeEach(() => {
    vi.clearAllMocks()
    paperReaderTranslationRunner.resetForTest()
  })

  it('translates the other blocks when the model rejects one and reports its reason once', async () => {
    mockGeneratePaperReaderTranslations.mockImplementation(async (_taskId, request) => {
      const id = request.blocks[0].id
      if (id === 'b2') return { translations: {}, failures: { b2: 'Translation model refused to translate' } }
      return { translations: { [id]: `译 ${id}` } }
    })
    paperReaderTranslationRunner.start({
      document,
      blocks: blocks.slice(0, 3),
      initialTranslations: {},
      ...config,
    })

    await vi.waitFor(() => expect(snapshot().isTranslating).toBe(false))
    expect(mockGeneratePaperReaderTranslations.mock.calls.map(([, request]) => request.blocks[0].id)).toEqual([
      'b1',
      'b2',
      'b3',
    ])
    expect(snapshot().translations).toEqual({ b1: '译 b1', b3: '译 b3' })
    expect(snapshot().blockFailures).toEqual({ b2: { key: 'Translation model refused to translate' } })
    expect(snapshot().error).toEqual({
      key: 'Some passages could not be translated: {{failed}}. Each shows its reason; retry there.',
      values: { failed: 1 },
    })
  })

  it('stops eight background blocks after three consecutive model errors', async () => {
    const message = 'Translation model returned an error'
    mockGeneratePaperReaderTranslations.mockRejectedValue(new ApiError(message, 502, 'Bad Gateway'))
    paperReaderTranslationRunner.start({
      document,
      blocks: Array.from({ length: 8 }, (_, i) => ({ id: 'b' + (i + 1), text: 'Text ' + i })),
      initialTranslations: {},
      ...config,
    })

    await vi.waitFor(() => {
      expect(snapshot().isTranslating).toBe(false)
      expect(errorText(document.id)).toMatch(/server failure \(502\)/)
    })
    expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(3)
    expect(Object.keys(snapshot().blockFailures)).toEqual(['b1', 'b2', 'b3'])
    expect(snapshot().error).toMatchObject({ values: { detail: message + '.' } })
    expect(snapshot().error?.retry).toBe(
      'Retry with "Full-text translation" or "Continue translation" in the title row.',
    )
    expect(snapshot().translations).toEqual({})
  })

  it('zeroes the consecutive count after a successful block', async () => {
    mockGeneratePaperReaderTranslations.mockImplementation(async (_taskId, request) => {
      const id = request.blocks[0].id
      if (id === 'b3' || id === 'b6') return { translations: { [id]: `译 ${id}` } }
      throw new ApiError('gateway failed', 502, 'Bad Gateway')
    })
    paperReaderTranslationRunner.start({ document, blocks, initialTranslations: {}, ...config })

    await vi.waitFor(() => expect(snapshot().isTranslating).toBe(false))
    expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(6)
    expect(snapshot().translations).toEqual({ b3: '译 b3', b6: '译 b6' })
    expect(Object.keys(snapshot().blockFailures)).toEqual(['b1', 'b2', 'b4', 'b5'])
    expect(snapshot().error).toEqual({
      key: 'Some passages could not be translated: {{failed}}. Each shows its reason; retry there.',
      values: { failed: 4 },
    })
    expect(errorText(document.id)).not.toMatch(/server failure/)
  })

  it('leaves a failed retranslation out of the summary while its old translation stays', async () => {
    mockRetranslatePaperReaderBlock.mockRejectedValue(new ApiError('gateway failed', 502, 'Bad Gateway'))
    mockGeneratePaperReaderTranslations.mockResolvedValue({ translations: { b2: '译 b2' } })
    paperReaderTranslationRunner.setDocumentContext(document, blocks.slice(0, 2), { b1: '旧译文' })
    paperReaderTranslationRunner.retranslateBlock(document.id, 'b1', config)
    await vi.waitFor(() => expect(Object.keys(snapshot().blockFailures)).toEqual(['b1']))

    paperReaderTranslationRunner.start({
      document,
      blocks: blocks.slice(0, 2),
      initialTranslations: { b1: '旧译文' },
      ...config,
    })
    await vi.waitFor(() => expect(snapshot().translations).toEqual({ b1: '旧译文', b2: '译 b2' }))
    expect(snapshot().isTranslating).toBe(false)
    expect(snapshot().error).toBeNull()
    expect(Object.keys(snapshot().blockFailures)).toEqual(['b1'])
  })

  it('clears a failed block and the summary when the reader retries it successfully', async () => {
    let rejectSecond = true
    mockGeneratePaperReaderTranslations.mockImplementation(async (_taskId, request) => {
      const id = request.blocks[0].id
      if (id === 'b2' && rejectSecond) {
        return { translations: {}, failures: { b2: 'Translation model truncated the reply' } }
      }
      return { translations: { [id]: `译 ${id}` } }
    })
    paperReaderTranslationRunner.start({
      document,
      blocks: blocks.slice(0, 2),
      initialTranslations: {},
      ...config,
    })
    await vi.waitFor(() => expect(snapshot().isTranslating).toBe(false))
    expect(snapshot().blockFailures).toEqual({ b2: { key: 'Translation model truncated the reply' } })
    expect(snapshot().error).toMatchObject({ values: { failed: 1 } })

    rejectSecond = false
    paperReaderTranslationRunner.start({
      document,
      blocks: blocks.slice(0, 2),
      initialTranslations: {},
      ...config,
    })
    await vi.waitFor(() => expect(snapshot().translations).toEqual({ b1: '译 b1', b2: '译 b2' }))
    expect(snapshot().isTranslating).toBe(false)
    expect(snapshot().blockFailures).toEqual({})
    expect(snapshot().error).toBeNull()
    expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(3)
  })
})

describe('paperReaderTranslationRunner full snapshot replacement', () => {
  const document = { id: 'doc', taskId: 'task', fileName: 'paper.md' }
  const config = { model: 'm', provider: 'builtin' }
  const blocks = ['b1', 'b2', 'b3'].map((id) => ({ id, text: `Text ${id}` }))
  const snapshot = () => paperReaderTranslationRunner.getSnapshot(document.id)

  beforeEach(() => {
    vi.clearAllMocks()
    paperReaderTranslationRunner.resetForTest()
  })

  it('replaces the translations with the full snapshot it is given', () => {
    paperReaderTranslationRunner.setDocumentContext(document, blocks, { b1: '旧译 b1', b2: '旧译 b2' })

    paperReaderTranslationRunner.replaceTranslations(document.id, { b1: '旧译 b1', b3: '新译 b3' })

    expect(snapshot().translations).toEqual({ b1: '旧译 b1', b3: '新译 b3' })
  })

  it('clears the failure of a block whose translation changed and keeps the others', async () => {
    mockGeneratePaperReaderTranslations.mockRejectedValue(new ApiError('boom', 502, 'Bad Gateway'))
    mockRetranslatePaperReaderBlock.mockRejectedValue(new ApiError('boom', 502, 'Bad Gateway'))
    paperReaderTranslationRunner.setDocumentContext(document, blocks, { b1: '旧译 b1' })
    paperReaderTranslationRunner.translateBlocks(document.id, ['b2', 'b3'], config)
    paperReaderTranslationRunner.retranslateBlock(document.id, 'b1', config)
    await vi.waitFor(() => expect(Object.keys(snapshot().blockFailures).sort()).toEqual(['b1', 'b2', 'b3']))

    paperReaderTranslationRunner.replaceTranslations(document.id, { b1: '旧译 b1', b3: '新译 b3' })

    expect(snapshot().translations).toEqual({ b1: '旧译 b1', b3: '新译 b3' })
    expect(Object.keys(snapshot().blockFailures).sort()).toEqual(['b1', 'b2'])
  })

  it('lets an in-flight full-text request finish and sends no extra request for the replacement', async () => {
    type Reply = { translations: Record<string, string> }
    const calls: Array<{ id: string; resolve: (reply: Reply) => void }> = []
    mockGeneratePaperReaderTranslations.mockImplementation(
      (_taskId: string, request: { blocks: Array<{ id: string }> }) =>
        new Promise<Reply>((resolve) => {
          calls.push({ id: request.blocks[0].id, resolve })
        }),
    )
    paperReaderTranslationRunner.setDocumentContext(document, blocks, {})
    paperReaderTranslationRunner.start({ document, blocks, initialTranslations: {}, ...config })
    expect(calls.map((call) => call.id)).toEqual(['b1'])

    paperReaderTranslationRunner.replaceTranslations(document.id, { b2: '已存 b2' })

    expect(calls.map((call) => call.id)).toEqual(['b1'])
    expect(snapshot()).toMatchObject({ translations: { b2: '已存 b2' }, queueCount: 1 })

    calls.find((call) => call.id === 'b1')!.resolve({ translations: { b1: '译 b1' } })
    await vi.waitFor(() => expect(calls.map((call) => call.id)).toEqual(['b1', 'b3']))
    expect(snapshot().translations).toEqual({ b2: '已存 b2', b1: '译 b1' })
  })

  it('sends a request again for a block the snapshot removed', async () => {
    mockGeneratePaperReaderTranslations.mockResolvedValue({ translations: { b1: '新译 b1' } })
    paperReaderTranslationRunner.setDocumentContext(document, blocks, { b1: '旧译 b1' })
    paperReaderTranslationRunner.translateBlocks(document.id, ['b1'], config)
    expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(0)

    paperReaderTranslationRunner.replaceTranslations(document.id, {})
    paperReaderTranslationRunner.translateBlocks(document.id, ['b1'], config)

    expect(mockGeneratePaperReaderTranslations).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(snapshot().translations).toEqual({ b1: '新译 b1' }))
  })
})

describe('paperReaderTranslationRunner whenSettled', () => {
  const document = { id: 'doc', taskId: 'task', fileName: 'paper.md' }
  const config = { model: 'm', provider: 'builtin' }
  const blocks = ['b1', 'b2', 'b3', 'b4', 'b5'].map((id) => ({ id, text: `Text ${id}` }))
  type Reply = { translations: Record<string, string> }
  let calls: Array<{ id: string; resolve: (reply: Reply) => void; reject: (error: Error) => void }>
  const snapshot = () => paperReaderTranslationRunner.getSnapshot(document.id)
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
  const succeed = async (id: string, text = `译 ${id}`) => {
    calls.find((call) => call.id === id)!.resolve({ translations: { [id]: text } })
    await tick()
  }
  const fail = async (id: string, error: Error = new ApiError('boom', 502, 'Bad Gateway')) => {
    calls.find((call) => call.id === id)!.reject(error)
    await tick()
  }

  beforeEach(() => {
    vi.clearAllMocks()
    paperReaderTranslationRunner.resetForTest()
    calls = []
    const hold = (id: string) =>
      new Promise<Reply>((resolve, reject) => {
        calls.push({ id, resolve, reject })
      })
    mockGeneratePaperReaderTranslations.mockImplementation((_task, request) => hold(request.blocks[0].id))
    mockRetranslatePaperReaderBlock.mockImplementation((_task, request) => hold(request.block.id))
    paperReaderTranslationRunner.setDocumentContext(document, blocks, {})
  })

  it('finishes at once with no request in flight', async () => {
    let settled = false
    const waiting = paperReaderTranslationRunner.whenSettled(document.id).then(() => {
      settled = true
    })

    await waiting
    expect(settled).toBe(true)
  })

  it('waits until both requests in flight at the call finish', async () => {
    paperReaderTranslationRunner.translateBlocks(document.id, ['b1', 'b2'], config)
    expect(calls.map((call) => call.id)).toEqual(['b1', 'b2'])
    let settled = false
    const waiting = paperReaderTranslationRunner.whenSettled(document.id).then(() => {
      settled = true
    })

    await succeed('b1')
    expect(settled).toBe(false)

    await succeed('b2')
    await waiting
    expect(settled).toBe(true)
  })

  it('finishes with the requests already sent while queued blocks carry on', async () => {
    paperReaderTranslationRunner.translateBlocks(document.id, ['b1', 'b2', 'b3', 'b4', 'b5'], config)
    let settled = false
    const waiting = paperReaderTranslationRunner.whenSettled(document.id).then(() => {
      settled = true
    })

    for (const id of ['b1', 'b2', 'b3']) await succeed(id)
    await waiting

    expect(settled).toBe(true)
    expect(calls.map((call) => call.id)).toEqual(['b1', 'b2', 'b3', 'b4', 'b5'])
    expect([...snapshot().activeBlockIds].sort()).toEqual(['b4', 'b5'])
  })

  it('finishes when the request in flight fails', async () => {
    paperReaderTranslationRunner.translateBlocks(document.id, ['b1'], config)
    let settled = false
    const waiting = paperReaderTranslationRunner.whenSettled(document.id).then(() => {
      settled = true
    })

    await fail('b1')
    await waiting

    expect(settled).toBe(true)
    expect(snapshot().blockFailures.b1).toBeDefined()
  })

  it('finishes when the request in flight is stopped', async () => {
    paperReaderTranslationRunner.translateBlocks(document.id, ['b1'], config)
    let settled = false
    const waiting = paperReaderTranslationRunner.whenSettled(document.id).then(() => {
      settled = true
    })

    paperReaderTranslationRunner.stop(document.id)
    await waiting

    expect(settled).toBe(true)
  })

  it('waits for a retranslation in flight', async () => {
    paperReaderTranslationRunner.setDocumentContext(document, blocks, { b1: '旧译 b1' })
    paperReaderTranslationRunner.retranslateBlock(document.id, 'b1', config)
    expect(calls.map((call) => call.id)).toEqual(['b1'])
    let settled = false
    const waiting = paperReaderTranslationRunner.whenSettled(document.id).then(() => {
      settled = true
    })

    await succeed('b1', '新译 b1')
    await waiting

    expect(settled).toBe(true)
    expect(snapshot().translations).toEqual({ b1: '新译 b1' })
    expect(snapshot().busyBlockIds).toEqual([])
  })

  it('keeps waiting for a retranslation after the run stops, and shows its result', async () => {
    paperReaderTranslationRunner.setDocumentContext(document, blocks, { b1: '旧译 b1' })
    paperReaderTranslationRunner.retranslateBlock(document.id, 'b1', config)
    let settled = false
    const waiting = paperReaderTranslationRunner.whenSettled(document.id).then(() => {
      settled = true
    })

    paperReaderTranslationRunner.stop(document.id)
    await tick()
    expect(settled).toBe(false)

    await succeed('b1', '新译 b1')
    await waiting
    expect(snapshot().translations).toEqual({ b1: '新译 b1' })
  })

  it('finishes waiting when the runner resets with a request in flight', async () => {
    paperReaderTranslationRunner.translateBlocks(document.id, ['b1'], config)

    const waiting = paperReaderTranslationRunner.whenSettled(document.id)
    paperReaderTranslationRunner.resetForTest()

    await waiting
  })
})

describe('paperReaderTranslationRunner failed blocks and a full-text run source', () => {
  const document = { id: 'doc', taskId: 'task', fileName: 'paper.md' }
  const config = { model: 'full-model', provider: 'full-provider' }
  const blocks = ['b1', 'b2', 'b3', 'b4'].map((id) => ({ id, text: `Text ${id}` }))
  type Reply = { translations: Record<string, string> }
  interface Call {
    id: string
    model: string
    provider: string
    resolve: (reply: Reply) => void
    reject: (error: Error) => void
  }
  let calls: Call[]
  const snapshotOf = (runner = paperReaderTranslationRunner) => runner.getSnapshot(document.id)
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
  const succeed = async (id: string, text = `译 ${id}`, runner = paperReaderTranslationRunner) => {
    calls.find((call) => call.id === id)!.resolve({ translations: { [id]: text } })
    await tick()
  }
  const fail = async (id: string, error: Error = new ApiError('boom', 502, 'Bad Gateway')) => {
    calls.find((call) => call.id === id)!.reject(error)
    await tick()
  }

  beforeEach(() => {
    vi.clearAllMocks()
    paperReaderTranslationRunner.resetForTest()
    calls = []
    mockGeneratePaperReaderTranslations.mockImplementation(
      (_taskId: string, request: { blocks: Array<{ id: string }>; model: string; provider: string }) =>
        new Promise<Reply>((resolve, reject) => {
          calls.push({ id: request.blocks[0].id, model: request.model, provider: request.provider, resolve, reject })
        }),
    )
  })

  it('does not requeue a failed block from scrolling or a context reset, and retries it when asked', async () => {
    paperReaderTranslationRunner.start({ document, blocks: blocks.slice(0, 2), initialTranslations: {}, ...config })
    await fail('b1')
    await tick()
    expect(calls.map((call) => call.id)).toEqual(['b1', 'b2'])
    expect(Object.keys(snapshotOf().blockFailures)).toEqual(['b1'])

    paperReaderTranslationRunner.enqueuePriority(['b1'], document.id)
    paperReaderTranslationRunner.setDocumentContext(document, blocks.slice(0, 2), {})
    expect(calls.map((call) => call.id)).toEqual(['b1', 'b2'])
    expect(Object.keys(snapshotOf().blockFailures)).toEqual(['b1'])

    paperReaderTranslationRunner.translateBlocks(document.id, ['b1'], config)
    expect(calls.map((call) => call.id)).toEqual(['b1', 'b2', 'b1'])
    expect(snapshotOf().blockFailures).toEqual({})
  })

  it('restores failed blocks on start, skips sending them, and clears them for a user retry', async () => {
    const resumed = new PaperReaderTranslationRunner()
    try {
      resumed.start({
        document,
        blocks: blocks.slice(0, 3),
        initialTranslations: {},
        ...config,
        failures: { b1: { key: 'Translation model truncated the reply' } },
      })
      expect(calls.map((call) => call.id)).toEqual(['b2'])
      expect(snapshotOf(resumed).blockFailures).toEqual({
        b1: { key: 'Translation model truncated the reply' },
      })

      resumed.enqueuePriority(['b1'], document.id)
      resumed.setDocumentContext(document, blocks.slice(0, 3), {})
      expect(calls.map((call) => call.id)).toEqual(['b2'])

      resumed.translateBlocks(document.id, ['b1'], config)
      expect(calls.map((call) => call.id)).toEqual(['b2', 'b1'])
      expect(snapshotOf(resumed).blockFailures.b1).toBeUndefined()
    } finally {
      resumed.resetForTest()
    }
  })

  it('keeps the full-text run on its own source when a clicked block names another one', async () => {
    paperReaderTranslationRunner.start({ document, blocks, initialTranslations: {}, ...config })
    expect(calls).toHaveLength(1)

    paperReaderTranslationRunner.translateBlocks(document.id, ['b2'], {
      model: 'click-model',
      provider: 'click-provider',
    })
    expect(calls.map((call) => [call.id, call.model, call.provider])).toEqual([
      ['b1', 'full-model', 'full-provider'],
      ['b2', 'click-model', 'click-provider'],
    ])

    await succeed('b1')
    await succeed('b2')
    await succeed('b3')
    await succeed('b4')
    expect(calls.map((call) => [call.id, call.model, call.provider])).toEqual([
      ['b1', 'full-model', 'full-provider'],
      ['b2', 'click-model', 'click-provider'],
      ['b3', 'full-model', 'full-provider'],
      ['b4', 'full-model', 'full-provider'],
    ])
  })

  it('keeps the model of clicked blocks still waiting when a full-text run starts', async () => {
    paperReaderTranslationRunner.setDocumentContext(document, blocks, {})
    paperReaderTranslationRunner.translateBlocks(document.id, blocks.map((block) => block.id), {
      model: 'click-model',
      provider: 'click-provider',
    })
    paperReaderTranslationRunner.start({ document, blocks, initialTranslations: {}, ...config })
    for (const block of blocks) await succeed(block.id)
    expect(calls.map((call) => [call.id, call.model])).toEqual([
      ['b1', 'click-model'],
      ['b2', 'click-model'],
      ['b3', 'click-model'],
      ['b4', 'click-model'],
    ])
  })

  it('uses a later explicit update for the blocks still to send', async () => {
    paperReaderTranslationRunner.start({ document, blocks: blocks.slice(0, 2), initialTranslations: {}, ...config })
    paperReaderTranslationRunner.updateExecutionConfig(document.id, { model: 'new-model', provider: 'new-provider' })
    await succeed('b1')
    expect(calls.map((call) => [call.id, call.model, call.provider])).toEqual([
      ['b1', 'full-model', 'full-provider'],
      ['b2', 'new-model', 'new-provider'],
    ])
  })

  it('stops the full-text run when mayDispatch turns false before the next block', async () => {
    let mayDispatch = true
    paperReaderTranslationRunner.start({
      document,
      blocks: blocks.slice(0, 3),
      initialTranslations: {},
      ...config,
      mayDispatch: () => mayDispatch,
    })
    expect(calls.map((call) => call.id)).toEqual(['b1'])

    mayDispatch = false
    await succeed('b1')

    expect(calls.map((call) => call.id)).toEqual(['b1'])
    expect(snapshotOf()).toMatchObject({ isTranslating: false, queueCount: 0, activeCount: 0 })
    expect(snapshotOf().blockFailures).toEqual({})
  })
})
