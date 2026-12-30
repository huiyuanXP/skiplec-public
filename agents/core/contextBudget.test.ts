import type { AgentMessage } from '@mariozechner/pi-agent-core'
import { describe, expect, it } from 'vitest'
import { ContextBudgetError, clipToolResultContent, fitContextToBudget, measureContextChars } from './contextBudget.ts'

function toolResult(id: string, text: string): AgentMessage {
  return {
    role: 'toolResult',
    toolCallId: id,
    toolName: 'echo',
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: 0,
  }
}

describe('context budget', () => {
  it('clips tool result text to the budget, marker included', () => {
    const [first, second] = clipToolResultContent(
      [
        { type: 'text', text: 'a'.repeat(80) },
        { type: 'text', text: 'b'.repeat(80) },
      ],
      120,
    ) as Array<{ type: 'text'; text: string }>

    expect(first.text).toBe('a'.repeat(80))
    expect(second.text).toHaveLength(40)
    expect(second.text).toMatch(/^b+\n…\[truncated 40 chars\]$/)
  })

  it('hard-cuts text when the truncation marker does not fit', () => {
    const [part] = clipToolResultContent([{ type: 'text', text: 'c'.repeat(80) }], 10) as Array<{ text: string }>

    expect(part.text).toBe('c'.repeat(10))
  })

  it('omits the oldest tool results first until the context fits', () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: 'question', timestamp: 0 },
      toolResult('old', 'o'.repeat(500)),
      toolResult('new', 'n'.repeat(500)),
    ]

    const fitted = fitContextToBudget('system', messages, { maxToolResultChars: 1000, maxContextChars: 700 })

    expect(fitted[1]).toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining('omitted: 500 chars') }],
    })
    expect(fitted[2]).toBe(messages[2])
    expect(messages[1]).toMatchObject({ content: [{ text: 'o'.repeat(500) }] })
    expect(measureContextChars('system', fitted)).toBeLessThanOrEqual(700)
  })

  it('rejects a context that stays over budget without tool results to omit', () => {
    const messages: AgentMessage[] = [{ role: 'user', content: 'x'.repeat(200), timestamp: 0 }]

    expect(() => fitContextToBudget('system', messages, { maxToolResultChars: 100, maxContextChars: 100 })).toThrow(
      ContextBudgetError,
    )
  })
})
