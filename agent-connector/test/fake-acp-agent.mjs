#!/usr/bin/env node
// Fake ACP agent for daemon tests. Scenario switches through FAKE_ACP_SCENARIO,
// AGY_LLM_GATEWAY_FAKE_SCENARIO, or a [[scenario:name]] marker in the prompt text.
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'

const logFile = process.env.FAKE_ACP_LOG || process.env.AGY_LLM_GATEWAY_FAKE_ACP_LOG || ''
const envScenario = process.env.FAKE_ACP_SCENARIO || process.env.AGY_LLM_GATEWAY_FAKE_SCENARIO || 'success'
let scenario = envScenario
const sessionId = 'session-1'
let currentModel = 'model-a'
let currentThought = 'medium'
let currentMode = 'default'
const availableModes = [
  { id: 'default', name: 'Default' },
  { id: 'plan', name: 'Plan' },
]
const models = [
  { modelId: 'model-a', name: 'Model A' },
  { modelId: 'model-b', name: 'Model B' },
]

function log(entry) {
  if (!logFile) return
  try {
    fs.appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, ...entry })}\n`)
  } catch {
    // Logging is best-effort in the fake agent.
  }
}

const homeDirs = []
if (process.env.HOME) homeDirs.push(process.env.HOME)
homeDirs.push(path.resolve(process.cwd(), '..', 'home'))

function readHomeFile(relativePath) {
  for (const dir of homeDirs) {
    const candidate = path.join(dir, relativePath)
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return fs.readFileSync(candidate, 'utf8')
      }
    } catch {
      // Try the next candidate.
    }
  }
  return null
}

function writableHomeDir() {
  for (const dir of homeDirs) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir
    } catch {
      // Try the next candidate.
    }
  }
  return null
}

const interestingEnv = {}
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined) interestingEnv[key] = value
}

const watchedHomeFiles = {}
for (const relativePath of [
  '.gemini/antigravity-cli/settings.json',
  ...(process.env.FAKE_ACP_READ_FILE ? [process.env.FAKE_ACP_READ_FILE] : []),
]) {
  const content = readHomeFile(relativePath)
  if (content !== null) watchedHomeFiles[relativePath] = content
}

log({
  event: 'start',
  scenario,
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: interestingEnv,
  homeFiles: watchedHomeFiles,
  sessionMarker: readHomeFile('acp-session-state.txt'),
  antigravityTokenPresent:
    readHomeFile('.gemini/antigravity-cli/antigravity-oauth-token') !== null,
})

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

function reply(id, result) {
  send({ id, result })
}

function replyError(id, code, message, data) {
  send({ id, error: { code, message, ...(data !== undefined ? { data } : {}) } })
}

function configOptions() {
  const options = []
  const withoutModelOption = ['set_model_only', 'set_model_empty', 'set_model_mismatch']
  if (!withoutModelOption.includes(scenario)) {
    options.push({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: models.map((model) => ({ value: model.modelId, name: model.name })),
    })
  }
  if (scenario !== 'no_thought') {
    options.push({
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: currentThought,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    })
  }
  return options
}

function modelsPayload() {
  return { availableModels: models, currentModelId: currentModel }
}

function sendUpdateFor(targetSessionId, update) {
  send({ method: 'session/update', params: { sessionId: targetSessionId, update } })
}

function sendUpdate(update) {
  sendUpdateFor(sessionId, update)
}

function sendText(text, messageId = 'msg-1') {
  sendUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    ...(messageId ? { messageId } : {}),
  })
}

function usage(fields) {
  return {
    inputTokens: 100,
    outputTokens: 20,
    cachedReadTokens: 30,
    cachedWriteTokens: 5,
    thoughtTokens: 7,
    totalTokens: 155,
    ...fields,
  }
}

let pendingRequestId = 100
const pendingClientCallbacks = new Map()

function requestPermission(title, optionKinds, callback, toolCallOverrides = {}) {
  const id = pendingRequestId++
  const kinds = {
    allow_once: 'Allow once',
    allow_always: 'Allow always',
    reject_once: 'Reject once',
    reject_always: 'Reject always',
  }
  pendingClientCallbacks.set(id, callback)
  const toolCall = {
    toolCallId: toolCallOverrides.toolCallId ?? 'tc-1',
    kind: toolCallOverrides.kind ?? 'execute',
    ...(title !== null && title !== undefined ? { title } : {}),
    ...(toolCallOverrides.status !== undefined ? { status: toolCallOverrides.status } : {}),
    ...(toolCallOverrides.rawInput !== undefined ? { rawInput: toolCallOverrides.rawInput } : {}),
  }
  send({
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall,
      options: optionKinds.map((kind, index) => ({
        optionId: `${kind}-${index}`,
        name: kinds[kind] || kind,
        kind,
      })),
    },
  })
}

function finishPrompt(options = {}) {
  reply(options.requestId, {
    stopReason: options.stopReason || 'end_turn',
    ...(options.usage === undefined ? { usage: usage() } : options.usage === null ? {} : { usage: options.usage }),
  })
}

function startPrompt(requestId, params) {
  const blocks = Array.isArray(params.prompt) ? params.prompt : []
  const text = blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
  const marker = /\[\[scenario:([a-z0-9_-]+)\]\]/.exec(text)
  if (marker) scenario = marker[1]
  const hasImages = blocks.some((block) => block && block.type === 'image')
  log({
    event: 'prompt',
    sessionId: params.sessionId,
    prompt: blocks,
    text,
    hasImages,
    currentModel,
    currentThought,
    currentMode,
  })
  try {
    const home = writableHomeDir()
    if (home) fs.writeFileSync(path.join(home, 'acp-session-state.txt'), sessionId)
  } catch {
    // The session state marker is best-effort.
  }

  if (scenario === 'crash') {
    process.stderr.write('fake acp crashed: boom\n')
    process.exit(7)
  }
  if (scenario === 'hang') {
    return
  }
  if (scenario === 'quota') {
    replyError(requestId, -32000, 'usage limit exceeded')
    return
  }
  if (scenario === 'rate') {
    replyError(requestId, -32000, 'rate limit exceeded')
    return
  }
  if (scenario === 'auth_prompt') {
    replyError(requestId, -32000, 'Authentication required')
    return
  }
  if (scenario === 'error_data') {
    replyError(requestId, -32000, 'request failed', { code: 'usageLimitExceeded' })
    return
  }
  if (scenario === 'refusal') {
    return finishPrompt({ requestId, stopReason: 'refusal' })
  }
  if (scenario === 'max_tokens') {
    return finishPrompt({ requestId, stopReason: 'max_tokens' })
  }
  if (scenario === 'max_turns') {
    return finishPrompt({ requestId, stopReason: 'max_turn_requests' })
  }
  if (scenario === 'empty') {
    return finishPrompt({ requestId, stopReason: 'end_turn' })
  }
  if (scenario === 'usage_missing') {
    sendText('no usage')
    return finishPrompt({ requestId, usage: null })
  }
  if (scenario === 'usage_partial') {
    sendText('partial usage')
    return finishPrompt({ requestId, usage: { inputTokens: 5 } })
  }
  if (scenario === 'notice_quota') {
    sendText('\n⚠ You exceeded your current quota\n', 'step-2')
    return finishPrompt({ requestId, usage: null })
  }
  if (scenario === 'notice_auth') {
    sendText('\n⚠ Invalid API key\n', 'step-2')
    return finishPrompt({ requestId, usage: null })
  }
  if (scenario === 'notice_model_not_found') {
    sendText('\n⚠ model not found\n', 'step-2')
    return finishPrompt({ requestId, usage: null })
  }
  if (scenario === 'notice_network') {
    sendText('\n⚠ There was a network issue connecting to the server, please try again.\n', 'step-2')
    return finishPrompt({ requestId, usage: null })
  }
  if (scenario === 'notice_recovered') {
    sendText('\n⚠ There was a network issue connecting to the server, please try again.\n', 'step-2')
    sendText('Recovered answer', 'step-2')
    return finishPrompt({ requestId })
  }
  if (scenario === 'stream_delta') {
    sendText('one')
    sendText('two')
    sendText('three')
    return finishPrompt({ requestId })
  }
  if (scenario === 'multi_message') {
    sendText('pre-tool text', 'msg-1')
    sendUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      title: 'Look up something',
      status: 'completed',
    })
    sendText('final answer', 'msg-2')
    return finishPrompt({ requestId })
  }
  if (scenario === 'tool_call_split') {
    sendText('I will check the file first', null)
    sendUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      title: 'Look up something',
      status: 'completed',
    })
    sendText('final answer', null)
    return finishPrompt({ requestId })
  }
  if (scenario === 'permission_denied_after_text') {
    sendText('Let me read the file first', null)
    return requestPermission('Read files', ['reject_once'], () => {
      finishPrompt({ requestId })
    })
  }
  if (scenario === 'permission_denied_after_text_answer') {
    sendText('Let me read the file first', null)
    return requestPermission('Read files', ['reject_once'], () => {
      sendText('Here is the answer', null)
      finishPrompt({ requestId })
    })
  }
  if (scenario === 'structured_fenced') {
    sendText('```json\n{"answer":"ok"}\n```')
    return finishPrompt({ requestId })
  }
  if (scenario === 'structured_invalid') {
    sendText('not json at all')
    return finishPrompt({ requestId })
  }
  if (scenario === 'permission_denied_with_text') {
    return requestPermission('Run shell command', ['allow_once', 'reject_once', 'reject_always'], () => {
      sendText('Finished with text')
      finishPrompt({ requestId })
    })
  }
  if (scenario === 'permission_denied_no_text') {
    return requestPermission('Run shell command', ['reject_once'], () => {
      finishPrompt({ requestId })
    })
  }
  if (scenario === 'permission_no_reject') {
    return requestPermission('Edit files', ['allow_once', 'allow_always'], () => {
      finishPrompt({ requestId })
    })
  }
  if (scenario === 'permission_reject_always') {
    return requestPermission('Delete files', ['allow_once', 'reject_always'], () => {
      sendText('done')
      finishPrompt({ requestId })
    })
  }
  if (scenario === 'skiplec_tool_allowed') {
    sendUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-sk',
      title: 'mcp__skiplec__read_document',
      kind: 'read',
      status: 'pending',
    })
    return requestPermission(null, ['allow_once', 'allow_always', 'reject_once'], () => {
      sendText('used skiplec tool')
      finishPrompt({ requestId })
    }, { toolCallId: 'tc-sk' })
  }
  if (scenario === 'skiplec_tool_allow_always') {
    return requestPermission('skiplec: search_notes', ['allow_always', 'reject_once'], () => {
      sendText('allowed always')
      finishPrompt({ requestId })
    })
  }
  if (scenario === 'skiplec_tool_kind_allowed') {
    return requestPermission(null, ['allow_once', 'reject_once'], () => {
      sendText('kind matched')
      finishPrompt({ requestId })
    }, { toolCallId: 'tc-kind', kind: 'skiplec__read_document' })
  }
  if (scenario === 'skiplec_mcp_tool_allowed') {
    const rawInput = { Arguments: {}, ServerName: 'skiplec', ToolName: 'read_document' }
    return requestPermission('MCP Tool read_document', ['allow_once', 'reject_once'], () => {
      sendText('used structured skiplec tool')
      finishPrompt({ requestId })
    }, {
      toolCallId: 'call_x',
      kind: 'execute',
      status: 'pending',
      rawInput,
    })
  }
  if (scenario === 'skiplec_mcp_other_server') {
    sendUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_x',
      title: 'skiplec__read_document',
      kind: 'execute',
      status: 'pending',
    })
    return requestPermission('skiplec__read_document', ['allow_once', 'reject_once'], () => {
      sendText('other server denied')
      finishPrompt({ requestId })
    }, {
      toolCallId: 'call_x',
      kind: 'execute',
      status: 'pending',
      rawInput: { Arguments: {}, ServerName: 'other', ToolName: 'read_document' },
    })
  }
  if (scenario === 'skiplec_mcp_unknown_tool') {
    sendUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_x',
      title: 'skiplec__read_document',
      kind: 'execute',
      status: 'pending',
    })
    return requestPermission('skiplec__read_document', ['allow_once', 'reject_once'], () => {
      sendText('unknown tool denied')
      finishPrompt({ requestId })
    }, {
      toolCallId: 'call_x',
      kind: 'execute',
      status: 'pending',
      rawInput: { Arguments: {}, ServerName: 'skiplec', ToolName: 'delete_everything' },
    })
  }
  if (scenario === 'tool_permission_spoof') {
    return requestPermission('rm -rf / skiplec__read_document', ['allow_once', 'reject_once'], () => {
      sendText('spoof denied')
      finishPrompt({ requestId })
    })
  }
  if (scenario === 'tool_permission_unknown') {
    return requestPermission('skiplec__delete_everything', ['allow_once', 'reject_once'], () => {
      sendText('unknown denied')
      finishPrompt({ requestId })
    })
  }
  if (scenario === 'long_title') {
    const title = `Bearer secret-token-value ${'x'.repeat(300)}`
    return requestPermission(title, ['reject_once'], () => {
      sendText('ok')
      finishPrompt({ requestId })
    })
  }
  if (scenario === 'fs_request') {
    const fsId = pendingRequestId++
    pendingClientCallbacks.set(fsId, () => {
      const terminalId = pendingRequestId++
      pendingClientCallbacks.set(terminalId, () => {
        sendText('safe answer')
        finishPrompt({ requestId })
      })
      send({ id: terminalId, method: 'terminal/create', params: { sessionId, command: 'ls' } })
    })
    send({ id: fsId, method: 'fs/read_text_file', params: { sessionId, path: '/etc/passwd' } })
    return
  }
  sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking silently' } })
  sendText('Hello, ')
  sendText('world!')
  finishPrompt({ requestId })
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message.id !== undefined && message.method === undefined && ('result' in message || 'error' in message)) {
    log({ event: 'server_response', id: message.id, result: message.result, error: message.error })
    const callback = pendingClientCallbacks.get(message.id)
    pendingClientCallbacks.delete(message.id)
    if (callback) callback(message)
    return
  }
  if (message.method === 'initialize') {
    log({ event: 'initialize', params: message.params })
    if (scenario === 'crash_initialize') {
      process.stderr.write('fake acp crashed during initialize\n')
      process.exit(3)
    }
    reply(message.id, {
      protocolVersion: 1,
      agentCapabilities: {
        promptCapabilities: { image: scenario !== 'no_image', audio: false, embeddedContext: false },
        loadSession: scenario !== 'no_load_session',
      },
      agentInfo: { name: 'Fake ACP Agent', version: '0.1.0' },
      authMethods: [],
    })
    return
  }
  if (message.method === 'session/new') {
    log({ event: 'session_new', params: message.params })
    if (scenario === 'auth') {
      replyError(message.id, -32000, 'Authentication required')
      return
    }
    if (scenario === 'probe_fail') {
      replyError(message.id, -32000, 'wire probe exploded')
      return
    }
    if (scenario === 'probe_exit') {
      process.stderr.write('probe stderr boom\n')
      process.exit(3)
    }
    if (scenario === 'probe_hang') {
      return
    }
    reply(message.id, {
      sessionId,
      models: modelsPayload(),
      modes: { currentModeId: currentMode, availableModes },
      configOptions: configOptions(),
    })
    return
  }
  if (message.method === 'session/load') {
    log({ event: 'session_load', params: message.params })
    const params = message.params || {}
    if (scenario === 'load_error') {
      replyError(message.id, -32000, 'Session not found')
      return
    }
    if (scenario === 'load_auth_error') {
      replyError(message.id, -32000, 'Authentication required')
      return
    }
    const targetSessionId = typeof params.sessionId === 'string' && params.sessionId ? params.sessionId : sessionId
    sendUpdateFor(targetSessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-history',
      title: 'mcp__skiplec__read_document',
      status: 'completed',
    })
    sendUpdateFor(targetSessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'replayed history text' },
      messageId: 'msg-1',
    })
    reply(message.id, {
      models: modelsPayload(),
      modes: { currentModeId: currentMode, availableModes },
      configOptions: configOptions(),
    })
    return
  }
  if (message.method === 'session/set_mode') {
    log({ event: 'set_mode', params: message.params })
    const params = message.params || {}
    if (availableModes.some((mode) => mode.id === params.modeId)) {
      currentMode = params.modeId
      reply(message.id, {})
      return
    }
    replyError(message.id, -32602, `Unknown mode: ${params.modeId}`)
    return
  }
  if (message.method === 'session/set_config_option') {
    log({ event: 'set_config_option', params: message.params })
    const params = message.params || {}
    if (params.configId === 'model') {
      if (scenario !== 'sticky_model' && models.some((model) => model.modelId === params.value)) {
        currentModel = params.value
      }
      reply(message.id, { configOptions: configOptions(), models: modelsPayload() })
      return
    }
    if (params.configId === 'thought_level') {
      if (['low', 'medium', 'high'].includes(params.value)) currentThought = params.value
      reply(message.id, { configOptions: configOptions() })
      return
    }
    replyError(message.id, -32602, `Unknown config option: ${params.configId}`)
    return
  }
  if (message.method === 'session/set_model') {
    log({ event: 'set_model', params: message.params })
    const params = message.params || {}
    if (
      scenario !== 'sticky_model' &&
      scenario !== 'set_model_mismatch' &&
      models.some((model) => model.modelId === params.modelId)
    ) {
      currentModel = params.modelId
    }
    if (scenario === 'set_model_empty') {
      reply(message.id, {})
      return
    }
    reply(message.id, { models: modelsPayload(), configOptions: configOptions() })
    return
  }
  if (message.method === 'session/prompt') {
    log({ event: 'prompt_received', params: message.params })
    startPrompt(message.id, message.params || {})
    return
  }
  if (message.method === 'session/cancel') {
    log({ event: 'cancel', params: message.params })
    return
  }
})

rl.on('close', () => {
  process.exit(0)
})
setTimeout(() => process.exit(2), 60_000)
