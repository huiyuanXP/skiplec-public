import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateToolArguments, type Tool, type ToolCall } from '@mariozechner/pi-ai'
import { clipToolResultContent } from '../../../agents/core/contextBudget.ts'
import {
  createCurrentDocumentTool,
  createPageImageTool,
  createPageTextTool,
  createTranscriptTool,
  createVideoFramesTool,
} from './documentTools'
import { buildAgentSystemPrompt, chatToolNames } from './prompt'

const CONTINUATION_HINT =
  'This is only part of the document. To read on, call read_current_document again with the same query and sources and offset '

const SCOPE = {
  kind: 'html_note' as const,
  task_id: 'task-short-id',
  file_name: 'renamed-note.md',
}

function callTool(tool: Tool, args: Record<string, unknown>): ToolCall {
  return { type: 'toolCall', id: 'call-validate', name: tool.name, arguments: args }
}

describe('pi Agent current-document workflow', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('binds the Vibe system prompt and tools to paper pages and the current reading position', () => {
    const scope = { kind: 'paper_reader' as const, task_id: 'paper-1', file_name: 'note.md', current_page: 5 }
    const systemPrompt = buildAgentSystemPrompt(scope)
    expect(chatToolNames(scope)).toEqual(['read_current_document', 'get_page_image', 'get_page_text'])
    expect(systemPrompt).toContain('currently at page 5')
    expect(systemPrompt).toContain('read_current_document')
    expect(systemPrompt).toContain('bound to the current document')
    expect(systemPrompt).toMatch(/scope "current"[\s\S]*scope "neighbors"[\s\S]*scope "lecture"/)
    expect(systemPrompt).not.toContain('get_transcript')
  })

  it('binds resource scope outside model-controlled tool parameters', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        content: '[markdown] note.md\nA Markov chain is memoryless.',
        items: [],
        truncated: false,
        next_offset: null,
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const tool = createCurrentDocumentTool(SCOPE)
    const result = await tool.execute('call-1', {
      query: 'Markov property',
      sources: ['markdown', 'transcript', 'image_analysis'],
      max_chars: 6000,
    })

    const parameters = tool.parameters as {
      properties: Record<string, unknown>
      required?: string[]
      $defs?: Record<string, unknown>
    }
    expect(parameters.properties).not.toHaveProperty('resource_scope')
    expect(parameters.properties).not.toHaveProperty('task_id')
    expect(parameters.properties).not.toHaveProperty('file_name')
    expect(parameters.required ?? []).not.toContain('resource_scope')
    expect(parameters).not.toHaveProperty('$defs')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/operations/source.document_context',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    )
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({
      resource_scope: {
        kind: 'html_note',
        task_id: 'task-short-id',
        file_name: 'renamed-note.md',
      },
      query: 'Markov property',
      sources: ['markdown', 'transcript', 'image_analysis'],
      max_chars: 6000,
    })
    expect(result.content).toEqual([{ type: 'text', text: '[markdown] note.md\nA Markov chain is memoryless.' }])
  })

  it('returns a continuation hint before the document text when the result is truncated', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        content: 'Partial note text.',
        items: [],
        truncated: true,
        next_offset: 12000,
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const tool = createCurrentDocumentTool(SCOPE)
    const result = await tool.execute('call-1', { query: 'entropy' })

    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({
      resource_scope: {
        kind: 'html_note',
        task_id: 'task-short-id',
        file_name: 'renamed-note.md',
      },
      query: 'entropy',
    })
    expect(result.content).toEqual([
      { type: 'text', text: `${CONTINUATION_HINT}12000.` },
      { type: 'text', text: 'Partial note text.' },
    ])
  })

  it('uses the empty-result message when the current document returns no content', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ content: '', items: [], truncated: false, next_offset: null }),
      }),
    )

    const result = await createCurrentDocumentTool(SCOPE).execute('call-1', { query: 'missing' })

    expect(result.content).toEqual([{ type: 'text', text: 'No matching content was found in the current document.' }])
  })

  it('sends offset in the request body when provided', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        content: 'Tail text.',
        items: [],
        truncated: false,
        next_offset: null,
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const tool = createCurrentDocumentTool({
      kind: 'paper_reader',
      task_id: 'paper-1',
      file_name: 'note.md',
    })
    const result = await tool.execute('call-1', {
      query: 'entropy',
      sources: ['markdown'],
      max_chars: 6000,
      offset: 6000,
    })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/operations/source.document_context',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({
      resource_scope: {
        kind: 'paper_reader',
        task_id: 'paper-1',
        file_name: 'note.md',
      },
      query: 'entropy',
      sources: ['markdown'],
      max_chars: 6000,
      offset: 6000,
    })
    expect(result.content).toEqual([{ type: 'text', text: 'Tail text.' }])
  })

  it('requests a read that fits the tool result budget together with the hint, so no text is lost', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        content: 'a'.repeat(19500),
        items: [],
        truncated: true,
        next_offset: 19500,
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const tool = createCurrentDocumentTool(SCOPE)
    const result = await tool.execute('call-1', { query: '', max_chars: 19500 })
    const clipped = clipToolResultContent(result.content, 20000)

    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).max_chars).toBe(19500)
    expect(clipped).toEqual([
      { type: 'text', text: `${CONTINUATION_HINT}19500.` },
      { type: 'text', text: 'a'.repeat(19500) },
    ])
  })

  it('converts source images to image blocks and drops image bytes from details', async () => {
    const items = [{ label: 'p.3', text: '', page: 3, ref: 'ab1234c5_003', time: null }]
    const images = [{ label: 'p.3', mime_type: 'image/jpeg', data: 'QUJD', page: 3, ref: 'ab1234c5_003', time: null }]
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          content: '[p.3] cite as *slides-[ab1234c5_003]: image attached',
          items,
          images,
          truncated: false,
        }),
      }),
    )

    const result = await createPageImageTool(SCOPE).execute('call-1', { scope: 'current' })

    expect(result.content).toEqual([
      { type: 'text', text: '[p.3] cite as *slides-[ab1234c5_003]: image attached' },
      { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' },
    ])
    expect(result.details).toEqual({
      content: '[p.3] cite as *slides-[ab1234c5_003]: image attached',
      items,
      truncated: false,
      image_count: 1,
    })
    expect(result.details).not.toHaveProperty('images')
  })

  it('uses the source-specific empty-result message when a source returns no content', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ content: '', items: [], images: [], truncated: false }),
      }),
    )

    const result = await createTranscriptTool(SCOPE).execute('call-1', {})
    expect(result.content).toEqual([{ type: 'text', text: 'No transcript text was found.' }])
    expect(result.details).toEqual({ content: '', items: [], truncated: false, image_count: 0 })
  })

  it('validates all five tool parameter schemas through pi and rejects out-of-range values', () => {
    const cases = [
      {
        tool: createCurrentDocumentTool(SCOPE),
        valid: { query: 'q', sources: ['markdown'], max_chars: 19500, offset: 10 },
        invalid: { query: 'q', max_chars: 19501 },
      },
      {
        tool: createPageTextTool(SCOPE),
        valid: { scope: 'neighbors', pages: [1, 2], query: 'q', max_chars: 20000 },
        invalid: { scope: 'neighbors', max_chars: 20001 },
      },
      {
        tool: createPageImageTool(SCOPE),
        valid: { scope: 'neighbors', pages: [1, 2, 3] },
        invalid: { scope: 'current', pages: [1, 2, 3, 4] },
      },
      {
        tool: createVideoFramesTool(SCOPE),
        valid: { scope: 'lecture', start: '01:30', end: '02:00', query: 'q', include_images: true },
        invalid: { start: 'not-a-time' },
      },
      {
        tool: createTranscriptTool(SCOPE),
        valid: { scope: 'lecture', start: '01:00:00', end: '01:30:00', query: 'q', max_chars: 12000 },
        invalid: { max_chars: 999 },
      },
    ]

    for (const { tool, valid, invalid } of cases) {
      expect(validateToolArguments(tool, callTool(tool, valid))).toMatchObject(valid)
      expect(() => validateToolArguments(tool, callTool(tool, invalid))).toThrow(
        `Validation failed for tool "${tool.name}"`,
      )
      expect(() => validateToolArguments(tool, callTool(tool, { ...valid, resource_scope: SCOPE }))).toThrow(
        `Validation failed for tool "${tool.name}"`,
      )
    }
  })
})
