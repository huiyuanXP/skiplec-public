import type { StreamFn } from '@mariozechner/pi-agent-core'
import { EventStream, type AssistantMessage, type AssistantMessageEvent, type Context } from '@mariozechner/pi-ai'
import { describe, expect, it } from 'vitest'
import { AgentRunError, runNodeAgent } from './runNodeAgent.ts'

const USAGE = {
  input: 10,
  output: 5,
  cacheRead: 3,
  cacheWrite: 1,
  totalTokens: 19,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
}

function reply(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'skiplec',
    model: 'test-model',
    usage: USAGE,
    stopReason,
    timestamp: 0,
  }
}

function scriptedStream(turns: AssistantMessage[], contexts: Context[]): StreamFn {
  return (_model, context) => {
    contexts.push(JSON.parse(JSON.stringify(context)) as Context)
    const message = turns[Math.min(contexts.length - 1, turns.length - 1)]
    const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
      (event) => event.type === 'done',
      (event) => (event.type === 'done' ? event.message : message),
    )
    stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message })
    return stream as ReturnType<StreamFn>
  }
}

const echoCall = (id: string) =>
  reply([{ type: 'toolCall', id, name: 'echo', arguments: { text: 'x'.repeat(200) } }], 'toolUse')

describe('runNodeAgent', () => {
  it('runs registered tools under the tool-result budget and reports steps and usage', async () => {
    const contexts: Context[] = []
    const output = await runNodeAgent(
      {
        system: 'test system',
        messages: [{ role: 'user', content: 'echo please' }],
        tools: ['echo'],
        model: 'test-model',
        budget: { max_tool_result_chars: 50 },
      },
      {},
      scriptedStream([echoCall('call-1'), reply([{ type: 'text', text: 'done' }], 'stop')], contexts),
    )

    expect(contexts[0].systemPrompt).toBe('test system')
    expect(contexts[0].tools?.map((tool) => tool.name)).toEqual(['echo'])
    const toolResult = contexts[1].messages.find((message) => message.role === 'toolResult')
    const toolText =
      toolResult?.role === 'toolResult' && toolResult.content[0].type === 'text' ? toolResult.content[0].text : ''
    expect(toolText.length).toBeLessThanOrEqual(50)
    expect(toolText).toContain('[truncated')
    expect(output).toEqual({
      final_text: 'done',
      steps: [{ kind: 'tool', id: 'call-1', tool: 'echo', status: 'done' }],
      usage: { input_tokens: 20, output_tokens: 10, cache_read_tokens: 6, cache_write_tokens: 2, cost: 1 },
      tool_context: {},
    })
  })

  it('returns the tool_context edited by tools', async () => {
    const editCall = reply(
      [{ type: 'toolCall', id: 'edit-1', name: 'edit_block', arguments: { block_id: 'b1', text: '$x^2$' } }],
      'toolUse',
    )
    const output = await runNodeAgent(
      {
        system: 's',
        messages: [{ role: 'user', content: 'fix b1' }],
        tools: ['edit_block'],
        model: 'm',
        tool_context: { document: { blocks: [{ id: 'b1', text: '$x^$' }] } },
      },
      {},
      scriptedStream([editCall, reply([{ type: 'text', text: 'fixed' }], 'stop')], []),
    )
    expect(output.tool_context).toEqual({ document: { blocks: [{ id: 'b1', text: '$x^2$' }] } })
  })

  it('requires the gateway credentials even with an upstream key in the environment', async () => {
    await expect(
      runNodeAgent(
        { system: 's', messages: [{ role: 'user', content: 'hi' }], model: 'test-model' },
        { UPSTREAM_BASE_URL: 'https://upstream.example', UPSTREAM_API_KEY: 'k' },
      ),
    ).rejects.toThrow('GATEWAY_BASE_URL and GATEWAY_API_KEY are required')
  })

  it('uses the loopback gateway and its token for model calls', async () => {
    const env = { GATEWAY_BASE_URL: 'http://127.0.0.1:1234/v1', GATEWAY_API_KEY: 'gw_test' }
    const stream = scriptedStream([reply([{ type: 'text', text: 'ok' }], 'stop')], [])
    const output = await runNodeAgent(
      { system: 's', messages: [{ role: 'user', content: 'hi' }], model: 'test-model' },
      env,
      (model, context, options) => {
        expect(model.baseUrl).toBe(env.GATEWAY_BASE_URL)
        expect(options?.apiKey).toBe(env.GATEWAY_API_KEY)
        return stream(model, context, options)
      },
    )
    expect(output.final_text).toBe('ok')
  })

  it('fails the run once the provider turn limit is exceeded', async () => {
    const contexts: Context[] = []
    const run = runNodeAgent(
      { system: 's', messages: [{ role: 'user', content: 'loop' }], tools: ['echo'], model: 'm', max_turns: 2 },
      {},
      scriptedStream([echoCall('loop')], contexts),
    )
    await expect(run).rejects.toThrow('maximum provider turn limit (2)')
    const error = await run.catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AgentRunError)
    expect((error as AgentRunError).output.usage.output_tokens).toBe(10) // usage of the turns that ran
    expect(contexts).toHaveLength(2)
  })
})
