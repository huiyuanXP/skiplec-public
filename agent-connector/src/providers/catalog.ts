import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { DaemonError } from '../protocol.js'

export type BuiltinProviderId = 'claude' | 'codex' | 'antigravity'
export type ProviderExtends = BuiltinProviderId | 'acp'

export interface ProviderOptionDescriptor {
  id: string
  label: string
}

export interface ProviderModelDescriptor {
  id: string
  label: string
  thinking_options: ProviderOptionDescriptor[]
}

/** User-facing availability of a Provider, checked synchronously on every handshake and health call. */
export interface ProviderStatus {
  available: boolean
  code: string
  reason: string
}

export interface ProviderCapabilities {
  images: boolean
  structured_output: 'native' | 'prompted'
  streaming: boolean
}

export interface ProviderDescriptorBase {
  id: string
  label: string
  extends: ProviderExtends
  description?: string
  models: ProviderModelDescriptor[]
  modes: ProviderOptionDescriptor[]
  thinking_options: ProviderOptionDescriptor[]
}

export interface ProviderDescriptor extends ProviderDescriptorBase {
  status: ProviderStatus
  capabilities: ProviderCapabilities
}

export interface ResolvedProvider {
  descriptor: ProviderDescriptorBase
  command: string[]
  env: Record<string, string>
  allowedHosts: string[]
  homeFiles: string[]
  runtimePaths: string[]
}

export function availableProviderStatus(): ProviderStatus {
  return { available: true, code: '', reason: '' }
}

export function unavailableProviderStatus(code: string, reason: string): ProviderStatus {
  return { available: false, code, reason }
}

export function describeProvider(
  base: ProviderDescriptorBase,
  status: ProviderStatus,
  capabilities: ProviderCapabilities,
): ProviderDescriptor {
  return { ...base, status, capabilities }
}

/** Providers whose native adapter takes images, structured output and token streaming directly. */
export const NATIVE_PROVIDER_CAPABILITIES: ProviderCapabilities = {
  images: true,
  structured_output: 'native',
  streaming: true,
}

/** Providers without an adapter yet report no optional capabilities. */
export const PENDING_PROVIDER_CAPABILITIES: ProviderCapabilities = {
  images: false,
  structured_output: 'prompted',
  streaming: false,
}

const BUILTIN_IDS = new Set<string>(['pi', 'claude', 'codex', 'antigravity'])
const PROVIDER_ID_RE = /^[a-z][a-z0-9-]*$/

function option(id: string, label: string): ProviderOptionDescriptor {
  return { id, label }
}

const THINKING_LEVELS = [
  option('low', 'Low'),
  option('medium', 'Medium'),
  option('high', 'High'),
  option('xhigh', 'Extra high'),
  option('max', 'Max'),
]

function thinkingLevels(): ProviderOptionDescriptor[] {
  return THINKING_LEVELS.map((entry) => ({ ...entry }))
}

function model(id: string, label: string): ProviderModelDescriptor {
  return { id, label, thinking_options: thinkingLevels() }
}

export function builtinProviderDescriptors(): ProviderDescriptorBase[] {
  return [
    {
      id: 'claude',
      label: 'Claude Code',
      extends: 'claude',
      models: [
        model('claude-opus-5-6', 'Opus 5.6'),
        model('claude-fable-5-2', 'Fable 5.2'),
        model('claude-sonnet-5-6', 'Sonnet 5.6'),
        model('claude-haiku-5-5', 'Haiku 5.5'),
      ],
      modes: [option('default', 'Default'), option('plan', 'Plan')],
      thinking_options: thinkingLevels(),
    },
    {
      id: 'codex',
      label: 'Codex',
      extends: 'codex',
      models: [
        model('gpt-6.3-astra', 'GPT-6.3 Astra'),
        model('gpt-6.2-sol', 'GPT-6.2 Sol'),
        model('gpt-6.1-terra', 'GPT-6.1 Terra'),
        model('gpt-6-luna', 'GPT-6 Luna'),
      ],
      modes: [
        option('read-only', 'Read only'),
        option('workspace-write', 'Workspace write'),
        option('danger-full-access', 'Full access'),
      ],
      thinking_options: thinkingLevels(),
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      extends: 'antigravity',
      models: [],
      modes: [
        option('default', 'Default'),
        option('plan', 'Plan'),
        option('accept-edits', 'Accept edits'),
        option('auto', 'Auto'),
      ],
      thinking_options: thinkingLevels(),
    },
  ]
}

export function builtinProviderDescriptor(id: BuiltinProviderId): ProviderDescriptorBase {
  const descriptor = builtinProviderDescriptors().find((entry) => entry.id === id)
  if (!descriptor) throw new DaemonError('internal', `Unknown built-in provider ${id}`)
  return descriptor
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalid(filePath: string, detail: string): never {
  throw new DaemonError('internal', `Invalid providers file ${filePath}: ${detail}`)
}

function parseOptionList(
  filePath: string,
  fieldPath: string,
  raw: unknown,
): ProviderOptionDescriptor[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) invalid(filePath, `${fieldPath} must be an array`)
  const seen = new Set<string>()
  const result: ProviderOptionDescriptor[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const entryPath = `${fieldPath}[${index}]`
    const entry = raw[index]
    if (!isPlainObject(entry)) invalid(filePath, `${entryPath} must be an object`)
    const id = entry.id
    if (typeof id !== 'string' || !id.trim()) {
      invalid(filePath, `${entryPath}.id must be a non-empty string`)
    }
    const normalizedId = id.trim()
    let label = normalizedId
    if (entry.label !== undefined) {
      if (typeof entry.label !== 'string' || !entry.label.trim()) {
        invalid(filePath, `${entryPath}.label must be a non-empty string`)
      }
      label = entry.label.trim()
    }
    if (seen.has(normalizedId)) continue
    seen.add(normalizedId)
    result.push({ id: normalizedId, label })
  }
  return result
}

function parseModels(filePath: string, providerId: string, raw: unknown): ProviderModelDescriptor[] {
  if (raw === undefined) return []
  const fieldPath = `providers.${providerId}.models`
  if (!Array.isArray(raw)) invalid(filePath, `${fieldPath} must be an array`)
  const seen = new Set<string>()
  const result: ProviderModelDescriptor[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const entryPath = `${fieldPath}[${index}]`
    const entry = raw[index]
    if (!isPlainObject(entry)) invalid(filePath, `${entryPath} must be an object`)
    const id = entry.id
    if (typeof id !== 'string' || !id.trim()) {
      invalid(filePath, `${entryPath}.id must be a non-empty string`)
    }
    const normalizedId = id.trim()
    if (seen.has(normalizedId)) {
      invalid(filePath, `${entryPath}.id duplicates model id "${normalizedId}"`)
    }
    seen.add(normalizedId)
    let label = normalizedId
    if (entry.label !== undefined) {
      if (typeof entry.label !== 'string' || !entry.label.trim()) {
        invalid(filePath, `${entryPath}.label must be a non-empty string`)
      }
      label = entry.label.trim()
    }
    result.push({
      id: normalizedId,
      label,
      thinking_options: parseOptionList(filePath, `${entryPath}.thinkingOptions`, entry.thinkingOptions),
    })
  }
  return result
}

function parseCommand(filePath: string, fieldPath: string, raw: unknown): string[] {
  if (typeof raw === 'string') {
    if (!raw.trim()) invalid(filePath, `${fieldPath} must be a non-empty string or a non-empty string array`)
    return [raw]
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    invalid(filePath, `${fieldPath} must be a non-empty string or a non-empty string array`)
  }
  const command: string[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const part = raw[index]
    if (typeof part !== 'string' || !part.trim()) {
      invalid(filePath, `${fieldPath}[${index}] must be a non-empty string`)
    }
    command.push(part)
  }
  return command
}

function parseEnv(filePath: string, fieldPath: string, raw: unknown): Record<string, string> {
  if (raw === undefined) return {}
  if (!isPlainObject(raw)) invalid(filePath, `${fieldPath} must be an object`)
  const entries: Array<[string, string]> = []
  for (const [key, value] of Object.entries(raw)) {
    if (!key.trim()) invalid(filePath, `${fieldPath} keys must be non-empty strings`)
    if (typeof value !== 'string') invalid(filePath, `${fieldPath}.${key} must be a string`)
    entries.push([key, value])
  }
  return Object.fromEntries(entries)
}

const HOSTNAME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

function normalizeAllowedHost(value: string): string | undefined {
  const host = value.trim().toLowerCase().replace(/\.$/, '')
  if (!host || host.length > 253 || net.isIP(host) !== 0) return undefined
  if (!host.split('.').every((label) => HOSTNAME_LABEL_RE.test(label))) return undefined
  return host
}

function parseAllowedHosts(filePath: string, fieldPath: string, raw: unknown): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) invalid(filePath, `${fieldPath} must be an array`)
  const hosts: string[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const entryPath = `${fieldPath}[${index}]`
    const entry = raw[index]
    if (typeof entry !== 'string' || !entry.trim()) {
      invalid(filePath, `${entryPath} must be a non-empty hostname string`)
    }
    const normalized = normalizeAllowedHost(entry)
    if (!normalized) {
      invalid(filePath, `${entryPath} must be a hostname without a scheme, port or wildcard`)
    }
    if (!hosts.includes(normalized)) hosts.push(normalized)
  }
  return hosts
}

function parseRelativeHomeFiles(filePath: string, fieldPath: string, raw: unknown): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) invalid(filePath, `${fieldPath} must be an array`)
  const files: string[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const entryPath = `${fieldPath}[${index}]`
    const entry = raw[index]
    if (typeof entry !== 'string' || !entry.trim()) {
      invalid(filePath, `${entryPath} must be a non-empty string`)
    }
    if (entry.includes('\0') || entry.includes('\\')) {
      invalid(filePath, `${entryPath} must be a relative HOME path`)
    }
    if (path.isAbsolute(entry) || /^[A-Za-z]:/.test(entry)) {
      invalid(filePath, `${entryPath} must be relative to HOME`)
    }
    const normalized = path.normalize(entry.trim())
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith(`..${path.sep}`)) {
      invalid(filePath, `${entryPath} must stay inside HOME`)
    }
    if (!files.includes(normalized)) files.push(normalized)
  }
  return files
}

function realPathOrResolved(value: string): string {
  try {
    return fs.realpathSync(value)
  } catch {
    return path.resolve(value)
  }
}

function containsPath(ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return true
  const prefix = ancestor.endsWith(path.sep) ? ancestor : `${ancestor}${path.sep}`
  return descendant.startsWith(prefix)
}

function parseRuntimePaths(filePath: string, fieldPath: string, raw: unknown): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) invalid(filePath, `${fieldPath} must be an array`)
  const realHome = realPathOrResolved(os.homedir())
  const paths: string[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const entryPath = `${fieldPath}[${index}]`
    const entry = raw[index]
    if (typeof entry !== 'string' || !entry.trim()) {
      invalid(filePath, `${entryPath} must be a non-empty absolute path`)
    }
    if (!path.isAbsolute(entry.trim())) {
      invalid(filePath, `${entryPath} must be an absolute path`)
    }
    const normalized = path.resolve(entry.trim())
    if (containsPath(realPathOrResolved(normalized), realHome)) {
      invalid(
        filePath,
        `${entryPath} must not equal HOME or contain HOME; mounting it would expose the user home directory to the sandbox`,
      )
    }
    if (!paths.includes(normalized)) paths.push(normalized)
  }
  return paths
}

export function resolveProvidersFile(filePath: string): ResolvedProvider[] {
  let text: string
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return []
    throw new DaemonError(
      'internal',
      `Providers file ${filePath} could not be read (${code ?? 'unknown error'})`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    invalid(filePath, 'file is not valid JSON')
  }
  if (!isPlainObject(parsed)) invalid(filePath, 'top-level value must be an object')
  const rawProviders = parsed.providers
  if (rawProviders === undefined) return []
  if (!isPlainObject(rawProviders)) invalid(filePath, 'providers must be an object')

  const resolved: ResolvedProvider[] = []
  for (const [id, rawProvider] of Object.entries(rawProviders)) {
    if (!PROVIDER_ID_RE.test(id)) {
      invalid(filePath, 'Provider ids must match ^[a-z][a-z0-9-]*$')
    }
    if (BUILTIN_IDS.has(id)) invalid(filePath, `provider id "${id}" is reserved`)
    if (!isPlainObject(rawProvider)) invalid(filePath, `providers.${id} must be an object`)
    if (rawProvider.extends !== 'acp') {
      invalid(filePath, `providers.${id}.extends must be "acp"`)
    }
    let label = id
    if (rawProvider.label !== undefined) {
      if (typeof rawProvider.label !== 'string' || !rawProvider.label.trim()) {
        invalid(filePath, `providers.${id}.label must be a non-empty string`)
      }
      label = rawProvider.label.trim()
    }
    let description: string | undefined
    if (rawProvider.description !== undefined) {
      if (typeof rawProvider.description !== 'string') {
        invalid(filePath, `providers.${id}.description must be a string`)
      }
      const trimmed = rawProvider.description.trim()
      if (trimmed) description = trimmed
    }
    const command = parseCommand(filePath, `providers.${id}.command`, rawProvider.command)
    const env = parseEnv(filePath, `providers.${id}.env`, rawProvider.env)
    const allowedHosts = parseAllowedHosts(
      filePath,
      `providers.${id}.allowedHosts`,
      rawProvider.allowedHosts,
    )
    const homeFiles = parseRelativeHomeFiles(
      filePath,
      `providers.${id}.homeFiles`,
      rawProvider.homeFiles,
    )
    const runtimePaths = parseRuntimePaths(
      filePath,
      `providers.${id}.runtimePaths`,
      rawProvider.runtimePaths,
    )
    const models = parseModels(filePath, id, rawProvider.models)
    const modes = parseOptionList(filePath, `providers.${id}.modes`, rawProvider.modes)
    const thinkingOptions = parseOptionList(
      filePath,
      `providers.${id}.thinkingOptions`,
      rawProvider.thinkingOptions,
    )
    const descriptor: ProviderDescriptorBase = {
      id,
      label,
      extends: 'acp',
      ...(description ? { description } : {}),
      models,
      modes,
      thinking_options: thinkingOptions,
    }
    resolved.push({ descriptor, command, env, allowedHosts, homeFiles, runtimePaths })
  }
  return resolved
}

export function buildProviderCatalog(filePath?: string): ProviderDescriptorBase[] {
  const custom = filePath ? resolveProvidersFile(filePath) : []
  custom.sort((left, right) => {
    const a = left.descriptor.id
    const b = right.descriptor.id
    return a < b ? -1 : a > b ? 1 : 0
  })
  return [...builtinProviderDescriptors(), ...custom.map((entry) => entry.descriptor)]
}
