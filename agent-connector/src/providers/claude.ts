import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  query,
  type Options,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'

import { claudeCredentialSource } from '../credential-sync.js'
import { redactText } from '../log.js'
import {
  CLAUDE_CREDENTIAL_FILE,
  checkSandboxAvailability,
  createProviderSandbox,
  denyToolPermission,
  isExecutable,
  isSandboxRuntimeFailure,
  type ProviderSandbox,
} from '../policy.js'
import {
  abortToError,
  DAEMON_NAME,
  DAEMON_VERSION,
  DaemonError,
  PROTOCOL_VERSION,
  type RunImage,
} from '../protocol.js'
import { terminateProcessTree } from '../process-tree.js'
import {
  availableProviderStatus,
  builtinProviderDescriptor,
  describeProvider,
  NATIVE_PROVIDER_CAPABILITIES,
  unavailableProviderStatus,
  type ProviderDescriptor,
  type ProviderStatus,
} from './catalog.js'
import { classifyProviderFailure } from './errors.js'
import { makeUsage, type AgentProvider, type ProviderConfig, type ProviderResult, type ProviderRunInput } from './types.js'

export const CLAUDE_LABEL = 'Claude Code'
const DEFAULT_MAX_TURNS = 1
/**
 * Claude Code accepts up to five StructuredOutput attempts, and each attempt after a validation
 * mismatch consumes another turn. Five turns let the schema loop exhaust its attempts and report
 * error_max_structured_output_retries instead of error_max_turns.
 */
const STRUCTURED_OUTPUT_MAX_TURNS = 5
export const CLAUDE_ALLOWED_HOSTS = [
  'api.anthropic.com',
  'claude.ai',
  'console.anthropic.com',
  'platform.claude.com',
] as const

/** Built-in and harness tools removed from every Claude Agent session; StructuredOutput stays for outputSchema. */
export const CLAUDE_DISALLOWED_TOOLS = [
  'Bash',
  'BashOutput',
  'KillShell',
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'NotebookEdit',
  'Task',
  'TaskOutput',
  'TaskStop',
  'Agent',
  'Skill',
  'TodoWrite',
  'ExitPlanMode',
  'EnterPlanMode',
  'AskUserQuestion',
  'SendMessage',
  'ListMcpResourcesTool',
  'ReadMcpResourceTool',
  'mcp__*',
] as const

const CLAUDE_RESUME_NOT_FOUND = 'No conversation found with session ID'

/** Claude Code modes exposed by the daemon; every other value is rejected before a sandbox exists. */
export function claudePermissionMode(mode: string | undefined): 'default' | 'plan' {
  if (mode === undefined || mode === 'default') return 'default'
  if (mode === 'plan') return 'plan'
  throw new DaemonError('invalid_request', `Unsupported Claude Code mode: ${mode}. Use default or plan.`)
}

function claudePrompt(prompt: string, images: readonly RunImage[]): string | AsyncIterable<SDKUserMessage> {
  if (!images.length) return prompt
  return (async function* () {
    yield {
      type: 'user' as const,
      message: {
        role: 'user' as const,
        content: [
          ...images.map((image) => ({
            type: 'image' as const,
            source: {
              type: 'base64' as const,
              media_type: image.media_type,
              data: image.data,
            },
          })),
          { type: 'text' as const, text: prompt },
        ],
      },
      parent_tool_use_id: null,
    }
  })()
}

function claudeStatus(config: ProviderConfig): ProviderStatus {
  if (!isExecutable(config.claudeBin)) {
    return unavailableProviderStatus(
      'not_installed',
      `Claude Code executable was not found at ${config.claudeBin}. Install Claude Code or set SKIPLEC_CLAUDE_BIN, then retry.`,
    )
  }
  const platform = config.platform ?? process.platform
  const credentialFile = path.join(os.homedir(), '.claude', '.credentials.json')
  if (platform !== 'darwin' && !fs.existsSync(credentialFile)) {
    return unavailableProviderStatus(
      'not_signed_in',
      'Claude Code is not signed in on this computer. Run `claude` in a terminal, sign in, then retry.',
    )
  }
  const sandbox = checkSandboxAvailability({
    platform,
    ...(config.sandboxBin ? { override: config.sandboxBin } : {}),
    ...(config.codexBin ? { bundledBin: config.codexBin } : {}),
  })
  if (!sandbox.available) return unavailableProviderStatus(sandbox.code, sandbox.reason)
  return availableProviderStatus()
}

export class ClaudeProvider implements AgentProvider {
  readonly name = 'claude'

  constructor(private readonly config: ProviderConfig) {}

  describe(): ProviderDescriptor {
    return describeProvider(builtinProviderDescriptor('claude'), claudeStatus(this.config), NATIVE_PROVIDER_CAPABILITIES)
  }

  async run(input: ProviderRunInput): Promise<ProviderResult> {
    const permissionMode = claudePermissionMode(input.mode)
    if (!fs.existsSync(this.config.claudeBin)) {
      throw new DaemonError(
        'provider_unavailable',
        `Claude Code executable is missing at ${this.config.claudeBin}; set SKIPLEC_CLAUDE_BIN`,
      )
    }
    const executable = fs.realpathSync(this.config.claudeBin)
    const credentialSource = claudeCredentialSource({
      homeDir: os.homedir(),
      stateDir: this.config.stateDir,
      ...(this.config.platform ? { platform: this.config.platform } : {}),
      ...(this.config.securityBin ? { securityBin: this.config.securityBin } : {}),
    })
    const sandbox = await createProviderSandbox({
      provider: this.name,
      executable,
      bundledSandboxBin: this.config.codexBin,
      sandboxBin: this.config.sandboxBin,
      allowedHosts: CLAUDE_ALLOWED_HOSTS,
      configEnv: ({ configDir }) => ({
        CLAUDE_CONFIG_DIR: configDir,
        CLAUDE_AGENT_SDK_CLIENT_APP: `${DAEMON_NAME}/${DAEMON_VERSION}`,
      }),
      credentialSource,
      stateDir: this.config.stateDir,
      ...(this.config.credentialLockTimeoutMs !== undefined
        ? { credentialLockTimeoutMs: this.config.credentialLockTimeoutMs }
        : {}),
      ...(this.config.runWriteLimitBytes !== undefined
        ? { maxWriteBytes: this.config.runWriteLimitBytes }
        : {}),
      ...(this.config.runProviderWriteLimitBytes !== undefined
        ? { maxProviderWriteBytes: this.config.runProviderWriteLimitBytes }
        : {}),
      ...(this.config.runWriteLimitCheckIntervalMs !== undefined
        ? { writeLimitCheckIntervalMs: this.config.runWriteLimitCheckIntervalMs }
        : {}),
      credentialName: CLAUDE_CREDENTIAL_FILE,
      inputFiles: {
        'prompt.txt': input.prompt,
        ...(input.systemPrompt ? { 'system_prompt.txt': input.systemPrompt } : {}),
      },
      ...(input.tools && input.tools.length > 0 && input.callTool
        ? { tools: { list: input.tools, call: input.callTool } }
        : {}),
      ...(input.session ? { session: input.session } : {}),
      ...(this.config.platform ? { platform: this.config.platform } : {}),
      log: input.log,
    })
    try {
      const result = await this.runInSandbox(input, executable, sandbox, permissionMode)
      if (input.session && result.harness_session_id) {
        if (!(await sandbox.saveSession(result.harness_session_id))) {
          delete result.harness_session_id
        }
      }
      return result
    } finally {
      await sandbox.cleanup()
    }
  }

  private async runInSandbox(
    input: ProviderRunInput,
    executable: string,
    sandbox: ProviderSandbox,
    permissionMode: 'default' | 'plan',
  ): Promise<ProviderResult> {
    const controller = new AbortController()
    let childPid: number | undefined
    let stderrTail = ''
    let aborted = false
    let lastError: unknown

    const killChild = async (graceMs = 800): Promise<void> => {
      if (childPid) await terminateProcessTree(childPid, graceMs)
    }

    const maxTurns = input.outputSchema
      ? Math.max(input.maxTurns ?? DEFAULT_MAX_TURNS, STRUCTURED_OUTPUT_MAX_TURNS)
      : (input.maxTurns ?? DEFAULT_MAX_TURNS)
    const toolServer = sandbox.toolServer
    const allowedTools = toolServer ? (input.tools ?? []).map((tool) => `mcp__skiplec__${tool.name}`) : []
    const allowedToolNames = new Set(allowedTools)
    const options: Options = {
      model: input.model,
      pathToClaudeCodeExecutable: executable,
      settingSources: [],
      tools: [],
      allowedTools,
      disallowedTools: [...CLAUDE_DISALLOWED_TOOLS.filter((name) => !(toolServer && name === 'mcp__*'))],
      canUseTool: async (toolName, toolInput) =>
        allowedToolNames.has(toolName)
          ? { behavior: 'allow', updatedInput: toolInput }
          : denyToolPermission(this.name, toolName, input.log),
      permissionMode,
      maxTurns,
      cwd: sandbox.workspaceDir,
      env: sandbox.env,
      abortController: controller,
      persistSession: Boolean(input.session),
      ...(sandbox.resumedSessionId ? { resume: sandbox.resumedSessionId } : {}),
      ...(toolServer
        ? {
            mcpServers: {
              skiplec: {
                type: 'stdio' as const,
                command: toolServer.command,
                args: toolServer.args,
                alwaysLoad: true,
              },
            },
            // Keep the Skiplec MCP server on --mcp-config so the pinned CLI registers it at launch.
            mcpServersDelivery: 'argv' as const,
          }
        : {}),
      strictMcpConfig: true,
      ...(input.onText ? { includePartialMessages: true } : {}),
      spawnClaudeCodeProcess: (spawnOptions) => {
        const wrapped = sandbox.wrap(spawnOptions.command, spawnOptions.args)
        const child = spawn(wrapped.command, wrapped.args, {
          cwd: wrapped.cwd,
          env: wrapped.env as NodeJS.ProcessEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        })
        if (child.pid) {
          childPid = child.pid
          input.registerChild(child.pid)
          child.once('exit', () => {
            if (child.pid) input.unregisterChild(child.pid)
          })
        }
        child.stderr?.on('data', (chunk: Buffer | string) => {
          stderrTail = `${stderrTail}${chunk.toString()}`.slice(-4000)
        })
        child.once('error', (error) => {
          lastError = error
        })
        spawnOptions.signal.addEventListener('abort', () => void killChild(300), { once: true })
        if (input.signal.aborted) void killChild(300)
        return child
      },
      ...(input.outputSchema ? { outputFormat: { type: 'json_schema' as const, schema: input.outputSchema } } : {}),
      ...(input.systemPrompt
        ? { systemPrompt: { type: 'preset' as const, preset: 'claude_code' as const, append: input.systemPrompt } }
        : {}),
      ...(input.effort ? { effort: input.effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max' } : {}),
    }

    let writeLimitError: DaemonError | undefined
    let rejectQuota: (error: DaemonError) => void = () => undefined
    const quotaPromise = new Promise<never>((_, reject) => {
      rejectQuota = reject
    })
    quotaPromise.catch(() => undefined)
    const stopWriteLimitMonitor = sandbox.watchWriteLimit((error) => {
      writeLimitError = error
      rejectQuota(error)
      controller.abort(error)
      void killChild(300)
    })

    const iterator = query({ prompt: claudePrompt(input.prompt, input.images ?? []), options })[
      Symbol.asyncIterator
    ]()
    const onAbort = () => {
      aborted = true
      controller.abort()
      void killChild(300)
    }
    const abortPromise = new Promise<never>((_, reject) => {
      if (input.signal.aborted) {
        onAbort()
        reject(abortToError(input.signal.reason))
        return
      }
      input.signal.addEventListener(
        'abort',
        () => {
          onAbort()
          reject(abortToError(input.signal.reason))
        },
        { once: true },
      )
    })
    // Keep an immediately rejected abort promise from surfacing as unhandled before the first race.
    abortPromise.catch(() => undefined)

    let resultMessage: SDKResultMessage | undefined
    const initInfo: Record<string, unknown> = {}
    try {
      for (;;) {
        const next = await Promise.race([iterator.next(), abortPromise, quotaPromise])
        if (writeLimitError) throw writeLimitError
        if (next.done) break
        const message: SDKMessage = next.value
        if (message.type === 'system' && message.subtype === 'init') {
          initInfo.tools = message.tools
          initInfo.mcp_servers = (message.mcp_servers ?? []).map((server) => server.name)
          initInfo.permission_mode = message.permissionMode
          initInfo.claude_code_version = message.claude_code_version
          initInfo.agents = message.agents
          const rawInit = message as unknown as Record<string, unknown>
          initInfo.hooks = rawInit.hooks ? Object.keys(rawInit.hooks as Record<string, unknown>) : []
          initInfo.plugins = (message.plugins ?? []).map((plugin) => plugin.name)
          initInfo.slash_command_count = (message.slash_commands ?? []).length
          input.log('provider_init', {
            provider: this.name,
            model: message.model,
            tools: message.tools,
            mcp_servers: initInfo.mcp_servers,
            permission_mode: message.permissionMode,
            claude_code_version: message.claude_code_version,
          })
        }
        if (message.type === 'stream_event') {
          const event = message.event
          if (
            !message.parent_tool_use_id &&
            event.type === 'content_block_delta' &&
            event.delta.type === 'text_delta' &&
            event.delta.text
          ) {
            input.onText?.(event.delta.text)
          }
        }
        if (message.type === 'result') resultMessage = message
        if (aborted) throw abortToError(input.signal.reason)
      }
    } catch (error) {
      if (writeLimitError) throw writeLimitError
      if (aborted) throw abortToError(input.signal.reason)
      const message = error instanceof Error ? error.message : String(error)
      const combined = `${message}${stderrTail ? `\n${stderrTail}` : ''}`
      if (sandbox.resumedSessionId && combined.includes(CLAUDE_RESUME_NOT_FOUND)) {
        throw new DaemonError('session_not_found', 'The saved Claude Code session could not be loaded')
      }
      if (error instanceof DaemonError) throw error
      if (lastError && (lastError as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new DaemonError('provider_unavailable', `Claude Code executable could not start: ${this.config.claudeBin}`)
      }
      if (isSandboxRuntimeFailure(combined)) {
        throw new DaemonError('provider_unavailable', redactText(`Claude sandbox failed: ${combined}`))
      }
      throw classifyProviderFailure(CLAUDE_LABEL, combined)
    } finally {
      stopWriteLimitMonitor()
      if (childPid) await killChild()
    }

    if (writeLimitError) throw writeLimitError
    if (!resultMessage) {
      if (sandbox.resumedSessionId && stderrTail.includes(CLAUDE_RESUME_NOT_FOUND)) {
        throw new DaemonError('session_not_found', 'The saved Claude Code session could not be loaded')
      }
      throw new DaemonError(
        'provider_error',
        redactText(`Claude provider returned no result${stderrTail ? `: ${stderrTail}` : ''}`),
      )
    }
    if (resultMessage.is_error || resultMessage.subtype !== 'success') {
      const resultErrors = resultMessage.subtype === 'success' ? undefined : resultMessage.errors
      const resultErrorText = [
        resultErrors?.join('; '),
        resultMessage.subtype === 'success' ? resultMessage.result : '',
        stderrTail,
      ]
        .filter(Boolean)
        .join('\n')
      if (sandbox.resumedSessionId && resultErrorText.includes(CLAUDE_RESUME_NOT_FOUND)) {
        throw new DaemonError('session_not_found', 'The saved Claude Code session could not be loaded')
      }
      if (resultMessage.subtype === 'error_max_turns') {
        if (input.session) {
          throw new DaemonError(
            'provider_error',
            'Claude Code used all of its tool turns before answering. Ask a narrower question, then retry.',
          )
        }
        const detail = resultMessage.errors?.join('; ')
        throw new DaemonError(
          'provider_error',
          redactText(
            `Claude Code hit the maxTurns limit before finishing${detail ? `: ${detail}` : ''}. ` +
              'Raise max_turns or simplify the request.',
          ),
        )
      }
      if (resultMessage.subtype === 'error_max_structured_output_retries') {
        const detail = resultMessage.errors?.join('; ')
        throw new DaemonError(
          'provider_error',
          redactText(
            `Claude Code could not produce valid structured output within its retry limit${detail ? `: ${detail}` : ''}. ` +
              'Simplify the schema or prompt, then retry.',
          ),
        )
      }
      const status = 'api_error_status' in resultMessage ? resultMessage.api_error_status : undefined
      const message =
        resultMessage.subtype === 'success'
          ? resultMessage.result
          : [resultMessage.errors?.join('; '), stderrTail].filter(Boolean).join('\n') || resultMessage.subtype
      throw classifyProviderFailure(CLAUDE_LABEL, message, {
        ...(typeof status === 'number' ? { status } : {}),
      })
    }

    const usage = (resultMessage.usage ?? {}) as Record<string, unknown>
    const result: ProviderResult = {
      text: resultMessage.result ?? '',
      usage: makeUsage({
        input_tokens: usage.input_tokens as number | undefined,
        output_tokens: usage.output_tokens as number | undefined,
        cache_read_tokens: usage.cache_read_input_tokens as number | undefined,
        cache_write_tokens: usage.cache_creation_input_tokens as number | undefined,
      }),
      provider_meta: {
        ...initInfo,
        subtype: resultMessage.subtype,
        num_turns: resultMessage.num_turns,
        protocol_version: PROTOCOL_VERSION,
      },
    }
    if (input.session && resultMessage.session_id) result.harness_session_id = resultMessage.session_id
    if (resultMessage.structured_output !== undefined) result.structured_output = resultMessage.structured_output
    return result
  }
}
