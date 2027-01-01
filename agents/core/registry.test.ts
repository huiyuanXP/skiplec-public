import { describe, expect, it } from 'vitest'
import { createEchoTool } from '../runtime/node/tools/echo.ts'
import { createToolRegistry, operationParameters } from './registry.ts'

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

describe('operationParameters', () => {
  it('removes bound fields from properties and required and keeps only reachable definitions', () => {
    const input = {
      type: 'object',
      properties: {
        query: { type: 'string' },
        scope: { $ref: '#/$defs/BoundOnly' },
        document: { $ref: '#/$defs/Document' },
      },
      required: ['query', 'scope'],
      $defs: {
        Document: {
          type: 'object',
          properties: {
            pages: { type: 'array', items: { $ref: '#/$defs/Page' } },
          },
        },
        Page: { type: 'object', properties: { text: { type: 'string' } } },
        BoundOnly: { type: 'object', properties: { kind: { type: 'string' } } },
        Unused: { type: 'object' },
      },
    }

    const schema = operationParameters(input, ['scope']) as typeof input

    expect(schema.properties).toEqual({
      query: { type: 'string' },
      document: { $ref: '#/$defs/Document' },
    })
    expect(schema.required).toEqual(['query'])
    expect(Object.keys(schema.$defs).sort()).toEqual(['Document', 'Page'])
    expect(input.properties.scope).toEqual({ $ref: '#/$defs/BoundOnly' })
  })

  it('removes an empty required list and an unreferenced $defs block', () => {
    const schema = operationParameters(
      {
        type: 'object',
        properties: {
          scope: { type: 'string' },
          mode: { $ref: '#/$defs/Mode' },
        },
        required: ['scope'],
        $defs: {
          Mode: { type: 'string', enum: ['a', 'b'] },
        },
      },
      ['scope', 'mode'],
    )

    expect(schema).not.toHaveProperty('required')
    expect(schema).not.toHaveProperty('$defs')
    expect(schema.properties).toEqual({})
  })
})
