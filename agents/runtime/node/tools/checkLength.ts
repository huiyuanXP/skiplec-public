import { writeFileSync } from 'node:fs'
import type { AgentTool } from '@mariozechner/pi-agent-core'
import { Type } from 'typebox'

const checkLengthParameters = Type.Object({
  markdown: Type.Optional(
    Type.String({
      description: 'The complete chapter draft; omit it to check the chapter you just wrote as reply text.',
    }),
  ),
})

/** `tool_context` key holding the text of the assistant message that made the current tool call (set by `runNodeAgent`). */
export const LATEST_ASSISTANT_TEXT = 'latest_assistant_text'

/**
 * Measures a draft against `context.max_chars` (code points, like Python `len`).
 * The draft is the `markdown` argument, else the trimmed reply text written before the call
 * (`context.latest_assistant_text`), so the chapter streams as ordinary text.
 * Over the limit it throws, so the agent sees the overage and rewrites; the step ends as `error`.
 * `context.draft_path`, when set, receives every checked draft so the caller can read the last one.
 */
export function createCheckLengthTool(
  context: Record<string, unknown>,
): AgentTool<typeof checkLengthParameters, { chars: number; max_chars: number }> {
  const maxChars = Number(context.max_chars)
  if (!Number.isFinite(maxChars) || maxChars <= 0) throw new Error('check_length needs tool_context.max_chars > 0')
  const draftPath = typeof context.draft_path === 'string' ? context.draft_path : undefined
  return {
    name: 'check_length',
    label: 'Check length',
    description: `Measure the chapter you just wrote as reply text against the ${maxChars}-character limit. Fails with the overage when the draft is too long.`,
    parameters: checkLengthParameters,
    execute: async (_toolCallId, params) => {
      const reply = context[LATEST_ASSISTANT_TEXT]
      const markdown = params.markdown ?? (typeof reply === 'string' ? reply.trim() : '')
      if (!markdown.trim()) {
        throw new Error('No draft found. Write the complete chapter as your reply text, then call check_length.')
      }
      if (draftPath) writeFileSync(draftPath, markdown, 'utf8')
      const chars = [...markdown].length
      if (chars > maxChars) {
        const target = Math.floor(maxChars * 0.9)
        const cut = Math.ceil(((chars - target) / chars) * 100)
        throw new Error(
          `Draft is ${chars} chars, ${chars - maxChars} over the ${maxChars}-char limit. ` +
            `Rewrite it to about ${target} chars (${cut}% shorter) in one pass: merge overlapping points, drop filler and repeated explanations, ` +
            'keep every formula, definition and citation the reader needs. Then write the full rewritten chapter as reply text and call check_length again.',
        )
      }
      return {
        content: [{ type: 'text', text: `OK: ${chars}/${maxChars} chars. Reply with exactly DONE.` }],
        details: { chars, max_chars: maxChars },
      }
    },
  }
}
