import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import en from '../../public/locales/en/translation.json'
import zh from '../../public/locales/zh/translation.json'
import { TURN_LIMIT_MESSAGE } from '../chat/runChatAgent'
import { OUTPUT_LIMITS } from '../outputLimits'
import { VIBE_FAILURE_MESSAGES, explainNote, exploreBranch, type VibeRunContext } from './runVibeAgent'
import type { ExplanationDraft } from './format'

const USAGE = {
  input: 4,
  output: 2,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 6,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
}

interface ProxyRequestBody {
  context: {
    systemPrompt: string
    messages: Array<{ role: string; content?: string | Array<{ type: string; text?: string }> }>
    tools: Array<{ name: string }>
  }
  model: { id: string; provider: string; purpose?: string; plugin?: string }
  options?: { maxTokens?: number; reasoning?: string }
}

interface ContextRequestBody {
  offset?: number
  max_chars?: number
  sources?: string[]
}

interface ContextPage {
  content?: string
  truncated?: boolean
  next_offset?: number | null
  note_sha256?: string | null
}

type ContextReply = string | ContextPage | 'error' | ((body: ContextRequestBody) => unknown)

const ATTRIBUTION = { purpose: 'vibe_study', plugin: 'vibe-study' }
const SCOPE = { kind: 'html_note' as const, task_id: 'task-1', file_name: 'note.md' }
const CONTEXT: VibeRunContext = { scope: SCOPE, model: 'qwen3.8:27b', provider: 'lab' as never }

function sseResponse(events: object[]) {
  const payload = new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
  let sent = false
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true, value: undefined }
          sent = true
          return { done: false, value: payload }
        },
        cancel: async () => undefined,
      }),
    },
  }
}

function textTurnWith(reason: string, ...deltas: string[]) {
  return sseResponse([
    { type: 'start' },
    { type: 'text_start', contentIndex: 0 },
    ...deltas.map((delta) => ({ type: 'text_delta', contentIndex: 0, delta })),
    { type: 'text_end', contentIndex: 0 },
    { type: 'done', reason, usage: USAGE },
  ])
}

function textTurn(...deltas: string[]) {
  return textTurnWith('stop', ...deltas)
}

function toolTurn() {
  return sseResponse([
    { type: 'start' },
    { type: 'toolcall_start', contentIndex: 0, id: 'call-1', toolName: 'read_current_document' },
    { type: 'toolcall_delta', contentIndex: 0, delta: '{"query":"TLB","sources":["markdown"]}' },
    { type: 'toolcall_end', contentIndex: 0 },
    { type: 'done', reason: 'toolUse', usage: USAGE },
  ])
}

function noteContext(content = '[markdown] note.md\nThe TLB caches translations.') {
  return contextPage({ content, truncated: false, next_offset: null })
}

function contextPage(page: ContextPage) {
  const content = page.content ?? ''
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({
      content,
      items: [{ source: 'markdown', label: 'note.md', text: content }],
      truncated: page.truncated ?? false,
      next_offset: page.next_offset ?? null,
      note_sha256: page.note_sha256 ?? null,
    }),
  }
}

/** The user message text the provider proxy received. */
function userMessageText(body: ProxyRequestBody): string {
  return body.context.messages
    .filter((message) => message.role === 'user')
    .map((message) =>
      typeof message.content === 'string'
        ? message.content
        : (message.content ?? []).map((part) => part.text ?? '').join(''),
    )
    .join('\n')
}

const DIAGRAM =
  '<diagram><box id="a">A</box><box id="b">B</box><arrow from="a" to="b"/></diagram>'
const STORED_SVG = '<svg viewBox="0 0 600 300"><rect width="10" height="10"/></svg>'

function stepTags(count: number): string {
  return Array.from({ length: count }, (_, index) => `<step>Step ${index + 1}.</step>`).join('')
}

const TRANSFORMER_NOTE = `# Transformer 架构

## Self-Attention

Self-Attention 让每个 token 都能看到其他 token。输入 embedding 分别乘 Query、Key、Value 三个 weight matrix，再做 Scaled Dot-Product Attention，最后经过 softmax 得到 attention weight。

## Multi-Head Attention

Multi-Head Attention 并行运行多个 attention head，把结果 concatenate 后再做一次 linear projection。Layer Normalization 和 Residual Connection 让 training 更稳定。`

const ENGLISH_NOTE = `# Linear regression

Linear regression fits a straight line through the observed data. The model predicts a target value from one input feature, and the squared error measures how far each prediction misses. $y = wx + b$ is the model.

The normal equation solves for the weights in a single step by setting the derivative of the squared error to zero. Gradient descent starts from zero and repeats the update with a small learning rate. （注）Each step moves against the gradient, so the loss decreases when the rate is small enough.`

/** Fetch mock: the provider proxy answers from `turns`, the course-material tool from `context`. */
function mockFetch(turns: Array<() => unknown>, context?: ContextReply | ContextReply[]) {
  const proxyBodies: ProxyRequestBody[] = []
  const urls: string[] = []
  const headers: Array<Record<string, string>> = []
  const contextBodies: ContextRequestBody[] = []
  const replies = context === undefined ? [] : Array.isArray(context) ? context : [context]
  let turn = 0
  let contextCall = 0
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (url: string, init: RequestInit) => {
      urls.push(url)
      if (url === '/api/operations/source.document_context') {
        const body = JSON.parse(String(init.body)) as ContextRequestBody
        contextBodies.push(body)
        const reply = replies.length === 0 ? undefined : replies[Math.min(contextCall, replies.length - 1)]
        contextCall++
        if (reply === 'error') throw new Error('context unavailable')
        if (typeof reply === 'function') return reply(body)
        if (typeof reply === 'string') return noteContext(reply)
        if (reply) return contextPage(reply)
        return noteContext()
      }
      proxyBodies.push(JSON.parse(String(init.body)) as ProxyRequestBody)
      headers.push(init.headers as Record<string, string>)
      return turns[Math.min(turn++, turns.length - 1)]()
    }),
  )
  return { proxyBodies, urls, headers, contextBodies }
}

beforeEach(() => {
  localStorage.setItem('auth_token', 'test-token')
})

afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('explainNote', () => {
  it('reads the note through the agent tools, streams drafts, and bills through the pi proxy', async () => {
    const { proxyBodies, urls, headers } = mockFetch([
      toolTurn,
      () =>
        textTurn(
          '<summary>A TLB keeps recent translations.</summary>',
          '<step>The CPU asks the TLB.</step><step>On a miss the page table is read.</step>',
          `<diagram_title>TLB path</diagram_title>${DIAGRAM}`,
        ),
    ])
    const drafts: ExplanationDraft[] = []
    const steps: string[] = []

    const body = await explainNote(CONTEXT, {
      onDraft: (draft) => drafts.push(draft),
      onStep: (step) => steps.push(step.kind === 'tool' ? `tool:${step.tool}:${step.status}` : step.kind),
    })

    expect(body).toMatchObject({
      mode: 'steps',
      summary: 'A TLB keeps recent translations.',
      model: 'qwen3.8:27b',
      steps: [{ say: 'The CPU asks the TLB.' }, { say: 'On a miss the page table is read.' }],
    })
    expect(body.diagram?.title).toBe('TLB path')
    expect(body.diagram?.alt).toBe('A → B')
    expect(body.diagram?.svg).toContain('<svg viewBox="0 0 360 ')
    // The billed provider proxy served every model turn, with the user's token.
    expect(urls.filter((url) => url !== '/api/operations/source.document_context')).toEqual([
      '/api/chat/pi/api/stream',
      '/api/chat/pi/api/stream',
    ])
    expect(headers[0]).toMatchObject({ Authorization: 'Bearer test-token' })
    expect(proxyBodies[0].model).toMatchObject({ id: 'qwen3.8:27b', provider: 'lab' })
    expect(proxyBodies.map((body) => body.options?.maxTokens)).toEqual([
      OUTPUT_LIMITS.explain,
      OUTPUT_LIMITS.explain,
    ])
    expect(proxyBodies.map((body) => body.options?.reasoning)).toEqual(['minimal', 'minimal'])
    // Every model turn is attributed to Vibe Study, including the ones after a tool call.
    expect(proxyBodies).toHaveLength(2)
    for (const { model } of proxyBodies) expect(model).toMatchObject(ATTRIBUTION)
    // The Vibe Study prompt replaces the chat prompt; the course-material tools stay bound to the note.
    expect(proxyBodies[0].context.systemPrompt).toContain('Vibe Study')
    expect(proxyBodies[0].context.systemPrompt).toContain('Language check: the note body is English')
    expect(proxyBodies[0].context.systemPrompt).toContain('Diagram rules:')
    expect(proxyBodies[0].context.tools.map((tool) => tool.name)).toContain('read_current_document')
    expect(steps).toContain('tool:read_current_document:done')
    // The summary was shown before the drawing arrived.
    expect(drafts.some((draft) => draft.summary && !draft.diagram)).toBe(true)
    expect(drafts.at(-1)?.diagram?.alt).toBe('A → B')
  })

  it('tells the model to answer a Chinese note in Chinese from the markdown context', async () => {
    const { proxyBodies } = mockFetch(
      [() => textTurn('<summary>中文摘要。</summary>', DIAGRAM)],
      '# 中文笔记\n\n' + '本章讲解集合与映射之间的关系。'.repeat(6),
    )

    await explainNote(CONTEXT)

    expect(proxyBodies[0].context.systemPrompt).toContain('Language check: the note body is Chinese')
    expect(proxyBodies[0].context.systemPrompt).toContain('Write every field in Chinese, in the same script')
    expect(proxyBodies[0].context.systemPrompt).toContain('整个回答使用中文')
  })

  it('leaves the language generic for Japanese, Korean, Spanish and mixed notes, and still detects English with notes', async () => {
    const cases: Array<[string, string]> = [
      ['これは日本語のノートです。線形代数の行列とベクトルについて説明します。', 'generic'],
      ['선형대수학은 행렬과 벡터를 다루는 수학의 한 분야입니다.', 'generic'],
      ['La matriz representa un sistema de ecuaciones lineales con dos incognitas y tres filas.', 'generic'],
      [
        '线性代数研究矩阵与向量的几何意义和线性方程组。 Linear algebra studies matrices, vectors, linear systems, and their geometric meaning.',
        'generic',
      ],
      [ENGLISH_NOTE, 'en'],
    ]
    for (const [content, expected] of cases) {
      const { proxyBodies } = mockFetch([() => textTurn('<summary>Summary.</summary>', DIAGRAM)], content)
      await explainNote(CONTEXT)
      const prompt = proxyBodies[0].context.systemPrompt
      if (expected === 'en') {
        expect(prompt, content).toContain('Language check: the note body is English')
      } else {
        expect(prompt, content).toContain('Language check: write every field in the main language of the note body')
        expect(prompt, content).not.toContain('Language check: the note body is Chinese')
        expect(prompt, content).not.toContain('Language check: the note body is English')
      }
    }
  })

  it('does not call a Chinese note with English terms English', async () => {
    const { proxyBodies } = mockFetch([() => textTurn('<summary>摘要。</summary>', DIAGRAM)], TRANSFORMER_NOTE)

    await explainNote(CONTEXT)

    const prompt = proxyBodies[0].context.systemPrompt
    expect(prompt).toContain('Language check: write every field in the main language of the note body')
    expect(prompt).not.toContain('the note body is English')
    expect(prompt).not.toContain('the note body is Chinese')
  })

  it('asks for named concept map boxes and arrows', async () => {
    const { proxyBodies } = mockFetch([() => textTurn('<summary>S</summary>', DIAGRAM)])

    await explainNote(CONTEXT)

    const prompt = proxyBodies[0].context.systemPrompt
    expect(prompt).toContain('Diagram rules:')
    expect(prompt).toContain(
      'The diagram is a concept map: boxes joined by arrows. You name the boxes and the arrows; the app draws and places them.',
    )
    expect(prompt).toContain('<box id="a">its short name</box>')
    expect(prompt).toContain('Every statement, label, equation, number and arrow restates something the materials teach.')
    expect(prompt).toContain('Write <facts> first. The summary, every step and every arrow agree with each line of it.')
    expect(prompt).toContain('The summary states only conclusions the materials themselves make.')
    expect(prompt).toContain('that sentence names the model it applies to as its subject')
    expect(prompt).toContain('A sentence naming a solving method starts with a model that has that method')
    expect(prompt).toContain('When the note\'s models differ in solving methods or limits, write one sentence per model and start that sentence with the model\'s name.')
    expect(prompt).toContain('draw one arrow from that common concept to each of them')
    expect(prompt).toContain('Do not join two boxes just because the note teaches them one after the other.')
    expect(prompt).toContain('The whole note\'s Markdown arrives in the <note> block of the first message')
    expect(prompt).toContain('including its last sections and models')
    expect(prompt).toContain('Never draw conclusions for the whole note from only its first part.')
    expect(prompt.indexOf('<facts>')).toBeLessThan(prompt.indexOf('<summary>'))
    expect(prompt).toContain('Write at most 7 <step> elements, one step per page: never write an 8th.')
    expect(prompt).toContain('Prefer 5 or 6 steps, and a short note uses 3 or 4.')
    expect(prompt).toContain('list the key points and merge or cut them until there are at most 7 steps')
    expect(prompt).toContain('Write 5 to 7 boxes for a normal note, 3 or 4 for a short note')
    expect(prompt).toContain('(3 to 7 steps in total, at most 7; prefer 5 or 6)')
    expect(userMessageText(proxyBodies[0])).toContain(
      'Explain this note visually in 3 to 7 steps, at most 7 and preferably 5 or 6.',
    )
    expect(prompt).toContain('including its last sections and models, appears in the steps, boxes or summary')
    expect(prompt).toContain('a secondary topic can appear in the summary or in a step sentence')
    expect(prompt).not.toContain('<svg')
    expect(prompt).not.toContain('viewBox')
  })

  it('follows next_offset and puts the whole note in the initial message', async () => {
    const { proxyBodies, contextBodies } = mockFetch(
      [() => textTurn('<summary>S</summary>', DIAGRAM)],
      [
        { content: '[markdown] note.md\n# Title\n\nFIRST HALF', truncated: true, next_offset: 31 },
        { content: '\n## Logistic Regression\nNo closed form.', truncated: false, next_offset: null },
      ],
    )

    await explainNote(CONTEXT)

    expect(contextBodies.map((body) => body.offset)).toEqual([0, 31])
    expect(contextBodies.every((body) => body.sources?.join(',') === 'markdown')).toBe(true)
    expect(contextBodies.every((body) => body.max_chars === 15000)).toBe(true)
    const user = userMessageText(proxyBodies[0])
    expect(user).toContain('<note>')
    expect(user).toContain('FIRST HALF')
    expect(user).toContain('## Logistic Regression')
    expect(user).toContain('No closed form.')
    expect(user).not.toContain('This is only part of the document')
    expect(user).not.toContain('The note continues past this copy')
    expect(proxyBodies[0].context.systemPrompt).toContain('read it from the first section to the last before writing')
  })

  it('detects the note language from the whole note', async () => {
    const head = '# Linear models\n\nThe model fits the data and the loss measures how far each prediction misses. '
    const tail = '逻辑回归是一种分类模型，它没有闭式解，只能使用梯度下降迭代求解参数。'.repeat(6)
    const { proxyBodies, contextBodies } = mockFetch([() => textTurn('<summary>摘要。</summary>', DIAGRAM)], head + tail)

    await explainNote(CONTEXT)

    expect(contextBodies).toHaveLength(1)
    expect(proxyBodies[0].context.systemPrompt).toContain('Language check: the note body is Chinese')
  })

  it('falls back to the tool read when the note context cannot be loaded', async () => {
    const { proxyBodies, contextBodies } = mockFetch(
      [toolTurn, () => textTurn('<summary>S</summary>', DIAGRAM)],
      ['error', '[markdown] note.md\nThe TLB caches translations.'],
    )

    const body = await explainNote(CONTEXT)

    expect(body.summary).toBe('S')
    expect(contextBodies.length).toBeGreaterThanOrEqual(1)
    expect(userMessageText(proxyBodies[0])).not.toContain('<note>')
    expect(proxyBodies[0].context.systemPrompt).toContain('read_current_document')
  })

  it('returns the note digest read from the single context page', async () => {
    mockFetch([() => textTurn('<summary>S</summary>', DIAGRAM)], {
      content: '[markdown] note.md\nThe TLB caches translations.',
      truncated: false,
      next_offset: null,
      note_sha256: 'sha-single',
    })

    const body = await explainNote(CONTEXT)

    expect(body.note_sha256).toBe('sha-single')
  })

  it('keeps the first page digest when a later page reports a different digest', async () => {
    const { contextBodies } = mockFetch(
      [() => textTurn('<summary>S</summary>', DIAGRAM)],
      [
        {
          content: '[markdown] note.md\n# Title\n\nFIRST HALF',
          truncated: true,
          next_offset: 31,
          note_sha256: 'sha-first',
        },
        {
          content: '\n## Logistic Regression\nNo closed form.',
          truncated: false,
          next_offset: null,
          note_sha256: 'sha-later',
        },
      ],
    )

    const body = await explainNote(CONTEXT)

    expect(contextBodies).toHaveLength(2)
    expect(body.note_sha256).toBe('sha-first')
  })

  it('uses the language read digest when the note context cannot be loaded', async () => {
    const { contextBodies } = mockFetch(
      [() => textTurn('<summary>S</summary>', DIAGRAM)],
      [
        'error',
        {
          content: '[markdown] note.md\nThe TLB caches translations.',
          truncated: false,
          next_offset: null,
          note_sha256: 'sha-language',
        },
      ],
    )

    const body = await explainNote(CONTEXT)

    expect(contextBodies.map((call) => call.max_chars)).toEqual([15000, 2000])
    expect(body.note_sha256).toBe('sha-language')
  })

  it('omits the note digest when the note context and the language read both fail', async () => {
    mockFetch([() => textTurn('<summary>S</summary>', DIAGRAM)], ['error', 'error'])

    const body = await explainNote(CONTEXT)

    expect(body).not.toHaveProperty('note_sha256')
  })

  it('keeps the original note digest through the automatic rewrite', async () => {
    const first = `<summary>First summary.</summary>${stepTags(9)}${DIAGRAM}`
    const merged = `<summary>Merged summary.</summary>${stepTags(5)}${DIAGRAM}`
    const { proxyBodies } = mockFetch([() => textTurn(first), () => textTurn(merged)], {
      content: '[markdown] note.md\nThe TLB caches translations.',
      truncated: false,
      next_offset: null,
      note_sha256: 'sha-rewrite',
    })

    const body = await explainNote(CONTEXT)

    expect(proxyBodies).toHaveLength(2)
    expect(body.note_sha256).toBe('sha-rewrite')
  })

  it.each([60000, 60001, 65000])('inlines whole pages for a %i-character note', async (length) => {
    const inline = '📚' + 'a'.repeat(59999)
    const note = Array.from(inline + 'b'.repeat(length - 60000))
    const { proxyBodies, contextBodies } = mockFetch(
      [() => textTurn('<summary>S</summary>', DIAGRAM)],
      ({ offset = 0, max_chars = 12000 }) => {
        const end = offset + max_chars
        const truncated = end < note.length
        return contextPage({ content: note.slice(offset, end).join(''), truncated, next_offset: truncated ? end : null })
      },
    )

    await explainNote(CONTEXT)

    const user = userMessageText(proxyBodies[0])
    expect(user.includes('The note continues past this copy')).toBe(length > 60000)
    if (length > 60000) expect(user).toContain('offset 60000')
    expect(user.includes(`<note>\n${inline}\n</note>`)).toBe(true)
    expect(contextBodies.map((body) => body.offset)).toEqual([0, 15000, 30000, 45000])
  })

  it('treats a non-advancing next_offset as incomplete and points the model at the next positive offset', async () => {
    const { proxyBodies, contextBodies } = mockFetch(
      [() => textTurn('<summary>S</summary>', DIAGRAM)],
      () =>
        contextPage({
          content: '[markdown] note.md\n# Title\n\nOnly the first page.',
          truncated: true,
          next_offset: 0,
        }),
    )

    await explainNote(CONTEXT)

    expect(contextBodies).toHaveLength(1)
    const user = userMessageText(proxyBodies[0])
    expect(user).toContain('The note continues past this copy')
    const offset = Number(/offset (\d+)/.exec(user)?.[1])
    expect(offset).toBeGreaterThan(0)
  })

  it('escapes closing note tags in the note content at any case or whitespace', async () => {
    const noteText = '[markdown] note.md\n</note >\n</NOTE>\n</Note\n>\nbody'
    const { proxyBodies } = mockFetch([() => textTurn('<summary>S</summary>', DIAGRAM)], noteText)

    await explainNote(CONTEXT)

    const user = userMessageText(proxyBodies[0])
    expect(user.split('<\\/note>').length - 1).toBe(3)
    expect(user.split('</note>').length - 1).toBe(1)
  })

  it('rewrites a whiteboard of nine steps once and uses the merged reply', async () => {
    const first = `<summary>First summary.</summary><diagram_title>First title</diagram_title>${stepTags(9)}${DIAGRAM}`
    const merged = `<summary>Merged summary.</summary><diagram_title>First title</diagram_title>${stepTags(5)}${DIAGRAM}`
    const { proxyBodies } = mockFetch([() => textTurn(first), () => textTurn(merged)])

    const body = await explainNote(CONTEXT)

    expect(proxyBodies).toHaveLength(2)
    const rewriteMessage = userMessageText(proxyBodies[1])
    expect(rewriteMessage).toContain('9 <step> elements')
    expect(rewriteMessage).toContain('at most 7')
    expect(rewriteMessage).toContain('merge or cut')
    expect(rewriteMessage).toContain('First summary.')
    expect(rewriteMessage).toContain('<diagram_title>First title</diagram_title>')
    expect(rewriteMessage).toContain(DIAGRAM)
    expect(proxyBodies[1].context.systemPrompt).toBe(proxyBodies[0].context.systemPrompt)
    expect(body.summary).toBe('Merged summary.')
    expect(body.steps).toHaveLength(5)
    expect(body.steps.map((step) => step.say)).toEqual(['Step 1.', 'Step 2.', 'Step 3.', 'Step 4.', 'Step 5.'])
  })

  it('reports a format failure when the rewrite still exceeds seven steps', async () => {
    const first = `<summary>S</summary>${stepTags(9)}${DIAGRAM}`
    const stillLong = `<summary>S</summary>${stepTags(8)}${DIAGRAM}`
    const { proxyBodies } = mockFetch([() => textTurn(first), () => textTurn(stillLong)])

    await expect(explainNote(CONTEXT)).rejects.toMatchObject({
      name: 'VibeRunError',
      code: 'format',
      message: expect.stringContaining('did not match the requested format'),
    })
    expect(proxyBodies).toHaveLength(2)
  })

  it('keeps a seven-step explanation without rewriting', async () => {
    const { proxyBodies } = mockFetch([
      () => textTurn(`<summary>S</summary>${stepTags(7)}${DIAGRAM}`),
    ])

    const body = await explainNote(CONTEXT)

    expect(proxyBodies).toHaveLength(1)
    expect(body.steps).toHaveLength(7)
  })

  it('fails visibly when the model returns an explanation in the wrong format', async () => {
    mockFetch([() => textTurn('I cannot help with that.')])

    await expect(explainNote(CONTEXT)).rejects.toMatchObject({
      name: 'VibeRunError',
      code: 'format',
      message: expect.stringContaining('did not match the requested format'),
    })
  })

  it('fails visibly when the model returns an empty explanation', async () => {
    mockFetch([() => textTurn('')])

    await expect(explainNote(CONTEXT)).rejects.toMatchObject({
      name: 'VibeRunError',
      code: 'empty',
      message: expect.stringContaining('empty explanation'),
    })
  })

  it('keeps a summary and finished steps from a truncated explanation and marks it incomplete', async () => {
    mockFetch([
      () =>
        textTurnWith(
          'length',
          '<summary>A TLB keeps recent translations.</summary>',
          '<step>The CPU asks the TLB.</step><step>On a miss the page table is read.</step>',
          '<diagram><box id="a">A</box><box id="b">B',
        ),
    ])

    const body = await explainNote(CONTEXT)

    expect(body).toMatchObject({
      mode: 'steps',
      summary: 'A TLB keeps recent translations.',
      steps: [{ say: 'The CPU asks the TLB.' }, { say: 'On a miss the page table is read.' }],
      output_truncated: true,
      model: 'qwen3.8:27b',
    })
    expect(body.diagram).toBeNull()
  })

  it('keeps a summary-only truncated explanation', async () => {
    mockFetch([() => textTurnWith('length', '<summary>Only the rule arrived.</summary>')])

    await expect(explainNote(CONTEXT)).resolves.toMatchObject({
      mode: 'draw',
      summary: 'Only the rule arrived.',
      diagram: null,
      steps: [],
      output_truncated: true,
    })
  })

  it('reports a truncated reply that never produced a usable summary', async () => {
    mockFetch([() => textTurnWith('length', '<summary>Still writing')])

    await expect(explainNote(CONTEXT)).rejects.toMatchObject({
      name: 'VibeRunError',
      code: 'truncated',
      message: expect.stringContaining('hit the output limit'),
    })
  })

  it('reports when the model spent the whole output limit thinking', async () => {
    mockFetch([() => textTurnWith('length')])

    await expect(explainNote(CONTEXT)).rejects.toMatchObject({
      name: 'VibeRunError',
      code: 'thinking',
      message: expect.stringContaining('thinking'),
    })
  })

  it('reports when the agent exhausts its provider tool turns', async () => {
    mockFetch([toolTurn])

    await expect(explainNote(CONTEXT)).rejects.toMatchObject({
      name: 'VibeRunError',
      code: 'turn-limit',
      message: TURN_LIMIT_MESSAGE,
    })
  })

  it('surfaces an insufficient balance as a 402', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 402,
        statusText: 'Payment Required',
        json: async () => ({ detail: { code: 'INSUFFICIENT_TOKENS' } }),
      }),
    )

    await expect(explainNote(CONTEXT)).rejects.toMatchObject({ name: 'ApiError', statusCode: 402 })
  })

  it('stops when the caller aborts', async () => {
    let proxySignal: AbortSignal | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            proxySignal = init.signal ?? undefined
            init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
          }),
      ),
    )
    const controller = new AbortController()

    const run = explainNote(CONTEXT, {}, controller.signal)
    await vi.waitFor(() => expect(proxySignal).toBeDefined())
    controller.abort()

    await expect(run).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('exploreBranch', () => {
  it('asks about the selected passage inside its thread and returns the answer and diagram', async () => {
    const { proxyBodies } = mockFetch([
      () => textTurn(`<answer>The **TLB** is a cache of translations.</answer>${DIAGRAM}`),
    ])

    const result = await exploreBranch(CONTEXT, {
      term: 'TLB',
      thread: [{ anchor: 'TLB', answer: 'A cache for the page table.' }],
      anchor: 'cache of translations',
    })

    expect(result.answer).toBe('The **TLB** is a cache of translations.')
    expect(result.diagram?.alt).toBe('A → B')
    expect(result.diagram?.svg).toContain('<svg viewBox="0 0 480 ')
    expect(proxyBodies[0].options?.maxTokens).toBe(OUTPUT_LIMITS.branch)
    expect(proxyBodies[0].options?.reasoning).toBe('minimal')
    expect(proxyBodies[0].model).toMatchObject(ATTRIBUTION)
    const branchPrompt = proxyBodies[0].context.systemPrompt
    expect(branchPrompt).toContain('Diagram rules:')
    expect(branchPrompt).toContain('A branch diagram has 2 to 6 boxes and no page attributes.')
    expect(branchPrompt).not.toContain('<svg')
    expect(branchPrompt).not.toContain('viewBox')
    expect(branchPrompt).toContain(
      'Name each method, formula or property together with the model the materials teach it for.',
    )
    expect(branchPrompt).not.toContain('Respond in the learner')
    expect(branchPrompt.match(/Language check:/g)).toHaveLength(1)
    expect(branchPrompt).toContain('Language check: the note body is English. Write the answer, the <diagram_title> and every <box> name in English')
    const message = JSON.stringify(proxyBodies[0].context)
    expect(message).toContain('cache of translations')
    expect(message).toContain('A cache for the page table.')
  })

  it('answers a Chinese question on an English note in Chinese', async () => {
    const { proxyBodies } = mockFetch([() => textTurn('<answer>梯度下降迭代求解。</answer>')])

    await exploreBranch(CONTEXT, {
      term: 'Gradient descent',
      thread: [],
      anchor: 'repeats the update',
      question: '为什么梯度下降能求解逻辑回归？',
    })

    const prompt = proxyBodies[0].context.systemPrompt
    expect(prompt).toContain("Language check: the learner's question is Chinese.")
    expect(prompt).toContain('Write the answer, the <diagram_title> and every <box> name in Chinese')
    expect(prompt).not.toContain('the note body is English')
    expect(prompt).not.toContain('Respond in the learner')
    expect(prompt.match(/Language check:/g)).toHaveLength(1)
  })

  it('answers an English question on a Chinese note in English', async () => {
    const chineseNote = '# 中文笔记\n\n' + '本章讲解集合与映射之间的关系。'.repeat(6)
    const { proxyBodies } = mockFetch([() => textTurn('<answer>Gradient descent converges.</answer>')], chineseNote)

    await exploreBranch(CONTEXT, {
      term: '梯度下降',
      thread: [],
      anchor: '集合与映射',
      question: 'Why does gradient descent converge here?',
    })

    const prompt = proxyBodies[0].context.systemPrompt
    expect(prompt).toContain("Language check: the learner's question is English.")
    expect(prompt).toContain('Write the answer, the <diagram_title> and every <box> name in English')
    expect(prompt).not.toContain('the note body is Chinese')
    expect(prompt).not.toContain('Respond in the learner')
    expect(prompt.match(/Language check:/g)).toHaveLength(1)
  })

  it('follows the note language when the learner asks no question', async () => {
    const chineseNote = '# 中文笔记\n\n' + '本章讲解集合与映射之间的关系。'.repeat(6)
    const { proxyBodies } = mockFetch([() => textTurn('<answer>集合与映射相互关联。</answer>')], chineseNote)

    await exploreBranch(CONTEXT, { term: '集合', thread: [], anchor: '集合与映射' })

    const prompt = proxyBodies[0].context.systemPrompt
    expect(prompt).toContain(
      'Language check: the note body is Chinese. Write the answer, the <diagram_title> and every <box> name in Chinese',
    )
    expect(prompt).not.toContain("the learner's question")
    expect(prompt.match(/Language check:/g)).toHaveLength(1)
  })

  it('uses the question-language rule when the question language is undetectable', async () => {
    const { proxyBodies } = mockFetch([() => textTurn('<answer>The TLB caches translations.</answer>')])

    await exploreBranch(CONTEXT, { term: 'TLB', thread: [], anchor: 'TLB', question: 'TLB?' })

    const prompt = proxyBodies[0].context.systemPrompt
    expect(prompt).toContain(
      "Language check: write the answer, the <diagram_title> and every <box> name in the language of the learner's question, falling back to the main language of the note body when the question's language is unclear.",
    )
    expect(prompt).not.toContain('Language check: the note body is English')
    expect(prompt.match(/Language check:/g)).toHaveLength(1)
  })

  it('answers a Chinese question with English terms in Chinese on an English note', async () => {
    const questions = [
      'normal equation 和 gradient descent 有什么区别？',
      'logistic regression 为什么没有 closed form？',
      '什么是 cross-entropy loss？',
      '什么是 TLB？',
      'sigmoid 是什么',
      '为什么？',
      '解释一下 normal equation',
      '为什么 logistic regression 没有 closed form？',
    ]
    for (const question of questions) {
      const { proxyBodies } = mockFetch([() => textTurn('<answer>中文回答。</answer>')])
      await exploreBranch(CONTEXT, { term: 'Gradient descent', thread: [], anchor: 'repeats the update', question })
      const prompt = proxyBodies[0].context.systemPrompt
      expect(prompt, question).toContain("Language check: the learner's question is Chinese.")
      expect(prompt, question).toContain('Write the answer, the <diagram_title> and every <box> name in Chinese')
      expect(prompt, question).not.toContain('Language check: the note body is English')
    }
  })

  it('answers an English question carrying a Chinese term in English on a Chinese note', async () => {
    const chineseNote = '# 中文笔记\n\n' + '本章讲解集合与映射之间的关系。'.repeat(6)
    const { proxyBodies } = mockFetch([() => textTurn('<answer>The normal equation solves least squares.</answer>')], chineseNote)

    await exploreBranch(CONTEXT, {
      term: '正规方程',
      thread: [],
      anchor: '集合与映射',
      question: 'What is 正规方程?',
    })

    const prompt = proxyBodies[0].context.systemPrompt
    expect(prompt).toContain("Language check: the learner's question is English.")
    expect(prompt).toContain('Write the answer, the <diagram_title> and every <box> name in English')
    expect(prompt).not.toContain('Language check: the note body is Chinese')
  })

  it('keeps the free question distinct from the selected passage and sends the previous exchange', async () => {
    const { proxyBodies } = mockFetch([() => textTurn('<answer>Use the page table.</answer>')])
    await exploreBranch(CONTEXT, {
      term: 'Memory',
      anchor: 'cache miss',
      thread: [{ anchor: 'TLB', answer: 'Most hits are cheap.' }],
      question: 'How is a miss resolved?',
      source: 'note',
      reference: 'The processor reads the address first.',
    })
    const prompt = JSON.stringify(proxyBodies[0].context.messages)
    expect(prompt).toContain('How is a miss resolved?')
    expect(prompt).toContain('Most hits are cheap.')
    expect(prompt).toContain('cache miss')
    expect(prompt).toContain('The processor reads the address first.')
  })

  it('fails visibly on an empty reply', async () => {
    mockFetch([() => textTurn('')])

    await expect(exploreBranch(CONTEXT, { term: 'TLB', thread: [], anchor: 'TLB' })).rejects.toMatchObject({
      name: 'VibeRunError',
      code: 'empty',
      message: expect.stringContaining('empty answer'),
    })
  })

  it('keeps an open answer tag and the diagram already closed when the reply is truncated', async () => {
    mockFetch([() => textTurnWith('length', '<answer>The **TLB** is a cache', ' of translations.')])

    await expect(exploreBranch(CONTEXT, { term: 'TLB', thread: [], anchor: 'TLB' })).resolves.toEqual({
      answer: 'The **TLB** is a cache of translations.',
      diagram: null,
      output_truncated: true,
    })
  })

  it('keeps the usable answer and closed diagram when a truncated branch reply completes them', async () => {
    mockFetch([() => textTurnWith('length', `<answer>Short answer.</answer>${DIAGRAM}`)])

    await expect(exploreBranch(CONTEXT, { term: 'TLB', thread: [], anchor: 'TLB' })).resolves.toMatchObject({
      answer: 'Short answer.',
      diagram: { alt: 'A → B' },
      output_truncated: true,
    })
  })
})
describe('failure messages', () => {
  it('translates every failure message used by Vibe Study in English and Chinese', () => {
    const keys = [
      ...Object.values(VIBE_FAILURE_MESSAGES.empty),
      ...Object.values(VIBE_FAILURE_MESSAGES.format),
      ...Object.values(VIBE_FAILURE_MESSAGES.truncated),
      VIBE_FAILURE_MESSAGES.thinking,
      VIBE_FAILURE_MESSAGES.turnLimit,
      'The output reached its limit, so this explanation is incomplete.',
      'The output reached its limit, so this answer is incomplete.',
    ]
    for (const key of keys) {
      expect(en, key).toHaveProperty([key])
      expect(zh, key).toHaveProperty([key])
      expect(zh[key as keyof typeof zh]).not.toBe(key)
    }
  })
})
