import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiError } from './client'
import { registerNoteGenerationApi } from './noteGenerationApi'
import type { ChapterRegenerateMessage, RegenerateStepwiseMessage } from './types'

function sseResponse(events: object[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + ': ping\n\n'
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

describe('regenerateChapterStream', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('posts the chapter to the note route and relays each SSE message', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        { type: 'start', chapter_id: 2, title: 'Graphs', max_chars: 900 },
        { type: 'chapter_text', chapter_id: 2, text: '## Graphs', chars: 9 },
        { type: 'done', chapter_id: 2, title: 'Graphs', markdown: '## Graphs\n' },
      ]),
    )
    vi.stubGlobal('fetch', fetchMock)
    const messages: ChapterRegenerateMessage[] = []
    const signal = new AbortController().signal

    await registerNoteGenerationApi({} as never).regenerateChapterStream(
      'task 1',
      { chapterTitle: 'Graphs', chapterIndex: 2, headings: ['Intro', 'Graphs'] },
      (m) => messages.push(m),
      signal,
    )

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toMatch(/\/file_parser\/notes\/task%201\/chapters\/regenerate$/)
    expect(init.method).toBe('POST')
    expect(init.signal).toBe(signal)
    const form = init.body as FormData
    expect(form.get('chapter_title')).toBe('Graphs')
    expect(form.get('chapter_index')).toBe('2')
    expect(form.get('headings')).toBe(JSON.stringify(['Intro', 'Graphs']))
    expect(form.has('model')).toBe(false)
    expect(messages.map((m) => m.type)).toEqual(['start', 'chapter_text', 'done'])
  })

  it('rejects with the server detail on HTTP errors and with the message on an error event', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ detail: 'not chaptered' }), { status: 409 })),
    )
    const api = registerNoteGenerationApi({} as never)
    const request = { chapterTitle: 'A', chapterIndex: 1, headings: ['A'] }
    await expect(api.regenerateChapterStream('t', request, () => undefined)).rejects.toMatchObject({
      message: 'not chaptered',
      statusCode: 409,
    })
    await expect(api.regenerateChapterStream('t', request, () => undefined)).rejects.toBeInstanceOf(ApiError)

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse([{ type: 'error', message: 'failed, unchanged' }])))
    await expect(api.regenerateChapterStream('t', request, () => undefined)).rejects.toThrow('failed, unchanged')
  })
})

describe('enrichNote', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('posts the enrichment form to the note route and returns the queued task', async () => {
    const queued = { task_id: 'enrich-1', task_folder: 'task 1', status: 'pending', message: 'started' }
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(queued), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const api = registerNoteGenerationApi(new ApiClient())

    await expect(
      api.enrichNote('task 1', { model: 'm', provider: 'apiproxy', recordingTaskId: 'rec-1', force: true }),
    ).resolves.toEqual(queued)

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(/\/file_parser\/notes\/task%201\/enrich$/)
    expect(init.method).toBe('POST')
    const form = init.body as FormData
    expect(Object.fromEntries(form.entries())).toEqual({
      model: 'm',
      provider: 'apiproxy',
      recording_task_id: 'rec-1',
      force: 'true',
    })

    await api.enrichNote('task 1', { model: 'm' })
    const second = (fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body as FormData
    expect(second.has('force')).toBe(false)
    expect(second.has('recording_task_id')).toBe(false)
  })

  it('rejects with the conflict detail', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ detail: 'already running' }), { status: 409 })),
    )
    await expect(registerNoteGenerationApi(new ApiClient()).enrichNote('t')).rejects.toMatchObject({
      message: 'already running',
      statusCode: 409,
    })
  })
})

describe('outline review', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('asks for the outline review only when requested', async () => {
    const fetchMock = vi.fn(async () => sseResponse([{ type: 'done', final_content: '# n' }]))
    vi.stubGlobal('fetch', fetchMock)
    const api = registerNoteGenerationApi({} as never)

    await api.generateNoteStream('task 1', 'm', 'English', 'lab', () => undefined)
    await api.generateNoteStream('task 1', 'm', 'English', 'lab', () => undefined, undefined, { reviewOutline: true })

    expect((fetchMock.mock.calls[0][1].body as FormData).has('review_outline')).toBe(false)
    expect((fetchMock.mock.calls[1][1].body as FormData).get('review_outline')).toBe('true')
  })

  it('sends mode and the chapter source only when provided', async () => {
    const fetchMock = vi.fn(async () => sseResponse([{ type: 'done', final_content: '# n' }]))
    vi.stubGlobal('fetch', fetchMock)
    const api = registerNoteGenerationApi({} as never)

    await api.generateNoteStream('task 1', 'gpt-5-codex', 'English', 'agent:codex', () => undefined, undefined, {
      reviewOutline: false,
      mode: 'single',
    })
    await api.generateNoteStream('task 1', 'gpt-5-codex', 'English', 'agent:codex', () => undefined, undefined, {
      reviewOutline: true,
      mode: 'chaptered',
      chapterModel: 'gpt-4',
      chapterProvider: 'studio',
    })

    const single = fetchMock.mock.calls[0][1].body as FormData
    expect(single.get('provider')).toBe('agent:codex')
    expect(single.get('mode')).toBe('single')
    expect(single.has('chapter_model')).toBe(false)
    expect(single.has('chapter_provider')).toBe(false)
    const chaptered = fetchMock.mock.calls[1][1].body as FormData
    expect(chaptered.get('mode')).toBe('chaptered')
    expect(chaptered.get('chapter_model')).toBe('gpt-4')
    expect(chaptered.get('chapter_provider')).toBe('studio')
  })

  it('relays the outline_review message that ends a paused stream', async () => {
    const outline = { lecture_title: 'L', summary: '', glossary: [], chapters: [], skipped_keys: [] }
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          { type: 'start', task_id: 't1' },
          { type: 'outline_review', task_id: 't1', outline },
        ]),
      ),
    )
    const messages: { type: string }[] = []

    await registerNoteGenerationApi({} as never).generateNoteStream('t', 'm', '', 'lab', (m) => messages.push(m))

    expect(messages.map((m) => m.type)).toEqual(['start', 'outline_review'])
  })

  it('reads the waiting outline of a task folder', async () => {
    const get = vi.fn().mockResolvedValue({ task_id: 't1', task_folder: 'task 1', outline: {} })

    await registerNoteGenerationApi({ get } as never).getOutlineReview('task 1')

    expect(get).toHaveBeenCalledWith('/file_parser/notes/task%201/outline-review')
  })

  it('submits the edited outline and relays the generation stream', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        { type: 'start', task_id: 't1' },
        { type: 'outline', lecture_title: 'L', chapters: [] },
        { type: 'done', final_content: '# L' },
      ]),
    )
    vi.stubGlobal('fetch', fetchMock)
    const outline = { lecture_title: 'L', summary: '', glossary: [], chapters: [], skipped_keys: [] }
    const messages: { type: string }[] = []

    await registerNoteGenerationApi({} as never).submitOutlineReview('task 1', 't1', outline, (m) =>
      messages.push(m),
    )

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toMatch(/\/file_parser\/notes\/task%201\/outline-review$/)
    expect(init.method).toBe('POST')
    const form = init.body as FormData
    expect(form.get('task_id')).toBe('t1')
    expect(JSON.parse(form.get('outline') as string)).toEqual(outline)
    expect(messages.map((m) => m.type)).toEqual(['start', 'outline', 'done'])
  })

  it('retries model outline generation and keeps the stream error code', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        { type: 'start', task_id: 't1' },
        { type: 'outline_review', task_id: 't1', outline: { lecture_title: 'Fresh' }, fallback: null },
      ]),
    )
    vi.stubGlobal('fetch', fetchMock)
    const messages: { type: string; fallback?: unknown }[] = []

    await registerNoteGenerationApi({} as never).retryOutlineReview('task 1', 't1', (m) => messages.push(m))

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(/\/file_parser\/generate-note-stream\/notes\/task%201\/outline-review\/retry$/)
    expect(init.method).toBe('POST')
    expect((init.body as FormData).get('task_id')).toBe('t1')
    expect(messages.map((m) => m.type)).toEqual(['start', 'outline_review'])

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([{ type: 'error', message: 'still unusable', code: 'outline_fallback' }]),
      ),
    )
    await expect(
      registerNoteGenerationApi({} as never).retryOutlineReview('task 1', 't1', () => undefined),
    ).rejects.toMatchObject({ message: 'still unusable', code: 'outline_fallback' })
  })

  it('rejects with the server detail when the outline is refused', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ detail: 'Chapter 1 needs a title' }), { status: 422 })),
    )
    const outline = { lecture_title: 'L', summary: '', glossary: [], chapters: [], skipped_keys: [] }

    await expect(
      registerNoteGenerationApi({} as never).submitOutlineReview('t', 't1', outline, () => undefined),
    ).rejects.toMatchObject({ message: 'Chapter 1 needs a title', statusCode: 422 })
  })
})

describe('getRegenerateCatalog', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('reads the note step catalog from the encoded task folder route', async () => {
    const catalog = { task_folder: 'task 1', mode: 'chaptered', note_model: 'm', language: 'English', steps: [] }
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(catalog), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const api = registerNoteGenerationApi(new ApiClient())

    await expect(api.getRegenerateCatalog('task 1')).resolves.toEqual(catalog)
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/file_parser\/notes\/task%201\/regenerate$/)
  })
})

describe('regenerateNoteStepsStream', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('posts the plan, model and provider and relays each SSE message', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        { type: 'start', task_id: 'run-1' },
        { type: 'step_start', step_id: 'slides', kind: 'slides', title: 'Lecture slides' },
        { type: 'step_done', step_id: 'slides', status: 'done', tokens: 12 },
        { type: 'done', task_id: 'run-1', updated: false, final_content: '# Note' },
      ]),
    )
    vi.stubGlobal('fetch', fetchMock)
    const messages: RegenerateStepwiseMessage[] = []
    const signal = new AbortController().signal

    await registerNoteGenerationApi({} as never).regenerateNoteStepsStream(
      'task 1',
      {
        steps: [
          { id: 'slides', action: 'keep' },
          { id: 'outline', action: 'regenerate' },
        ],
        model: 'gpt-6-luna',
        provider: 'apiproxy',
        language: 'English',
      },
      (m) => messages.push(m),
      signal,
    )

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(/\/file_parser\/generate-note-stream\/notes\/task%201\/regenerate$/)
    expect(init.method).toBe('POST')
    expect(init.signal).toBe(signal)
    const form = init.body as FormData
    expect(JSON.parse(String(form.get('plan')))).toEqual({
      steps: [
        { id: 'slides', action: 'keep' },
        { id: 'outline', action: 'regenerate' },
      ],
    })
    expect(form.get('model')).toBe('gpt-6-luna')
    expect(form.get('provider')).toBe('apiproxy')
    expect(form.get('language')).toBe('English')
    expect(messages.map((m) => m.type)).toEqual(['start', 'step_start', 'step_done', 'done'])
  })

  it('rejects with the server detail on HTTP errors and relays then throws on an error event', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ detail: 'A regeneration of this note is already running' }), { status: 409 })),
    )
    const api = registerNoteGenerationApi({} as never)
    const request = { steps: [{ id: 'outline', action: 'regenerate' as const }], model: 'm', provider: '' }
    await expect(api.regenerateNoteStepsStream('t', request, () => undefined)).rejects.toMatchObject({
      message: 'A regeneration of this note is already running',
      statusCode: 409,
    })

    const messages: RegenerateStepwiseMessage[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          {
            type: 'error',
            message: "Regeneration failed at 'Outline': model unavailable",
            step_id: 'outline',
            step_title: 'Outline',
          },
        ]),
      ),
    )
    await expect(api.regenerateNoteStepsStream('t', request, (m) => messages.push(m))).rejects.toThrow(
      "Regeneration failed at 'Outline': model unavailable",
    )
    expect(messages[0]).toMatchObject({ type: 'error', step_id: 'outline', step_title: 'Outline' })
  })
})
