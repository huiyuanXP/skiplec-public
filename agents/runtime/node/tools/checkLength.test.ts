import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createCheckLengthTool } from './checkLength.ts'

describe('check_length', () => {
  it('passes drafts within the limit, counting code points, and stores the last draft', async () => {
    const draftPath = join(mkdtempSync(join(tmpdir(), 'check-length-')), 'draft.md')
    const tool = createCheckLengthTool({ max_chars: 5, draft_path: draftPath })
    const result = await tool.execute('t1', { markdown: '## 笔记' })
    expect(result.details).toEqual({ chars: 5, max_chars: 5 })
    expect(readFileSync(draftPath, 'utf8')).toBe('## 笔记')
  })

  it('fails over the limit with the overage so the agent rewrites', async () => {
    const tool = createCheckLengthTool({ max_chars: 10 })
    await expect(tool.execute('t2', { markdown: 'x'.repeat(15) })).rejects.toThrow(
      'Draft is 15 chars, 5 over the 10-char limit',
    )
  })

  it('measures the reply text preceding the call when no markdown argument is given', async () => {
    const draftPath = join(mkdtempSync(join(tmpdir(), 'check-length-')), 'draft.md')
    const context: Record<string, unknown> = { max_chars: 50, draft_path: draftPath }
    const tool = createCheckLengthTool(context)
    context.latest_assistant_text = '\n## Intro\n\nbody\n'
    const result = await tool.execute('t3', {})
    expect(result.details).toEqual({ chars: 14, max_chars: 50 })
    expect(readFileSync(draftPath, 'utf8')).toBe('## Intro\n\nbody')
    await tool.execute('t4', { markdown: '## Explicit' })
    expect(readFileSync(draftPath, 'utf8')).toBe('## Explicit')
  })

  it('fails without a draft so the agent writes the chapter first', async () => {
    const tool = createCheckLengthTool({ max_chars: 50, latest_assistant_text: '  ' })
    await expect(tool.execute('t5', {})).rejects.toThrow('Write the complete chapter')
  })

  it('requires a positive max_chars in the tool context', () => {
    expect(() => createCheckLengthTool({})).toThrow('max_chars')
  })
})
