import { describe, expect, it } from 'vitest'
import { buildChatRequestRouting } from './chatRequestRouting'

const documentScope = { kind: 'paper_reader' as const, task_id: 'paper-1', file_name: 'note.md' }

describe('buildChatRequestRouting', () => {
  it('keeps the current document and trims the instruction', () => {
    expect(
      buildChatRequestRouting({ sourceScope: null, documentScope, conversationInstruction: '  Explain  ' }),
    ).toEqual({
      documentScope,
      customInstruction: 'Explain',
    })
  })

  it('gives selected sources precedence over the current document', () => {
    const sourceScope = { note_ids: ['note-1'], course_ids: [] }
    expect(buildChatRequestRouting({ sourceScope, documentScope })).toEqual({ resourceScope: sourceScope })
  })

  it('lets the server resolve an empty instruction and an unbound conversation', () => {
    expect(buildChatRequestRouting({ sourceScope: null, conversationInstruction: ' ' })).toEqual({})
  })
})
