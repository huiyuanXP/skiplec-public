import { describe, expect, it, vi } from 'vitest'
import { createOperationClient } from '../../sdk/ts/client/src/client.ts'
import { sourceDocumentContext, sourcePageText } from '../../sdk/ts/client/src/definitions.gen.ts'
import { createEchoTool } from '../runtime/node/tools/echo.ts'
import { createOperationTool, createToolRegistry } from './registry.ts'

describe('tool registry', () => {
  it('builds named tools with the caller context and rejects unknown or misnamed tools', () => {
    const seen: string[] = []
    const registry = createToolRegistry<{ scope: string }>({
      echo: (context) => {
        seen.push(context.scope)
        return createEchoTool()
      },
      mislabeled: () => createEchoTool(),
    })

    expect(registry.resolve(['echo'], { scope: 'task-1' }).map((tool) => tool.name)).toEqual(['echo'])
    expect(seen).toEqual(['task-1'])
    expect(() => registry.resolve(['toString'], { scope: 'x' })).toThrow('Unknown agent tool: toString')
    expect(() => registry.resolve(['mislabeled'], { scope: 'x' })).toThrow('is named echo')
  })
})

describe('createOperationTool', () => {
  const scope = { kind: 'html_note' as const, task_id: 'task-1', file_name: 'note.md' }

  it('hides bound fields, overrides model values with them, passes the signal and converts the output', async () => {
    const requests: Array<{ path: string; body: unknown; signal?: AbortSignal | null }> = []
    const client = createOperationClient(async (path, init) => {
      requests.push({ path, body: JSON.parse(String(init.body)), signal: init.signal })
      return Response.json({ content: 'bounded text', items: [], truncated: false, next_offset: null })
    })
    const controller = new AbortController()
    const tool = createOperationTool(client, sourceDocumentContext, {
      name: 'read_current_document',
      label: 'Read current document',
      bound: { resource_scope: scope },
      toResult: (output) => ({
        content: [{ type: 'text', text: output.content }],
        details: { items: output.items.length },
      }),
    })

    expect(tool.name).toBe('read_current_document')
    expect(tool.label).toBe('Read current document')
    expect(tool.description).toBe(sourceDocumentContext.description)
    const parameters = tool.parameters as unknown as {
      properties: Record<string, unknown>
      required?: string[]
      $defs?: Record<string, unknown>
    }
    expect(parameters.properties).not.toHaveProperty('resource_scope')
    expect(parameters.required ?? []).not.toContain('resource_scope')
    expect(parameters).not.toHaveProperty('$defs')

    const result = await tool.execute(
      'call-1',
      {
        query: 'memoryless',
        resource_scope: { kind: 'paper_reader', task_id: 'other', file_name: 'other.md' },
      } as never,
      controller.signal,
    )

    expect(requests).toEqual([
      {
        path: '/operations/source.document_context',
        body: { query: 'memoryless', resource_scope: scope },
        signal: controller.signal,
      },
    ])
    expect(result).toEqual({ content: [{ type: 'text', text: 'bounded text' }], details: { items: 0 } })
  })

  it('passes backend error messages through as the tool error', async () => {
    const client = createOperationClient(async () =>
      Response.json(
        { status: 422, code: 'invalid_input', detail: 'Invalid input for source.page_text' },
        { status: 422 },
      ),
    )
    const toResult = vi.fn()
    const tool = createOperationTool(client, sourcePageText, {
      name: 'get_page_text',
      label: 'Read page text',
      bound: { resource_scope: scope },
      toResult,
    })

    await expect(tool.execute('call-1', { scope: 'current' })).rejects.toMatchObject({
      name: 'OperationError',
      operation: 'source.page_text',
      code: 'invalid_input',
      status: 422,
      message: 'Invalid input for source.page_text',
    })
    expect(toResult).not.toHaveBeenCalled()
  })
})
