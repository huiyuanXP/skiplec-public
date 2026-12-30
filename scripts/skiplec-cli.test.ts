import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  NOTE_FORMATS,
  PAPER_FORMATS,
  UsageError,
  parseCli,
  parseDaemon,
  type DaemonOptions,
  type NoteOptions,
  type PaperOptions,
} from './skiplec/args'
import { runCli } from './skiplec.mjs'
import { SkiplecClient, buildEndpointPayload, newEndpointId, type CliDeps } from './skiplec/client'
import {
  REPO_ROOT,
  runDaemon,
  type DaemonChild,
  type DaemonDeps,
  type SignalHandlers,
  type SpawnFn,
  type SpawnOptions,
} from './skiplec/daemon'
import { main, type MainIo } from './skiplec/main'
import {
  EXTERNAL_IMAGE_MAX_BYTES,
  type NoteDeps,
  extractImageRefs,
  fillOfflineTemplate,
  newTaskFolder,
  runNote,
} from './skiplec/note'
import { buildTranslationBlockIds, runPaper } from './skiplec/paper'
import type { MineruLayoutBlock } from '../frontend/services/api/types'

// The CLI appends file-backed Node Blobs (fs.openAsBlob); jsdom's FormData rejects them, so the suite records entries itself.
class RecordingFormData {
  private readonly items: Array<[string, string | { name: string; text: () => Promise<string> }]> = []
  append(name: string, value: string | Blob, filename?: string): void {
    this.items.push([name, typeof value === 'string' ? value : { name: filename ?? 'blob', text: () => value.text() }])
  }
  entries() {
    return this.items[Symbol.iterator]()
  }
  get(name: string) {
    return this.items.find(([key]) => key === name)?.[1] ?? null
  }
}
vi.stubGlobal('FormData', RecordingFormData)

const SECRET = 'sk-test-secret-key-123'
const REQUIRED = ['--base-url', 'https://llm.example/v1', '--api-key', SECRET, '--model', 'm-main']
const PROVIDER = 'cli-abc12345'
const noteArgs = (...extra: string[]) => ['note', '--audio', '/tmp/a.m4a', ...REQUIRED, ...extra]
const paperArgs = (...extra: string[]) => [
  'paper',
  '--pdf',
  '/tmp/p.pdf',
  '--mineru-json',
  '/tmp/p.json',
  ...REQUIRED,
  ...extra,
]

function parsed<T extends NoteOptions | PaperOptions>(argv: string[], env: Record<string, string> = {}): T {
  const result = parseCli(argv, env)
  if (result.kind !== 'run') throw new Error('expected a run')
  return result.options as T
}

describe('argument parsing', () => {
  it.each([
    [['note', '--audio', 'a.m4a', '--api-key', 'k', '--model', 'm'], '--base-url'],
    [['note', '--base-url', 'u', '--api-key', 'k', '--model', 'm'], '--audio'],
    [['note', '--audio', 'a', '--base-url', 'u', '--model', 'm'], 'SKIPLEC_API_KEY'],
    [['note', '--audio', 'a', '--base-url', 'u', '--api-key', 'k'], '--model'],
    [['paper', '--mineru-json', 'j', '--base-url', 'u', '--api-key', 'k', '--model', 'm'], '--pdf'],
    [['paper', '--pdf', 'p', '--base-url', 'u', '--api-key', 'k', '--model', 'm'], '--mineru-json'],
  ])('reports missing required flags for %j', (argv, flag) => {
    expect(() => parseCli(argv)).toThrowError(new RegExp(`Missing required option.*${flag}`))
  })

  it('rejects unknown commands, flags, formats and language modes', () => {
    expect(() => parseCli(['bogus'])).toThrow(UsageError)
    expect(() => parseCli(noteArgs('--nope', '1'))).toThrow(UsageError)
    expect(() => parseCli(noteArgs('--format', 'pdf,docx'))).toThrow(/Unknown format docx/)
    expect(() => parseCli(paperArgs('--language-mode', 'zh'))).toThrow(/--language-mode/)
    expect(() => parseCli(noteArgs('--timeout-min', 'abc'))).toThrow(/--timeout-min/)
  })

  it.each(['0', '0.5', '-3', 'abc', ''])('rejects --poll-interval %j', (value) => {
    expect(() => parseCli(noteArgs(`--poll-interval=${value}`))).toThrow(/--poll-interval must be a number >= 1/)
  })

  it('accepts --poll-interval of at least one second', () => {
    expect(parsed<NoteOptions>(noteArgs('--poll-interval', '1')).pollInterval).toBe(1)
  })

  it('rejects a non-http --api', () => {
    expect(() => parseCli(noteArgs('--api', 'ftp://h/'))).toThrow(/--api must be an http\(s\) URL/)
    expect(() => parseCli(noteArgs('--api', 'nonsense'))).toThrow(/--api must be an http\(s\) URL/)
  })

  it('never echoes positional arguments, which may be a key typed without its flag', () => {
    for (const argv of [['note', 'sk-leaky-positional', ...REQUIRED], ['sk-leaky-command']]) {
      let message = ''
      try {
        parseCli(argv)
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).toMatch(/positional|Unknown command/)
      expect(message).not.toContain('sk-leaky')
    }
  })

  describe('API key sources', () => {
    const base = ['note', '--audio', 'a', '--base-url', 'u', '--model', 'm']
    it('reads SKIPLEC_API_KEY when --api-key is absent', () => {
      expect(parsed<NoteOptions>(base, { SKIPLEC_API_KEY: ' env-key ' }).apiKey).toBe('env-key')
    })
    it('reads the variable named by --api-key-env', () => {
      expect(
        parsed<NoteOptions>([...base, '--api-key-env', 'MY_KEY'], { MY_KEY: 'k2', SKIPLEC_API_KEY: 'k1' }).apiKey,
      ).toBe('k2')
    })
    it('prefers --api-key over the default variable', () => {
      expect(parsed<NoteOptions>([...base, '--api-key', 'flag-key'], { SKIPLEC_API_KEY: 'k1' }).apiKey).toBe('flag-key')
    })
    it('fails clearly when --api-key-env points at an unset variable or conflicts with --api-key', () => {
      expect(() => parseCli([...base, '--api-key-env', 'NOPE'], {})).toThrow(/unset or empty/)
      expect(() => parseCli([...base, '--api-key-env', 'K', '--api-key', 'x'], { K: 'y' })).toThrow(/not both/)
    })
    it('reports the key sources when none is set', () => {
      expect(() => parseCli(base, {})).toThrow(/SKIPLEC_API_KEY/)
    })
  })

  it('applies defaults: ~/Downloads, every format, parse model = model, local API', () => {
    const note = parsed<NoteOptions>(noteArgs())
    expect(note.output).toBe(path.join(os.homedir(), 'Downloads'))
    expect(note.formats).toEqual([...NOTE_FORMATS])
    expect(note.parseModel).toBe('m-main')
    expect(note.api).toBe('http://localhost:8088/api')
    expect(note.pollInterval).toBe(10)
    expect(note.timeoutMin).toBe(120)
    const paper = parsed<PaperOptions>(paperArgs())
    expect(paper.formats).toEqual([...PAPER_FORMATS])
    expect(paper.targetLanguage).toBe('zh-CN')
    expect(paper.languageMode).toBe('translation')
  })

  it('filters formats, keeps canonical order and expands ~ in --output', () => {
    expect(parsed<NoteOptions>(noteArgs('--format', 'md, PDF')).formats).toEqual(['pdf', 'md'])
    expect(parsed<PaperOptions>(paperArgs('--format', 'html')).formats).toEqual(['html'])
    expect(parsed<NoteOptions>(noteArgs('--output', '~/out')).output).toBe(path.join(os.homedir(), 'out'))
  })

  it('normalizes the API root and honors --parse-model', () => {
    expect(parsed<NoteOptions>(noteArgs('--api', 'http://h:8088/')).api).toBe('http://h:8088/api')
    expect(parsed<NoteOptions>(noteArgs('--api', 'http://h:8088/api')).api).toBe('http://h:8088/api')
    expect(parsed<NoteOptions>(noteArgs('--parse-model', 'm-parse')).parseModel).toBe('m-parse')
  })

  it('resolves the API from --api, then SKIPLEC_API, then the default', () => {
    expect(parsed<NoteOptions>(noteArgs(), { SKIPLEC_API: 'http://env:9000' }).api).toBe('http://env:9000/api')
    expect(
      parsed<NoteOptions>(noteArgs('--api', 'http://flag:7000'), { SKIPLEC_API: 'http://env:9000' }).api,
    ).toBe('http://flag:7000/api')
  })

  it('returns help text for --help without requiring flags', () => {
    for (const argv of [[], ['note', '--help'], ['paper', '--help']]) {
      expect(parseCli(argv).kind).toBe('help')
    }
    const paperHelp = parseCli(['paper', '--help'])
    expect(paperHelp.kind === 'help' && paperHelp.text).toMatch(/MinerU/)
  })
})

describe('daemon argument parsing', () => {
  function daemonParsed(argv: string[]): DaemonOptions {
    const result = parseDaemon(argv)
    if (result.kind !== 'daemon') throw new Error('expected a daemon command')
    return result.options
  }

  it.each(['start', 'stop', 'status'])('parses daemon %s without API flags or keys', (action) => {
    expect(daemonParsed([action])).toEqual({ command: 'daemon', action })
  })

  it('parses --port within 1..65535', () => {
    expect(daemonParsed(['start', '--port', '8080'])).toEqual({
      command: 'daemon',
      action: 'start',
      port: 8080,
    })
    expect(daemonParsed(['stop', '--port=1']).port).toBe(1)
    expect(daemonParsed(['status', '--port', '65535']).port).toBe(65535)
  })

  it.each(['0', '65536', 'abc', '1.5', '', '1e3', '-1'])('rejects --port %j', (value) => {
    expect(() => parseDaemon(['start', `--port=${value}`])).toThrow(UsageError)
    expect(() => parseDaemon(['start', `--port=${value}`])).toThrow(/--port must be an integer between 1 and 65535/)
  })

  it('returns help for daemon --help, -h and action --help', () => {
    for (const argv of [['--help'], ['-h'], ['start', '--help']]) {
      const result = parseDaemon(argv)
      expect(result.kind).toBe('help')
      expect(result.kind === 'help' && result.text).toMatch(/start\|stop\|status/)
      expect(result.kind === 'help' && result.text).toMatch(/--port/)
    }
    expect(parseCli(['--help'])).toMatchObject({ kind: 'help' })
    expect((parseCli(['--help']) as { kind: 'help'; text: string }).text).toMatch(/daemon/)
  })

  it('rejects missing or unknown actions, extra positionals and unknown flags without echoing them', () => {
    expect(() => parseDaemon([])).toThrow(/Missing daemon action/)
    expect(() => parseDaemon(['sk-leaky-action'])).toThrow(/Unknown daemon action/)
    expect(() => parseDaemon(['start', 'sk-leaky-extra'])).toThrow(/Unexpected positional argument/)
    expect(() => parseDaemon(['--bogus', '1'])).toThrow(/Unknown option --bogus/)
    let message = ''
    try {
      parseDaemon(['sk-leaky-action'])
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).not.toContain('sk-leaky')
  })
})

describe('endpoint payload', () => {
  it('builds per-run endpoint ids accepted by the backend id rule', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newEndpointId()))
    expect(ids.size).toBe(50)
    for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)
    expect(newEndpointId(() => 'beef')).toBe('cli-beef')
  })

  it('upserts an inactive Chat Completions endpoint with deduplicated models', () => {
    expect(buildEndpointPayload(PROVIDER, 'https://llm.example/v1/', SECRET, ['m-main', 'm-parse', 'm-main'])).toEqual({
      endpoint_id: PROVIDER,
      display_name: 'Skiplec CLI',
      driver: 'openai_chat',
      base_url: 'https://llm.example/v1',
      models_url: '',
      api_key: SECRET,
      default_model: 'm-main',
      model_ids: ['m-main', 'm-parse'],
      is_active: false,
    })
  })
})

interface RecordedCall {
  method: string
  url: string
  body: unknown
  form?: Record<string, string>
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
}

function makeHarness(handler: (call: RecordedCall) => Response | undefined) {
  const calls: RecordedCall[] = []
  const logs: string[] = []
  const deps: CliDeps = {
    fetch: async (input, init) => {
      const call: RecordedCall = { method: init?.method ?? 'GET', url: String(input), body: undefined }
      if (init?.body instanceof RecordingFormData) {
        call.form = Object.fromEntries(
          [...init.body.entries()].map(([key, value]) => [
            key,
            typeof value === 'string' ? value : `file:${value.name}`,
          ]),
        )
      } else if (typeof init?.body === 'string') {
        call.body = JSON.parse(init.body)
      }
      calls.push(call)
      return handler(call) ?? jsonResponse({ detail: `unhandled ${call.method} ${call.url}` }, 404)
    },
    sleep: async () => {},
    log: (line) => logs.push(line),
  }
  return { calls, logs, deps }
}

let tmp: string
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'skiplec-cli-test-'))
})
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

const TEMPLATE = '<html><script id="offline-note-data" type="application/json">__SKIPLEC_OFFLINE_DATA__</script></html>'

const JOB_GET = '/api/operations/job.get'
const TRANSLATE = '/api/operations/paper.translate_blocks'

function noteHandler(call: RecordedCall): Response | undefined {
  const { method, url } = call
  if (url.endsWith('/file_parser/slides')) return jsonResponse({ task_id: 't-slides' })
  if (url.endsWith('/file_parser/recording')) return jsonResponse({ task_id: 't-rec' })
  if (url.endsWith('/file_parser/generate-note')) return jsonResponse({ task_id: 't-note' })
  if (method === 'POST' && url.endsWith(JOB_GET)) return jsonResponse({ status: 'completed', progress: 100 })
  if (method === 'GET' && url.endsWith('/content'))
    return jsonResponse({
      content:
        '# Lecture\n\n![fig](slides_img/page_001.png)\n\n<span data-citation data-hash="abcd1234" data-page="2"></span>',
    })
  if (url.endsWith('/pdf-manifest'))
    return jsonResponse({ abcd1234: { original_name: 'deck.pdf', hash_name: 'abcd1234.pdf', pages: 3 } })
  if (url.endsWith('/file/abcd1234.pdf')) return new Response(new Uint8Array([37, 80, 68, 70]))
  if (url.endsWith('/file/slides_img/page_001.png')) return new Response(new Uint8Array([1, 2, 3]))
  if (method === 'GET' && url.endsWith('/file/slides_img/all_pages.json')) return jsonResponse({ page_1: { a: 1 } })
  if (method === 'GET' && url.endsWith('/file/frames/all_pages.json')) return jsonResponse({})
  return undefined
}

describe('note flow', () => {
  async function runWith(
    extra: string[],
    files: { subtitle?: boolean; slides?: boolean } = {},
    fetchExternal?: NoteDeps['fetchExternal'],
    handler: (call: RecordedCall) => Response | undefined = noteHandler,
  ) {
    const audio = path.join(tmp, 'lecture.m4a')
    await fs.writeFile(audio, 'audio')
    const argv = [
      'note',
      '--audio',
      audio,
      ...REQUIRED.slice(0, 4),
      '--model',
      'm-main',
      '--output',
      tmp,
      '--poll-interval',
      '1',
      ...extra,
    ]
    if (files.subtitle) {
      await fs.writeFile(path.join(tmp, 'lecture.vtt'), 'WEBVTT')
      argv.push('--subtitle', path.join(tmp, 'lecture.vtt'))
    }
    if (files.slides) {
      await fs.writeFile(path.join(tmp, 'deck.pdf'), '%PDF')
      argv.push('--slides', path.join(tmp, 'deck.pdf'))
    }
    const harness = makeHarness(handler)
    const options = parsed<NoteOptions>(argv)
    const client = new SkiplecClient(options.api, harness.deps)
    const summary = await runNote(options, client, PROVIDER, {
      fetchExternal,
      buildTemplate: async () => TEMPLATE,
      renderPdf: async (html) => new TextEncoder().encode(`PDF:${html.length}`),
      now: () => new Date(2026, 10, 21, 9, 5),
      randomHex: () => 'abc123',
    })
    return { ...harness, summary, options }
  }

  it('passes the run provider and models on every LLM request', async () => {
    const { calls, summary } = await runWith(['--parse-model', 'm-parse'], { subtitle: true, slides: true })
    const llm = calls.filter((c) => /file_parser\/(slides|recording|generate-note)$/.test(c.url))
    expect(llm.map((c) => c.url.split('/').pop())).toEqual(['slides', 'recording', 'generate-note'])
    for (const call of llm) expect(call.form?.provider).toBe(PROVIDER)
    expect(calls.find((c) => c.url.endsWith('/slides'))?.form).toMatchObject({
      model: 'm-parse',
      note_model: 'm-main',
      task_folder: '26-11-21-09-05-abc123',
    })
    expect(calls.find((c) => c.url.endsWith('/recording'))?.form).toMatchObject({
      model: 'm-parse',
      selected_sources: 'transcript',
      subtitle_file: 'file:lecture.vtt',
      file: 'file:lecture.m4a',
    })
    expect(calls.find((c) => c.url.endsWith('/generate-note'))?.form).toMatchObject({
      model: 'm-main',
      mode: 'chaptered',
      task_folder: '26-11-21-09-05-abc123',
    })
    expect(summary.task_id).toBe('26-11-21-09-05-abc123')
  })

  it('retries job.get five times on 503 and continues to the next task', async () => {
    let failures = 0
    const { calls } = await runWith(['--format', 'md'], {}, undefined, (call) => {
      if (call.url.endsWith(JOB_GET) && failures++ < 5) return new Response('busy', { status: 503 })
      return noteHandler(call)
    })
    const polls = calls.filter((call) => call.url.endsWith(JOB_GET))
    expect(polls.map((call) => call.body)).toEqual([...Array(6).fill({ job_id: 't-rec' }), { job_id: 't-note' }])
  })

  it('preserves the final OperationError when job retries run out', async () => {
    const { calls, deps } = makeHarness(() =>
      jsonResponse({ code: 'unavailable', status: 503, detail: 'Storage offline' }, 503),
    )
    const client = new SkiplecClient('http://localhost/api', deps)
    await expect(client.pollTasks({ recording: 't-rec' }, 1, 1)).rejects.toMatchObject({
      name: 'OperationError',
      operation: 'job.get',
      status: 503,
      code: 'unavailable',
      detail: 'Storage offline',
    })
    expect(calls).toHaveLength(6)
  })

  it('logs and skips an empty frames response while exporting the slides', async () => {
    const { summary, logs } = await runWith(['--format', 'pages'], { slides: true })
    expect(logs).toContain('no frames/all_pages.json produced')
    const slides = path.join(summary.output_dir, 'pages/slides_img_all_pages.json')
    expect(summary.files).toEqual([slides])
    expect(await fs.readdir(path.dirname(slides))).toEqual(['slides_img_all_pages.json'])
    expect(await fs.readFile(slides, 'utf8')).toBe(JSON.stringify({ page_1: { a: 1 } }, null, 2))
  })

  it('skips slides and subtitle uploads when the inputs are absent', async () => {
    const { calls } = await runWith([])
    expect(calls.some((c) => c.url.endsWith('/slides'))).toBe(false)
    expect(calls.find((c) => c.url.endsWith('/recording'))?.form).not.toHaveProperty('subtitle_file')
  })

  it('writes every format by default into <output>/<title>', async () => {
    const { summary, logs } = await runWith(['--title', 'My: Lecture?'], { slides: true })
    expect(logs).toContain('no frames/all_pages.json produced')
    expect(summary.output_dir).toBe(path.join(tmp, 'My Lecture'))
    const names = summary.files.map((f) => path.relative(summary.output_dir, f)).sort()
    expect(names).toEqual([
      'note.html',
      'note.md',
      'note.pdf',
      'pages/slides_img_all_pages.json',
      'slides_img/page_001.png',
    ])
    const html = await fs.readFile(path.join(summary.output_dir, 'note.html'), 'utf8')
    const payload = JSON.parse(html.match(/type="application\/json">([\s\S]*?)<\/script>/)?.[1] ?? 'null')
    expect(payload.title).toBe('My: Lecture?')
    expect(payload.pdfs[0]).toMatchObject({ hash: 'abcd1234', pages: 3, name: 'deck.pdf' })
    expect(payload.images['slides_img/page_001.png']).toBe(
      `data:image/png;base64,${Buffer.from([1, 2, 3]).toString('base64')}`,
    )
  })

  it('writes only the requested formats', async () => {
    const { summary, calls } = await runWith(['--format', 'md'])
    expect(summary.files.map((f) => path.basename(f)).sort()).toEqual(['note.md', 'page_001.png'])
    expect(calls.some((c) => c.url.endsWith('/pdf-manifest'))).toBe(false)
  })

  it('never logs the API key', async () => {
    const { logs } = await runWith([], { subtitle: true, slides: true })
    expect(logs.length).toBeGreaterThan(3)
    expect(logs.join('\n')).not.toContain(SECRET)
  })

  const withExternalImage =
    (ref: string): typeof noteHandler =>
    (call) =>
      call.url.endsWith('/content') ? jsonResponse({ content: `# L\n\n![x](${ref})` }) : noteHandler(call)

  it('embeds external http(s) images and sends them without credentials', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const { summary } = await runWith(
      ['--format', 'html'],
      {},
      async (url, init) => {
        seen.push({ url, init })
        return new Response(new Uint8Array([9, 9]), { headers: { 'content-type': 'image/jpeg' } })
      },
      withExternalImage('https://img.example/a'),
    )
    expect(seen[0].url).toBe('https://img.example/a')
    expect(seen[0].init).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' })
    expect(seen[0].init?.signal).toBeInstanceOf(AbortSignal)
    const html = await fs.readFile(path.join(summary.output_dir, 'note.html'), 'utf8')
    expect(html).toContain(`data:image/jpeg;base64,${Buffer.from([9, 9]).toString('base64')}`)
  })

  it.each([
    ['a non-http(s) protocol', 'ftp://img.example/a.png', async () => new Response('x')],
    ['an error status', 'https://img.example/a.png', async () => new Response('no', { status: 500 })],
    [
      'a declared size above the limit',
      'https://img.example/a.png',
      async () => new Response('x', { headers: { 'content-length': String(EXTERNAL_IMAGE_MAX_BYTES + 1) } }),
    ],
    [
      'a streamed body above the limit',
      'https://img.example/a.png',
      async () => new Response(new Uint8Array(EXTERNAL_IMAGE_MAX_BYTES + 1)),
    ],
    [
      'a network failure',
      'https://img.example/a.png',
      async () => {
        throw new Error('boom')
      },
    ],
  ])('keeps the original link and warns for external images with %s', async (_label, ref, fetchExternal) => {
    const calls: string[] = []
    const { logs, summary } = await runWith(
      ['--format', 'md'],
      {},
      async (url, init) => {
        calls.push(url)
        return (fetchExternal as NonNullable<NoteDeps['fetchExternal']>)(url, init)
      },
      withExternalImage(ref),
    )
    expect(logs.join('\n')).toContain(`warning: skipped image ${ref}`)
    expect(await fs.readFile(path.join(summary.output_dir, 'note.md'), 'utf8')).toContain(`![x](${ref})`)
    expect(summary.files.map((f) => path.basename(f))).toEqual(['note.md'])
    if (ref.startsWith('ftp')) expect(calls).toEqual([])
  })

  it('stops on interrupt during image fetching instead of continuing the export', async () => {
    const abort = new AbortController()
    const audio = path.join(tmp, 'lecture.m4a')
    await fs.writeFile(audio, 'audio')
    const harness = makeHarness(withExternalImage('https://img.example/a.png?token=SECRETTOKEN'))
    const options = parsed<NoteOptions>(['note', '--audio', audio, ...REQUIRED, '--output', tmp, '--format', 'html'])
    const client = new SkiplecClient(options.api, { ...harness.deps, signal: abort.signal })
    let rendered = false
    await expect(
      runNote(options, client, PROVIDER, {
        buildTemplate: async () => {
          rendered = true
          return TEMPLATE
        },
        renderPdf: async () => new Uint8Array(),
        fetchExternal: async (_url, init) => {
          abort.abort()
          expect(init?.signal?.aborted).toBe(true)
          throw new Error('aborted')
        },
      }),
    ).rejects.toThrow(/Interrupted/)
    expect(rendered).toBe(false)
  })

  it('does not cancel tasks when the note completes', async () => {
    const { calls } = await runWith(['--format', 'md'])
    expect(calls.some((call) => call.url.endsWith('/cancel'))).toBe(false)
  })

  it('logs skipped image URLs without their query string', async () => {
    const { logs } = await runWith(
      ['--format', 'md'],
      {},
      async () => new Response('no', { status: 500 }),
      withExternalImage('https://img.example/a.png?token=SECRETTOKEN'),
    )
    expect(logs.join('\n')).toContain('skipped image https://img.example/a.png:')
    expect(logs.join('\n')).not.toContain('SECRETTOKEN')
  })

  it('writes to a suffixed directory when the title directory already holds files', async () => {
    const first = await runWith(['--title', 'Same', '--format', 'md'])
    expect(first.summary.output_dir).toBe(path.join(tmp, 'Same'))
    const second = await runWith(['--title', 'Same', '--format', 'md'])
    expect(second.summary.output_dir).toBe(path.join(tmp, 'Same-2'))
    const third = await runWith(['--title', 'Same', '--format', 'md'])
    expect(third.summary.output_dir).toBe(path.join(tmp, 'Same-3'))
    expect(await fs.readdir(path.join(tmp, 'Same'))).toContain('note.md')
  })

  it('helpers: task folder id, image refs and template filling', () => {
    expect(newTaskFolder(new Date(2026, 0, 2, 3, 4), 'ffffff')).toBe('26-01-02-03-04-ffffff')
    expect(extractImageRefs('![a](x/y.png) <img src="z.jpg"> ![d](data:image/png;base64,AA)')).toEqual([
      'x/y.png',
      'z.jpg',
    ])
    expect(fillOfflineTemplate(TEMPLATE, { title: '</script>', content: '', pdfs: [], images: {} })).not.toContain(
      '</script>"',
    )
    expect(() => fillOfflineTemplate('<html>', { title: '', content: '', pdfs: [], images: {} })).toThrow(/template/)
  })
})

describe('paper flow', () => {
  const blocks: MineruLayoutBlock[] = [
    {
      id: 'p1-b0',
      pageIndex: 0,
      type: 'title',
      bbox: [0, 0, 1, 1],
      text: 'Title',
      isTranslatableText: true,
    },
    {
      id: 'p1-b1',
      pageIndex: 0,
      type: 'text',
      bbox: [0, 2, 1, 3],
      text: 'Body text',
      isTranslatableText: true,
    },
    {
      id: 'p1-b2',
      pageIndex: 0,
      type: 'ref_text',
      bbox: [0, 4, 1, 5],
      text: '[1] Ref',
      isTranslatableText: false,
      translationSkipKind: 'hard',
      translationSkipReason: 'reference_block',
    },
    {
      id: 'p1-b3',
      pageIndex: 0,
      type: 'image',
      bbox: [0, 6, 1, 7],
      text: 'cap',
      imagePath: 'images/a.jpg',
      isTranslatableText: false,
      translationSkipKind: 'hard',
      translationSkipReason: 'image_block',
    },
    {
      id: 'p1-b4',
      pageIndex: 0,
      type: 'text',
      bbox: [0, 8, 1, 9],
      text: '   ',
      isTranslatableText: false,
      translationSkipKind: 'hard',
      translationSkipReason: 'empty_text',
    },
  ]

  it('uses only the backend translatable marker when choosing blocks', async () => {
    expect(await buildTranslationBlockIds(blocks)).toEqual(['p1-b0', 'p1-b1'])
    const markerBlocks: MineruLayoutBlock[] = [
      {
        id: 'm1',
        pageIndex: 0,
        type: 'text',
        bbox: [0, 0, 1, 1],
        text: 'Formula E = mc^2',
        isTranslatableText: false,
        translationSkipKind: 'soft',
        translationSkipReason: 'formula',
      },
      { id: 'm2', pageIndex: 0, type: 'text', bbox: [0, 1, 1, 2], text: 'Body text', isTranslatableText: true },
      {
        id: 'm3',
        pageIndex: 0,
        type: 'text',
        bbox: [0, 2, 1, 3],
        text: '',
        isTranslatableText: false,
        translationSkipKind: 'hard',
        translationSkipReason: 'empty_text',
      },
      {
        id: 'm4',
        pageIndex: 0,
        type: 'ref_text',
        bbox: [0, 3, 1, 4],
        text: '[1] Reference entry.',
        isTranslatableText: false,
        translationSkipKind: 'hard',
        translationSkipReason: 'reference_block',
      },
    ]
    expect(await buildTranslationBlockIds(markerBlocks)).toEqual(['m2'])
    expect(
      await buildTranslationBlockIds(markerBlocks, {
        translate_tables: true,
        translate_mineru_non_translatable_text: true,
        table_skip_word_threshold: 3,
        force_translate_table_header_edges: true,
      }),
    ).toEqual(['m1', 'm2'])
  })

  const settingsOk = () =>
    jsonResponse({ translate_tables: true, table_skip_word_threshold: 3, force_translate_table_header_edges: true })

  async function runPaperWith(
    extra: string[],
    settings: () => Response | undefined = settingsOk,
    overrides: {
      blocks?: MineruLayoutBlock[]
      cached?: Record<string, string>
      generate?: (blockIds: string[]) => Response
    } = {},
  ) {
    const pdf = path.join(tmp, 'Paper.pdf')
    const json = path.join(tmp, 'mineru.json')
    await fs.writeFile(pdf, '%PDF')
    await fs.writeFile(json, '{}')
    const translated: Record<string, string> = {}
    const harness = makeHarness((call) => {
      const { method, url } = call
      if (url.endsWith('/paper_reader/upload'))
        return jsonResponse({ task_id: 'paper-1', file_name: 'note.md', display_name: 'Paper' })
      if (url.endsWith('/mineru-layout')) return jsonResponse({ pages: [{ blocks: overrides.blocks ?? blocks }] })
      if (url.endsWith('/settings/translation-options')) return settings()
      if (method === 'GET' && url.includes('/translations?'))
        return jsonResponse({ translations: overrides.cached ?? {} })
      if (method === 'POST' && url.endsWith(TRANSLATE)) {
        const sent = (call.body as { block_ids: string[] }).block_ids
        if (overrides.generate) return overrides.generate(sent)
        for (const id of sent) translated[id] = `ZH(${id})`
        return jsonResponse({ translations: translated })
      }
      if (url.endsWith('/export/html')) return new Response('<html>embedded</html>')
      if (url.endsWith('/export/pdf')) return new Response(new Uint8Array([37, 80, 68, 70]))
      return undefined
    })
    const options = parsed<PaperOptions>([
      'paper',
      '--pdf',
      pdf,
      '--mineru-json',
      json,
      ...REQUIRED,
      '--output',
      tmp,
      ...extra,
    ])
    const summary = await runPaper(options, new SkiplecClient(options.api, harness.deps), PROVIDER)
    return { ...harness, summary }
  }

  it('uploads with matching base names, translates with provider=cli and writes all formats', async () => {
    const { calls, summary, logs } = await runPaperWith([])
    const upload = calls.find((c) => c.url.endsWith('/paper_reader/upload'))
    expect(upload?.form).toMatchObject({ pdf_file: 'file:Paper.pdf', json_file: 'file:Paper.json' })
    const generates = calls.filter((c) => c.url.endsWith(TRANSLATE))
    expect(generates.map((call) => call.body)).toEqual(
      ['p1-b0', 'p1-b1'].map((id) => ({
        task_id: 'paper-1',
        provider: PROVIDER,
        model: 'm-main',
        target_language: 'zh-CN',
        file_name: 'note.md',
        block_ids: [id],
      })),
    )
    const names = summary.files.map((f) => path.basename(f)).sort()
    expect(names).toEqual(['paper.html', 'paper.md', 'paper.pdf'])
    const markdown = await fs.readFile(path.join(summary.output_dir, 'paper.md'), 'utf8')
    expect(markdown).toContain('ZH(p1-b1)')
    expect(markdown).not.toContain('Ref')
    expect(markdown).toContain('![cap](http://localhost:8088/api/paper_reader/task/paper-1/file/images/a.jpg)')
    const exportBody = calls.find((c) => c.url.endsWith('/export/pdf'))?.body as { task_id: string; html: string }
    expect(exportBody.task_id).toBe('paper-1')
    expect(exportBody.html).toContain('/api/paper_reader/task/paper-1/file/images/a.jpg')
    expect(logs.join('\n')).not.toContain(SECRET)
  })

  it('skips a failed block without resending, continues with later blocks and keeps its source in every export mode', async () => {
    const repeatedBlocks: MineruLayoutBlock[] = [
      {
        id: 'p1-b0',
        pageIndex: 0,
        type: 'text',
        bbox: [0, 0, 1, 1],
        text: 'Alpha x',
        markdown: 'Alpha $x$',
        isTranslatableText: true,
      },
      { id: 'p1-b1', pageIndex: 0, type: 'text', bbox: [0, 1, 1, 2], text: 'Beta source', isTranslatableText: true },
      { id: 'p1-c0', pageIndex: 0, type: 'text', bbox: [0, 2, 1, 3], text: 'Gamma cell', isTranslatableText: true },
    ]
    for (const mode of ['translation', 'both', 'source'] as const) {
      let failedBlockRequests = 0
      const successful: Record<string, string> = {}
      const { calls, logs, summary } = await runPaperWith(['--format', 'md', '--language-mode', mode], settingsOk, {
        blocks: repeatedBlocks,
        generate: (sent) => {
          for (const id of sent) {
            if (id === 'p1-b1') failedBlockRequests++
            else successful[id] = `ZH(${id})`
          }
          const failures = sent.includes('p1-b1') ? { 'p1-b1': 'Translation model refused to translate' } : {}
          return jsonResponse({ translations: { ...successful }, failures })
        },
      })
      const markdown = await fs.readFile(path.join(summary.output_dir, 'paper.md'), 'utf8')
      expect(markdown).toContain('Beta source')
      const generates = calls.filter((c) => c.url.endsWith(TRANSLATE))
      if (mode === 'source') {
        expect(generates).toHaveLength(0)
        expect(markdown).toContain('Alpha $x$')
        continue
      }
      expect(generates).toHaveLength(3)
      expect(failedBlockRequests).toBe(1)
      expect(generates.map((call) => (call.body as { block_ids: string[] }).block_ids)).toEqual([
        ['p1-b0'],
        ['p1-b1'],
        ['p1-c0'],
      ])
      expect(JSON.stringify(generates)).not.toContain('Alpha')
      expect(logs.join('\n')).toContain('block p1-b1 was not translated: Translation model refused to translate')
      expect(logs.join('\n')).toContain('1 block(s) were not translated')
      expect(markdown).toContain('ZH(p1-b0)')
      expect(markdown).toContain('ZH(p1-c0)')
    }
  })

  it('does not re-request a rejected block when a later block retries after a provider failure', async () => {
    const twoBlocks: MineruLayoutBlock[] = [
      { id: 'p1-b0', pageIndex: 0, type: 'text', bbox: [0, 0, 1, 1], text: 'Rejected block', isTranslatableText: true },
      { id: 'p1-b1', pageIndex: 0, type: 'text', bbox: [0, 1, 1, 2], text: 'Retried block', isTranslatableText: true },
    ]
    const attempts: Record<string, number> = {}
    const { calls, logs, summary } = await runPaperWith(['--format', 'md'], settingsOk, {
      blocks: twoBlocks,
      generate: (sent) => {
        const id = sent[0]
        attempts[id] = (attempts[id] ?? 0) + 1
        if (id === 'p1-b0')
          return jsonResponse({ translations: {}, failures: { 'p1-b0': 'Translation model refused to translate' } })
        if (attempts[id] === 1) return jsonResponse({ code: 'unavailable', status: 502, detail: 'provider down' }, 502)
        return jsonResponse({ translations: { [id]: 'ZH(p1-b1)' } })
      },
    })
    expect(attempts).toEqual({ 'p1-b0': 1, 'p1-b1': 2 })
    expect(logs.join('\n')).toContain(
      'translation block p1-b1 failed (attempt 1/4): paper.translate_blocks failed with HTTP 502: provider down',
    )
    const generates = calls.filter((c) => c.url.endsWith(TRANSLATE))
    for (const call of generates) expect((call.body as { block_ids: string[] }).block_ids).toHaveLength(1)
    expect(logs.join('\n')).toContain('block p1-b0 was not translated: Translation model refused to translate')
    const markdown = await fs.readFile(path.join(summary.output_dir, 'paper.md'), 'utf8')
    expect(markdown).toContain('Rejected block')
    expect(markdown).toContain('ZH(p1-b1)')
  })

  it('stops immediately on a billed translation failure without retrying or touching later blocks', async () => {
    const paidBlocks: MineruLayoutBlock[] = [
      { id: 'p1-b0', pageIndex: 0, type: 'text', bbox: [0, 0, 1, 1], text: 'Billed block', isTranslatableText: true },
      { id: 'p1-b1', pageIndex: 0, type: 'text', bbox: [0, 1, 1, 2], text: 'Later block', isTranslatableText: true },
    ]
    const pdf = path.join(tmp, 'Paid.pdf')
    const json = path.join(tmp, 'paid.json')
    await fs.writeFile(pdf, '%PDF')
    await fs.writeFile(json, '{}')
    const attempts: Record<string, number> = {}
    const harness = makeHarness((call) => {
      const { method, url } = call
      if (url.endsWith('/paper_reader/upload'))
        return jsonResponse({ task_id: 'paper-paid', file_name: 'note.md', display_name: 'Paper' })
      if (url.endsWith('/mineru-layout')) return jsonResponse({ pages: [{ blocks: paidBlocks }] })
      if (url.endsWith('/settings/translation-options')) return settingsOk()
      if (method === 'GET' && url.includes('/translations?')) return jsonResponse({ translations: {} })
      if (method === 'POST' && url.endsWith(TRANSLATE)) {
        const sent = (call.body as { block_ids: string[] }).block_ids
        for (const id of sent) attempts[id] = (attempts[id] ?? 0) + 1
        return jsonResponse(
          { code: 'failed', status: 502, detail: 'Translation model returned an error', details: { paid: true } },
          502,
        )
      }
      return undefined
    })
    const options = parsed<PaperOptions>([
      'paper',
      '--pdf',
      pdf,
      '--mineru-json',
      json,
      ...REQUIRED,
      '--output',
      tmp,
      '--format',
      'md',
    ])
    let caught: unknown
    try {
      await runPaper(options, new SkiplecClient(options.api, harness.deps), PROVIDER)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toMatch(/may have been billed/)
    expect(message).toMatch(/not retried automatically/)
    expect(message).toMatch(/Run the same command again/)
    expect(message).not.toContain('{"paid":true}')
    expect(attempts).toEqual({ 'p1-b0': 1 })
    const generates = harness.calls.filter((call) => call.url.endsWith(TRANSLATE))
    expect(generates).toHaveLength(1)
    const logs = harness.logs.join('\n')
    expect(logs).toMatch(/may have been billed/)
    expect(logs).toMatch(/Run the same command again/)
    expect(logs).not.toContain('{"paid":true}')
  })

  it('retries a lost translation response with the same body and records each block once', async () => {
    const attempts: Record<string, number> = {}
    const { calls, summary } = await runPaperWith(['--format', 'md'], settingsOk, {
      generate: (sent) => {
        const id = sent[0]
        attempts[id] = (attempts[id] ?? 0) + 1
        if (id === 'p1-b0' && attempts[id] === 1) throw new TypeError('fetch failed')
        return jsonResponse({ translations: { [id]: `ZH(${id})` } })
      },
    })
    const generates = calls.filter((c) => c.url.endsWith(TRANSLATE))
    const retriedBodies = generates
      .filter((call) => (call.body as { block_ids: string[] }).block_ids[0] === 'p1-b0')
      .map((call) => call.body)
    expect(retriedBodies).toHaveLength(2)
    expect(retriedBodies[0]).toEqual(retriedBodies[1])
    expect(generates).toHaveLength(3)
    const markdown = await fs.readFile(path.join(summary.output_dir, 'paper.md'), 'utf8')
    expect(markdown.match(/ZH\(p1-b0\)/g)).toHaveLength(1)
    expect(markdown.match(/ZH\(p1-b1\)/g)).toHaveLength(1)
  })

  it('rerun requests only blocks missing from GET translations', async () => {
    const { calls, logs, summary } = await runPaperWith(['--format', 'md'], settingsOk, {
      cached: { 'p1-b0': 'ZH(p1-b0)' },
    })
    const generates = calls.filter((c) => c.url.endsWith(TRANSLATE))
    expect(generates.map((call) => (call.body as { block_ids: string[] }).block_ids)).toEqual([['p1-b1']])
    expect(logs.join('\n')).toContain('translating 1 of 2 blocks (1 cached)')
    const markdown = await fs.readFile(path.join(summary.output_dir, 'paper.md'), 'utf8')
    expect(markdown).toContain('ZH(p1-b0)')
    expect(markdown).toContain('ZH(p1-b1)')
  })

  it('treats a 404 on translation settings as absent and fails on any other error', async () => {
    const { summary } = await runPaperWith(['--format', 'md'], () => jsonResponse({ detail: 'nope' }, 404))
    expect(summary.files.map((f) => path.basename(f))).toEqual(['paper.md'])
    await expect(runPaperWith(['--format', 'md'], () => jsonResponse({ detail: 'Unauthorized' }, 401))).rejects.toThrow(
      /HTTP 401/,
    )
    await expect(runPaperWith(['--format', 'md'], () => jsonResponse({ detail: 'boom' }, 500))).rejects.toThrow(
      /HTTP 500/,
    )
  })

  it('exports only the requested formats and skips translation for --language-mode source', async () => {
    const { calls, summary } = await runPaperWith(['--format', 'md', '--language-mode', 'source'])
    expect(summary.files.map((f) => path.basename(f))).toEqual(['paper.md'])
    expect(calls.some((c) => c.url.includes('/translations') || c.url.endsWith(TRANSLATE))).toBe(false)
    expect(calls.some((c) => c.url.includes('/export/'))).toBe(false)
  })
})

describe('main', () => {
  const ME_ADMIN = { username: 'u', role: 'admin' }

  async function runMain(
    argv: string[],
    handler: (call: RecordedCall) => Response | undefined,
    io: Partial<MainIo> = {},
    signal?: AbortSignal,
  ) {
    const stderr: string[] = []
    const harness = makeHarness(handler)
    const result = await main(
      argv,
      { ...harness.deps, signal },
      {
        stderr: (l) => stderr.push(l),
        endpointId: PROVIDER,
        ...io,
      },
    )
    return { ...harness, result, stderr: stderr.join('\n') }
  }

  const paperFlow =
    (me: unknown = ME_ADMIN, failTranslate = false) =>
    (call: RecordedCall) => {
      const { method, url } = call
      if (url.endsWith('/auth/me')) return jsonResponse(me)
      if (url.endsWith('/config/endpoints') && method === 'POST') return jsonResponse({})
      if (method === 'DELETE') return jsonResponse({ deleted: PROVIDER })
      if (url.endsWith('/paper_reader/upload'))
        return jsonResponse({ task_id: 'paper-1', file_name: 'note.md', display_name: 'Paper' })
      if (url.endsWith('/mineru-layout'))
        return jsonResponse({
          pages: [{ blocks: [{ id: 'b', pageIndex: 0, type: 'text', bbox: [0, 0, 1, 1], text: 'Hi' }] }],
        })
      if (url.endsWith('/settings/translation-options')) return jsonResponse({ detail: 'nope' }, 404)
      if (url.includes('/translations?')) return jsonResponse({ translations: {} })
      if (method === 'POST' && url.endsWith(TRANSLATE))
        return failTranslate
          ? jsonResponse({ code: 'invalid_input', status: 400, detail: `bad key ${SECRET}` }, 400)
          : jsonResponse({ translations: { b: 'Z' } })
      return undefined
    }

  async function paperArgv(extra: string[] = [], key: string[] = ['--api-key', SECRET]) {
    const pdf = path.join(tmp, 'Paper.pdf')
    const json = path.join(tmp, 'mineru.json')
    await fs.writeFile(pdf, '%PDF')
    await fs.writeFile(json, '{}')
    return [
      'paper',
      '--pdf',
      pdf,
      '--mineru-json',
      json,
      '--base-url',
      'https://llm.example/v1',
      ...key,
      '--model',
      'm-main',
      '--output',
      tmp,
      '--format',
      'md',
      ...extra,
    ]
  }

  it('returns exit code 2 and no stdout for usage errors, and never echoes the key', async () => {
    const { result, stderr } = await runMain(
      ['note', '--audio', 'a', '--api-key', SECRET, '--model', 'm'],
      () => undefined,
    )
    expect(result).toEqual({ exitCode: 2, stdout: '' })
    expect(stderr).toMatch(/--base-url/)
    expect(stderr).not.toContain(SECRET)
  })

  it('redacts a key given as a positional in usage errors', async () => {
    const { result, stderr } = await runMain(
      ['note', 'sk-positional-secret', '--api-key', 'sk-positional-secret'],
      () => undefined,
    )
    expect(result.exitCode).toBe(2)
    expect(stderr).not.toContain('sk-positional-secret')
  })

  it('redacts the environment key in usage errors', async () => {
    const { stderr } = await runMain(['note', '--audio', 'a'], () => undefined, {
      env: { SKIPLEC_API_KEY: 'sk-env-secret' },
    })
    expect(stderr).toMatch(/--base-url/)
    expect(stderr).not.toContain('sk-env-secret')
  })

  it('exits before any endpoint write when the account is not an admin', async () => {
    const { result, stderr, calls } = await runMain(await paperArgv(), paperFlow({ username: 'u', role: 'user' }))
    expect(result.exitCode).toBe(1)
    expect(stderr).toMatch(/endpoint override requires an admin account/)
    expect(calls.map((c) => `${c.method} ${c.url.split('/api')[1]}`)).toEqual(['GET /auth/me'])
  })

  async function runNotePages(slideResponse: Response) {
    const audio = path.join(tmp, 'lecture.m4a')
    const slides = path.join(tmp, 'deck.pdf')
    await fs.writeFile(audio, 'audio')
    await fs.writeFile(slides, '%PDF')
    const flow = paperFlow({ role: 'admin' })
    return runMain(
      ['note', '--audio', audio, '--slides', slides, ...REQUIRED, '--output', tmp, '--format', 'pages'],
      (call) => {
        if (call.method === 'GET' && call.url.endsWith('/file/slides_img/all_pages.json')) return slideResponse
        return noteHandler(call) ?? flow(call)
      },
    )
  }

  it('exports and lists the complete page analysis over 5 MiB via the task routes', async () => {
    const pages = { page_1: { text: 'x'.repeat(5 * 1024 * 1024) } }
    const { result, calls, stderr } = await runNotePages(jsonResponse(pages))
    expect(result.exitCode, stderr).toBe(0)
    expect(calls.filter((call) => call.url.endsWith('/auth/me'))).toHaveLength(1)
    const folder = calls.find((call) => call.url.endsWith('/recording'))?.form?.task_folder
    const task = `/api/html_notes/task/${folder}`
    const reads = calls.filter((call) => call.method === 'GET' && call.url.includes('/html_notes/'))
    expect(reads.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      `GET ${task}/content`,
      `GET ${task}/file/slides_img/all_pages.json`,
      `GET ${task}/file/frames/all_pages.json`,
    ])
    const file = path.join(tmp, 'lecture', 'pages/slides_img_all_pages.json')
    expect(JSON.parse(result.stdout)).toMatchObject({ command: 'note', task_id: folder, files: [file] })
    expect(await fs.readFile(file, 'utf8')).toBe(JSON.stringify(pages, null, 2))
  })

  it('fails the command when the page file route returns 503', async () => {
    const { result, stderr } = await runNotePages(jsonResponse({ detail: 'Storage offline' }, 503))
    expect(result).toEqual({ exitCode: 1, stdout: '' })
    expect(stderr).toContain('/file/slides_img/all_pages.json failed with HTTP 503: Storage offline')
  })

  it('reports the operation, HTTP status, code and validation reason on stderr', async () => {
    const flow = paperFlow()
    const { result, stderr, calls } = await runMain(await paperArgv(), (call) =>
      call.url.endsWith(TRANSLATE)
        ? jsonResponse(
            {
              code: 'invalid_input',
              status: 422,
              detail: 'Invalid input for paper.translate_blocks',
              details: [{ loc: ['block_ids'], msg: 'List should have at least 1 item' }],
            },
            422,
          )
        : flow(call),
    )
    expect(result).toEqual({ exitCode: 1, stdout: '' })
    expect(stderr).toContain('paper.translate_blocks failed with HTTP 422: Invalid input for paper.translate_blocks')
    expect(stderr).toContain('invalid_input')
    expect(stderr).toContain('block_ids')
    expect(stderr).toContain('List should have at least 1 item')
    expect(calls.filter((call) => call.url.endsWith(TRANSLATE))).toHaveLength(4)
  })

  it('retains the network cause when an operation cannot reach the API', async () => {
    const flow = paperFlow()
    const { result, stderr } = await runMain(await paperArgv(), (call) => {
      if (call.url.endsWith(TRANSLATE))
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
      return flow(call)
    })
    expect(result.exitCode).toBe(1)
    expect(stderr).toContain('POST /operations/paper.translate_blocks could not reach')
    expect(stderr).toContain('fetch failed (ECONNREFUSED)')
  })

  it('creates a per-run endpoint, passes it through the flow and deletes it afterwards', async () => {
    const { result, calls } = await runMain(await paperArgv(), paperFlow())
    expect(result.exitCode).toBe(0)
    const steps = calls.map((c) => `${c.method} ${c.url.split('/api')[1]}`)
    expect(steps[0]).toBe('GET /auth/me')
    expect(steps[1]).toBe('POST /config/endpoints')
    expect(steps.slice(-2)).toEqual([
      `DELETE /config/endpoints/${PROVIDER}`,
      `DELETE /html_notes/trash/endpoint/${PROVIDER}`,
    ])
    expect(calls[1].body).toMatchObject({
      endpoint_id: PROVIDER,
      api_key: SECRET,
      model_ids: ['m-main'],
      is_active: false,
    })
    expect(calls.find((c) => c.url.endsWith(TRANSLATE))?.body).toMatchObject({ provider: PROVIDER })
    expect(JSON.parse(result.stdout)).toMatchObject({ command: 'paper', task_id: 'paper-1' })
  })

  it('deletes the endpoint when the flow fails and redacts the key in the error', async () => {
    const { result, stderr, calls } = await runMain(await paperArgv(), paperFlow(ME_ADMIN, true))
    expect(result.exitCode).toBe(1)
    expect(stderr).toMatch(/HTTP 400: bad key \*\*\*/)
    expect(stderr).not.toContain(SECRET)
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE' })
    expect(calls.at(-1)?.url).toMatch(new RegExp(`/html_notes/trash/endpoint/${PROVIDER}$`))
  })

  it.each(['/mineru-layout', TRANSLATE])('cleans up after interrupting %s and exits with 130', async (route) => {
    const abort = new AbortController()
    const flow = paperFlow()
    const { result, calls, stderr } = await runMain(
      await paperArgv(),
      (call) => {
        if (call.url.endsWith(route)) {
          abort.abort()
          if (route === TRANSLATE) throw new Error('aborted')
        }
        return flow(call)
      },
      {},
      abort.signal,
    )
    expect(result.exitCode).toBe(130)
    expect(stderr).toBe('error: Interrupted')
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE' })
  })

  it('cancels the known note tasks before deleting the endpoint when interrupted', async () => {
    const abort = new AbortController()
    const audio = path.join(tmp, 'lecture.m4a')
    const slides = path.join(tmp, 'deck.pdf')
    await fs.writeFile(audio, 'audio')
    await fs.writeFile(slides, '%PDF')
    const flow = paperFlow(ME_ADMIN)
    const { result, calls, stderr } = await runMain(
      ['note', '--audio', audio, '--slides', slides, ...REQUIRED, '--output', tmp, '--format', 'md'],
      (call) => {
        if (call.url.endsWith(JOB_GET) && (call.body as { job_id?: string }).job_id === 't-note') {
          abort.abort()
          throw new Error('aborted')
        }
        return noteHandler(call) ?? flow(call)
      },
      {},
      abort.signal,
    )
    expect(result.exitCode).toBe(130)
    expect(stderr).toBe('error: Interrupted')
    const cancels = calls.filter((call) => call.url.endsWith('/cancel')).map((call) => new URL(call.url).pathname)
    expect(cancels).toEqual([
      '/api/file_parser/task/t-slides/cancel',
      '/api/file_parser/task/t-rec/cancel',
      '/api/file_parser/task/t-note/cancel',
    ])
    const cancelIndex = calls.findIndex((call) => call.url.endsWith('/cancel'))
    const deleteIndex = calls.findIndex((call) => call.method === 'DELETE' && call.url.includes('/config/endpoints/'))
    expect(cancelIndex).toBeLessThan(deleteIndex)
    expect(calls.at(-1)?.url).toMatch(/\/html_notes\/trash\/endpoint\/cli-abc12345$/)
  })

  it('still sends DELETE (and tolerates 404) when the endpoint POST itself fails', async () => {
    const flow = paperFlow()
    const { result, calls, logs } = await runMain(await paperArgv(), (call) =>
      call.method === 'POST' && call.url.endsWith('/config/endpoints')
        ? jsonResponse({ detail: 'unavailable' }, 503)
        : call.method === 'DELETE'
          ? jsonResponse({ detail: 'Unknown endpoint' }, 404)
          : flow(call),
    )
    expect(result.exitCode).toBe(1)
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE' })
    expect(logs.join('\n')).not.toMatch(/was not deleted/)
  })

  it('warns with the manual route when the endpoint cannot be deleted', async () => {
    const flow = paperFlow()
    const { logs } = await runMain(await paperArgv(), (call) =>
      call.method === 'DELETE' ? jsonResponse({ detail: 'boom' }, 400) : flow(call),
    )
    expect(logs.join('\n')).toContain(`remove it with DELETE /api/config/endpoints/${PROVIDER}`)
  })

  it('does not redact short tokens, so ordinary words survive', async () => {
    const { stderr } = await runMain(['note', 'abc', '--api-key', 'abc'], () => undefined)
    expect(stderr).toContain('Unexpected positional argument')
  })

  it('reads the key from SKIPLEC_API_KEY and keeps it out of logs', async () => {
    const { result, logs, calls } = await runMain(await paperArgv([], []), paperFlow(), {
      env: { SKIPLEC_API_KEY: 'sk-from-env' },
    })
    expect(result.exitCode).toBe(0)
    expect(calls.find((c) => c.url.endsWith('/config/endpoints') && c.method === 'POST')?.body).toMatchObject({
      api_key: 'sk-from-env',
    })
    expect(logs.join('\n')).not.toContain('sk-from-env')
  })

  it('warns when --api targets a non-localhost host', async () => {
    const remote = await runMain(await paperArgv(['--api', 'http://skiplec.example:8000']), paperFlow())
    expect(remote.logs.join('\n')).toMatch(/not localhost; the CLI is built for local-mode stacks/)
    const local = await runMain(await paperArgv(['--api', 'http://localhost:8088']), paperFlow())
    expect(local.logs.join('\n')).not.toMatch(/not localhost/)
  })

  it('prints help to stdout with exit code 0', async () => {
    const { result } = await runMain(['paper', '--help'], () => undefined)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('--mineru-json')
    expect(result.stdout).toContain('SKIPLEC_API_KEY')
  })
})

interface FakeOutcome {
  code?: number | null
  signal?: NodeJS.Signals | null
  error?: Error
  manual?: boolean
}

function createFakeSpawn(outcomes: FakeOutcome[]) {
  const calls: Array<{ command: string; args: string[]; options: SpawnOptions }> = []
  const kills: Array<{ index: number; signal: NodeJS.Signals | number | undefined }> = []
  const spawn: SpawnFn = (command, args, options) => {
    const index = calls.length
    const outcome = outcomes[index] ?? { code: 0 }
    calls.push({ command, args, options })
    let exitListener: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined
    let errorListener: ((error: Error) => void) | undefined
    let scheduled = false
    const finish = () => {
      if (scheduled || outcome.manual) return
      scheduled = true
      queueMicrotask(() => {
        if (outcome.error) errorListener?.(outcome.error)
        else exitListener?.(outcome.code ?? null, outcome.signal ?? null)
      })
    }
    const child: DaemonChild = {
      once: ((event: 'exit' | 'error', listener: unknown) => {
        if (event === 'exit') exitListener = listener as typeof exitListener
        else errorListener = listener as typeof errorListener
        finish()
        return child
      }) as unknown as DaemonChild['once'],
      kill: (signal) => {
        kills.push({ index, signal })
        if (outcome.manual) {
          const name = typeof signal === 'string' ? (signal as NodeJS.Signals) : null
          queueMicrotask(() => exitListener?.(null, name))
        }
        return true
      },
    }
    return child
  }
  return { spawn, calls, kills }
}

function createFakeSignals() {
  const handlers = new Map<NodeJS.Signals, Set<() => void>>()
  const signals: SignalHandlers = {
    on: (signal, listener) => {
      const set = handlers.get(signal) ?? new Set()
      set.add(listener)
      handlers.set(signal, set)
    },
    off: (signal, listener) => {
      handlers.get(signal)?.delete(listener)
    },
  }
  const emit = (signal: NodeJS.Signals) => {
    for (const listener of [...(handlers.get(signal) ?? [])]) listener()
  }
  const active = () => [...handlers.values()].reduce((count, set) => count + set.size, 0)
  return { signals, emit, active }
}

describe('daemon runner', () => {
  const NODE = '/usr/bin/node'
  const ROOT = '/repo'
  const ENV = { PATH: '/usr/bin', SKIPLEC_API_KEY: 'keep-me' }
  const CLI_PATH = path.join(ROOT, 'agent-connector', 'dist', 'cli.js')
  const NODE_MODULES = path.join(ROOT, 'agent-connector', 'node_modules')
  const LOCK_PATH = path.join(ROOT, 'agent-connector', 'package-lock.json')
  const INSTALLED_LOCK = path.join(NODE_MODULES, '.package-lock.json')
  const baseDeps = (overrides: Partial<DaemonDeps> = {}) => ({
    spawn: createFakeSpawn([{ code: 0 }]).spawn,
    exists: async () => true,
    modifiedAt: async () => undefined,
    signals: createFakeSignals().signals,
    env: ENV,
    nodePath: NODE,
    rootDir: ROOT,
    ...overrides,
  })

  it('start builds agent-connector and runs the connector CLI with inherited stdio and the full environment', async () => {
    const fake = createFakeSpawn([{ code: 0 }, { code: 0 }])
    const signals = createFakeSignals()
    const code = await runDaemon(
      { command: 'daemon', action: 'start', port: 8123 },
      baseDeps({ spawn: fake.spawn, signals: signals.signals }),
    )
    expect(code).toBe(0)
    expect(fake.calls).toEqual([
      {
        command: 'npm',
        args: ['--prefix', 'agent-connector', 'run', 'build'],
        options: { stdio: ['ignore', 2, 2], env: ENV, cwd: ROOT },
      },
      { command: NODE, args: [CLI_PATH, 'start', '--port', '8123'], options: { stdio: 'inherit', env: ENV } },
    ])
    expect(signals.active()).toBe(0)
  })

  it('returns the child exit code and omits --port when absent', async () => {
    const fake = createFakeSpawn([{ code: 1 }])
    const code = await runDaemon({ command: 'daemon', action: 'status' }, baseDeps({ spawn: fake.spawn }))
    expect(code).toBe(1)
    expect(fake.calls).toEqual([
      { command: NODE, args: [CLI_PATH, 'status'], options: { stdio: 'inherit', env: ENV } },
    ])
  })

  it('installs dependencies and builds when dist/cli.js and node_modules are missing', async () => {
    const fake = createFakeSpawn([{ code: 0 }, { code: 0 }, { code: 0 }])
    let built = false
    const spawn: SpawnFn = (command, args, options) => {
      if (args.includes('build')) built = true
      return fake.spawn(command, args, options)
    }
    const exists = async (target: string) => {
      if (target === CLI_PATH) return built
      if (target === NODE_MODULES) return false
      throw new Error(`unexpected path ${target}`)
    }
    const code = await runDaemon({ command: 'daemon', action: 'start' }, baseDeps({ spawn, exists }))
    expect(code).toBe(0)
    expect(fake.calls).toEqual([
      {
        command: 'npm',
        args: ['--prefix', 'agent-connector', 'install', '--no-audit', '--no-fund'],
        options: { stdio: ['ignore', 2, 2], env: ENV, cwd: ROOT },
      },
      {
        command: 'npm',
        args: ['--prefix', 'agent-connector', 'run', 'build'],
        options: { stdio: ['ignore', 2, 2], env: ENV, cwd: ROOT },
      },
      { command: NODE, args: [CLI_PATH, 'start'], options: { stdio: 'inherit', env: ENV } },
    ])
  })

  it('start installs when package-lock.json is newer than node_modules/.package-lock.json', async () => {
    const fake = createFakeSpawn([{ code: 0 }, { code: 0 }, { code: 0 }])
    const modifiedAt = async (target: string) => {
      if (target === LOCK_PATH) return 2000
      if (target === INSTALLED_LOCK) return 1000
      throw new Error(`unexpected path ${target}`)
    }
    const code = await runDaemon(
      { command: 'daemon', action: 'start' },
      baseDeps({ spawn: fake.spawn, modifiedAt }),
    )
    expect(code).toBe(0)
    expect(fake.calls.map((call) => [call.command, ...call.args])).toEqual([
      ['npm', '--prefix', 'agent-connector', 'install', '--no-audit', '--no-fund'],
      ['npm', '--prefix', 'agent-connector', 'run', 'build'],
      [NODE, CLI_PATH, 'start'],
    ])
  })

  it('start skips installing when node_modules matches package-lock.json and still builds', async () => {
    const fake = createFakeSpawn([{ code: 0 }, { code: 0 }])
    const modifiedAt = async (target: string) => {
      if (target === LOCK_PATH) return 1000
      if (target === INSTALLED_LOCK) return 1000
      throw new Error(`unexpected path ${target}`)
    }
    const code = await runDaemon(
      { command: 'daemon', action: 'start' },
      baseDeps({ spawn: fake.spawn, modifiedAt }),
    )
    expect(code).toBe(0)
    expect(fake.calls.map((call) => [call.command, ...call.args])).toEqual([
      ['npm', '--prefix', 'agent-connector', 'run', 'build'],
      [NODE, CLI_PATH, 'start'],
    ])
  })

  it.each(['stop', 'status'] as const)('%s uses an existing dist without installing or building', async (action) => {
    const fake = createFakeSpawn([{ code: 0 }])
    const modifiedAt = async () => {
      throw new Error('modifiedAt should not be called when dist/cli.js exists')
    }
    const code = await runDaemon({ command: 'daemon', action }, baseDeps({ spawn: fake.spawn, modifiedAt }))
    expect(code).toBe(0)
    expect(fake.calls).toEqual([
      { command: NODE, args: [CLI_PATH, action], options: { stdio: 'inherit', env: ENV } },
    ])
  })

  it.each(['stop', 'status'] as const)('%s builds when dist/cli.js is missing', async (action) => {
    const fake = createFakeSpawn([{ code: 0 }, { code: 0 }])
    let built = false
    const spawn: SpawnFn = (command, args, options) => {
      if (args.includes('build')) built = true
      return fake.spawn(command, args, options)
    }
    const exists = async (target: string) => {
      if (target === CLI_PATH) return built
      if (target === NODE_MODULES) return true
      throw new Error(`unexpected path ${target}`)
    }
    const modifiedAt = async (target: string) => {
      if (target === LOCK_PATH || target === INSTALLED_LOCK) return 1000
      throw new Error(`unexpected path ${target}`)
    }
    const code = await runDaemon({ command: 'daemon', action }, baseDeps({ spawn, exists, modifiedAt }))
    expect(code).toBe(0)
    expect(fake.calls.map((call) => [call.command, ...call.args])).toEqual([
      ['npm', '--prefix', 'agent-connector', 'run', 'build'],
      [NODE, CLI_PATH, action],
    ])
  })

  it('fails clearly and does not start the daemon when install or build fails', async () => {
    const installFake = createFakeSpawn([{ code: 1 }, { code: 0 }])
    await expect(
      runDaemon(
        { command: 'daemon', action: 'start' },
        baseDeps({ spawn: installFake.spawn, exists: async () => false }),
      ),
    ).rejects.toThrow(/agent-connector install failed.*exit code 1/)
    expect(installFake.calls.map((call) => call.command)).toEqual(['npm'])

    const buildFake = createFakeSpawn([{ code: 2 }, { code: 0 }])
    const buildExists = async (target: string) => target === NODE_MODULES
    await expect(
      runDaemon({ command: 'daemon', action: 'start' }, baseDeps({ spawn: buildFake.spawn, exists: buildExists })),
    ).rejects.toThrow(/agent-connector build failed.*exit code 2/)
    expect(buildFake.calls.map((call) => call.command)).toEqual(['npm'])
  })

  it('reports a build that leaves the connector CLI missing', async () => {
    const fake = createFakeSpawn([{ code: 0 }])
    await expect(
      runDaemon(
        { command: 'daemon', action: 'start' },
        baseDeps({ spawn: fake.spawn, exists: async (target: string) => target === NODE_MODULES }),
      ),
    ).rejects.toThrow(/build finished but .*cli\.js is missing/)
  })

  it('reports spawn errors for builds and for the daemon command', async () => {
    await expect(
      runDaemon(
        { command: 'daemon', action: 'start' },
        baseDeps({ spawn: createFakeSpawn([{ error: new Error('spawn npm ENOENT') }]).spawn, exists: async () => false }),
      ),
    ).rejects.toThrow(/Failed to run agent-connector install.*spawn npm ENOENT/)
    await expect(
      runDaemon(
        { command: 'daemon', action: 'status' },
        baseDeps({ spawn: createFakeSpawn([{ error: new Error('spawn node ENOENT') }]).spawn }),
      ),
    ).rejects.toThrow(/spawn node ENOENT/)
  })

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('forwards %s to the child, returns its exit code and cleans up listeners', async (signal, expected) => {
    const fake = createFakeSpawn([{ manual: true }])
    const fakeSignals = createFakeSignals()
    const pending = runDaemon(
      { command: 'daemon', action: 'stop' },
      baseDeps({ spawn: fake.spawn, signals: fakeSignals.signals }),
    )
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    await vi.waitFor(() => expect(fakeSignals.active()).toBe(2))
    fakeSignals.emit(signal)
    expect(await pending).toBe(expected)
    expect(fake.kills).toEqual([{ index: 0, signal }])
    expect(fakeSignals.active()).toBe(0)
  })

  it('resolves the repository root from the module location', () => {
    const scriptsDir = path.dirname(fileURLToPath(import.meta.url))
    expect(REPO_ROOT).toBe(path.resolve(scriptsDir, '..'))
  })
})

describe('CLI entry', () => {
  const ROOT = '/repo'
  const VITE_NODE_BIN = path.join(ROOT, 'node_modules', 'vite-node', 'vite-node.mjs')
  const ENTRY = path.join(ROOT, 'scripts', 'skiplec-cli.ts')

  function entryIo(overrides: Record<string, unknown> = {}) {
    const stdout: string[] = []
    const stderr: string[] = []
    return {
      stdout,
      stderr,
      options: {
        stdout: (line: string) => stdout.push(line),
        stderr: (line: string) => stderr.push(line),
        nodeVersion: '22.18.0',
        rootDir: ROOT,
        exists: () => true,
        load: async () => {},
        ...overrides,
      },
    }
  }

  it('rejects Node below 22.18 before loading the daemon modules', async () => {
    const runDaemon = vi.fn()
    const { options, stderr } = entryIo({ nodeVersion: '22.17.9', runDaemon })
    expect(await runCli(['daemon', 'start'], options)).toBe(1)
    expect(stderr.join('\n')).toMatch(/Node\.js >= 22\.18/)
    expect(stderr.join('\n')).toContain('22.17.9')
    expect(runDaemon).not.toHaveBeenCalled()
  })

  it('prints daemon help with exit code 0, also after a leading --', async () => {
    for (const argv of [
      ['daemon', '--help'],
      ['daemon', '-h'],
      ['daemon', 'start', '--help'],
      ['--', 'daemon', '--help'],
    ]) {
      const { options, stdout, stderr } = entryIo()
      expect(await runCli(argv, options)).toBe(0)
      expect(stdout.join('\n')).toMatch(/start\|stop\|status/)
      expect(stdout.join('\n')).toMatch(/--port/)
      expect(stderr).toEqual([])
    }
  })

  it('runs the daemon action and returns its exit code', async () => {
    const seen: DaemonOptions[] = []
    const { options } = entryIo({
      runDaemon: async (daemon: DaemonOptions) => {
        seen.push(daemon)
        return 1
      },
    })
    expect(await runCli(['--', 'daemon', 'status', '--port', '8123'], options)).toBe(1)
    expect(seen).toEqual([{ command: 'daemon', action: 'status', port: 8123 }])
  })

  it('reports daemon usage errors with exit code 2 and a command to copy', async () => {
    for (const argv of [['daemon'], ['daemon', 'bogus'], ['daemon', '--bogus', '1']]) {
      const { options, stdout, stderr } = entryIo()
      expect(await runCli(argv, options)).toBe(2)
      expect(stdout).toEqual([])
      expect(stderr[0]).toMatch(/^error: /)
      expect(stderr.at(-1)).toBe('Run "npm run -s skiplec -- daemon --help" for usage.')
    }
  })

  it('reports daemon failures on stderr with exit code 1', async () => {
    const { options, stderr } = entryIo({
      runDaemon: async () => {
        throw new Error('agent-connector build failed (exit code 1)')
      },
    })
    expect(await runCli(['daemon', 'start'], options)).toBe(1)
    expect(stderr).toEqual(['error: agent-connector build failed (exit code 1)'])
  })

  it('loads vite-node in this process with the CLI entry and the arguments after a leading --', async () => {
    const argv = process.argv
    const load = vi.fn<[string], Promise<void>>().mockResolvedValue(undefined)
    try {
      const { options } = entryIo({ load })
      expect(await runCli(['--', 'note', '--audio', 'a.m4a'], options)).toBeUndefined()
      expect(process.argv.slice(1)).toEqual([VITE_NODE_BIN, ENTRY, 'note', '--audio', 'a.m4a'])
      expect(load.mock.calls).toEqual([[pathToFileURL(VITE_NODE_BIN).href]])
    } finally {
      process.argv = argv
    }
  })

  it('tells the user to run npm ci when vite-node is missing', async () => {
    const load = vi.fn(async () => {})
    const { options, stderr } = entryIo({ exists: () => false, load })
    expect(await runCli(['note', '--audio', 'a.m4a'], options)).toBe(1)
    expect(stderr.join('\n')).toMatch(/npm ci/)
    expect(load).not.toHaveBeenCalled()
  })
})

describe('client uploads', () => {
  it('attaches uploads as file-backed Blobs under the given name', async () => {
    const file = path.join(tmp, 'big.bin')
    await fs.writeFile(file, 'payload')
    let sent: ReturnType<RecordingFormData['get']> | undefined
    const { deps } = makeHarness(() => undefined)
    const client = new SkiplecClient('http://x/api', {
      ...deps,
      fetch: async (_url, init) => {
        sent = (init?.body as unknown as RecordingFormData).get('file')
        return jsonResponse({ ok: true })
      },
    })
    await client.postForm('/up', { a: '1' }, { file: { path: file, name: 'renamed.bin' } })
    const upload = sent as { name: string; text: () => Promise<string> }
    expect(upload.name).toBe('renamed.bin')
    expect(await upload.text()).toBe('payload')
  })

  it('cancels known tasks as cleanup requests even after the signal aborted', async () => {
    const abort = new AbortController()
    abort.abort()
    const calls: string[] = []
    const logs: string[] = []
    const client = new SkiplecClient('http://x/api', {
      fetch: async (url, init) => {
        expect(init?.signal).toBeUndefined()
        calls.push(`${init?.method} ${url}`)
        if (url.endsWith('/t-bad/cancel')) return new Response('boom', { status: 503 })
        if (url.endsWith('/t-gone/cancel')) return new Response('{}', { status: 404 })
        return new Response('{}')
      },
      sleep: async () => {},
      log: (line) => logs.push(line),
      signal: abort.signal,
    })
    await client.cancelTasks(['t-ok', 't-bad', 't-gone'])
    expect(calls).toEqual([
      'POST http://x/api/file_parser/task/t-ok/cancel',
      'POST http://x/api/file_parser/task/t-bad/cancel',
      'POST http://x/api/file_parser/task/t-bad/cancel',
      'POST http://x/api/file_parser/task/t-bad/cancel',
      'POST http://x/api/file_parser/task/t-gone/cancel',
    ])
    expect(logs).toEqual([
      'warning: task "t-bad" was not cancelled (POST /file_parser/task/t-bad/cancel failed with HTTP 503: boom); cancel it with POST /api/file_parser/task/t-bad/cancel',
    ])
  })
})
