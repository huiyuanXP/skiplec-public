import type { AgentTool } from '@mariozechner/pi-agent-core'
import { Type } from 'typebox'

const echoParameters = Type.Object({
  text: Type.String({ description: 'Text to return unchanged.', maxLength: 10000 }),
})

/** Returns its input; the smoke tool for the Node runtime and the reference shape for new tools. */
export function createEchoTool(): AgentTool<typeof echoParameters, { length: number }> {
  return {
    name: 'echo',
    label: 'Echo',
    description: 'Return the given text unchanged.',
    parameters: echoParameters,
    execute: async (_toolCallId, params) => ({
      content: [{ type: 'text', text: params.text }],
      details: { length: params.text.length },
    }),
  }
}
