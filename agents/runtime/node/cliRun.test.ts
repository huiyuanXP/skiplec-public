import type { StreamFn } from '@mariozechner/pi-agent-core'
import { EventStream, type AssistantMessage, type AssistantMessageEvent, type ToolCall } from '@mariozechner/pi-ai'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from './cliRun.ts'

const USAGE = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

function message(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'skiplec',
    model: 'm',
    usage: USAGE,
    stopReason,
    timestamp: 0,
  }
}

/** Turn 1 streams a check_length call whose `markdown` argument grows; turn 2 replies DONE. */
function draftingStream(partials: string[]): StreamFn {
  let turn = 0
  return () => {
    turn += 1
    const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
      (event) => event.type === 'done',
      (event) => (event.type === 'done' ? event.message : message([], 'stop')),
    )
    if (turn === 1) {
      const call = (markdown: string): ToolCall => ({
        type: 'toolCall',
        id: 'c1',
        name: 'check_length',
        arguments: { markdown },
      })
      stream.push({ type: 'start', partial: message([], 'toolUse') })
      stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message([call('')], 'toolUse') })
      for (const text of partials) {
        stream.push({ type: 'toolcall_delta', contentIndex: 0, delta: 'x', partial: message([call(text)], 'toolUse') })
      }
      const final = call(partials.at(-1) ?? '')
      stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: final, partial: message([final], 'toolUse') })
      stream.push({ type: 'done', reason: 'toolUse', message: message([final], 'toolUse') })
    } else {
      stream.push({ type: 'done', reason: 'stop', message: message([{ type: 'text', text: 'DONE' }], 'stop') })
    }
    return stream as ReturnType<StreamFn>
  }
}

const INPUT = {
  system: 's',
  messages: [{ role: 'user', content: 'write' }],
  tools: ['check_length'],
  model: 'm',
  tool_context: { max_chars: 100 },
}

describe('runCli', () => {
  it('stream mode writes NDJSON draft lines of the check_length markdown, then the result line', async () => {
    const out: string[] = []
    const code = await runCli(
      JSON.stringify({ ...INPUT, stream: true }),
      {},
      (chunk) => out.push(chunk),
      draftingStream(['## A', '## AB', '## ABC']),
    )
    expect(code).toBe(0)
    const lines = out
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    const drafts = lines.filter((line) => line.event === 'draft').map((line) => line.text)
    expect(drafts[0]).toBe('## A') // first partial is sent at once
    expect(drafts.at(-1)).toBe('## ABC') // the completed call is always sent
    expect(lines.at(-1).result.final_text).toBe('DONE')
    expect(lines.at(-1).result.steps).toEqual([{ kind: 'tool', id: 'c1', tool: 'check_length', status: 'done' }])
  })

  it('stream mode reports failures as one error line with exit code 1', async () => {
    const out: string[] = []
    const code = await runCli(JSON.stringify({ ...INPUT, stream: true, messages: [] }), {}, (c) => out.push(c))
    expect(code).toBe(1)
    expect(out.join('')).toBe('{"error":"The last message must be a user message"}\n')
  })

  it('without stream writes the single output object exactly as before', async () => {
    const out: string[] = []
    const code = await runCli(JSON.stringify(INPUT), {}, (c) => out.push(c), draftingStream(['## A']))
    expect(code).toBe(0)
    expect(out).toHaveLength(1)
    expect(JSON.parse(out[0]).final_text).toBe('DONE')
    expect(out[0].endsWith('}')).toBe(true)
  })
})

/** Each turn streams `text` as growing text deltas; `check` adds a `check_length` call with no arguments. */
function textTurnsStream(turns: Array<{ text: string; check: boolean }>): StreamFn {
  let turn = 0
  return () => {
    const { text, check } = turns[Math.min(turn, turns.length - 1)]
    turn += 1
    const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
      (event) => event.type === 'done',
      (event) => (event.type === 'done' ? event.message : message([], 'stop')),
    )
    const textPart = (t: string) => ({ type: 'text' as const, text: t })
    const call: ToolCall = { type: 'toolCall', id: `c${turn}`, name: 'check_length', arguments: {} }
    const stop = check ? 'toolUse' : 'stop'
    stream.push({ type: 'start', partial: message([], stop) })
    stream.push({ type: 'text_start', contentIndex: 0, partial: message([textPart('')], stop) })
    for (let end = 4; end < text.length + 4; end += 4) {
      const sofar = text.slice(0, end)
      stream.push({ type: 'text_delta', contentIndex: 0, delta: 'x', partial: message([textPart(sofar)], stop) })
    }
    stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: message([textPart(text)], stop) })
    const content = check ? [textPart(text), call] : [textPart(text)]
    stream.push({ type: 'done', reason: check ? 'toolUse' : 'stop', message: message(content, stop) })
    return stream as ReturnType<StreamFn>
  }
}

describe('runCli text drafts', () => {
  afterEach(() => vi.restoreAllMocks())

  it('streams growing snapshots of the reply text and check_length measures that text', async () => {
    let clock = 0
    vi.spyOn(Date, 'now').mockImplementation(() => (clock += 250)) // every delta clears the throttle
    const draftPath = join(mkdtempSync(join(tmpdir(), 'cli-draft-')), 'draft.md')
    const long = '## Chapter\n\n' + 'long body '.repeat(3)
    const short = '## Chapter\n\nshort'
    const out: string[] = []
    const code = await runCli(
      JSON.stringify({ ...INPUT, stream: true, tool_context: { max_chars: 25, draft_path: draftPath } }),
      {},
      (chunk) => out.push(chunk),
      textTurnsStream([
        { text: long, check: true },
        { text: short, check: true },
        { text: 'DONE', check: false },
      ]),
    )
    expect(code).toBe(0)
    const lines = out
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    const drafts: string[] = lines.filter((line) => line.event === 'draft').map((line) => line.text)
    const longDrafts = drafts.slice(0, drafts.indexOf(long) + 1)
    expect(longDrafts.length).toBeGreaterThan(3)
    expect(longDrafts.every((d, i) => i === 0 || d.length > longDrafts[i - 1].length)).toBe(true)
    expect(drafts).toContain(short) // the rewrite starts a new, shorter snapshot
    const result = lines.at(-1).result
    expect(
      result.steps.filter((s: { kind: string }) => s.kind === 'tool').map((s: { status: string }) => s.status),
    ).toEqual(['error', 'done'])
    expect(readFileSync(draftPath, 'utf8')).toBe(short)
    expect(result.tool_context).toEqual({ max_chars: 25, draft_path: draftPath })
  })
})
