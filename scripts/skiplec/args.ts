import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

export const NOTE_FORMATS = ['pdf', 'html', 'md', 'pages'] as const
export const PAPER_FORMATS = ['pdf', 'md', 'html'] as const
export const LANGUAGE_MODES = ['translation', 'both', 'source'] as const
export const DAEMON_ACTIONS = ['start', 'stop', 'status'] as const

export type NoteFormat = (typeof NOTE_FORMATS)[number]
export type PaperFormat = (typeof PAPER_FORMATS)[number]
export type LanguageMode = (typeof LANGUAGE_MODES)[number]
export type DaemonAction = (typeof DAEMON_ACTIONS)[number]

interface CommonOptions {
  baseUrl: string
  apiKey: string
  model: string
  output: string
  api: string
  title: string | undefined
  timeoutMin: number
  pollInterval: number
}

export interface NoteOptions extends CommonOptions {
  command: 'note'
  audio: string
  subtitle: string | undefined
  slides: string | undefined
  parseModel: string
  formats: NoteFormat[]
}

export interface PaperOptions extends CommonOptions {
  command: 'paper'
  pdf: string
  mineruJson: string
  targetLanguage: string
  languageMode: LanguageMode
  formats: PaperFormat[]
}

export interface DaemonOptions {
  command: 'daemon'
  action: DaemonAction
  port?: number
}

export type ParsedCli =
  | { kind: 'help'; text: string }
  | { kind: 'run'; options: NoteOptions | PaperOptions }

export type ParsedDaemon =
  | { kind: 'help'; text: string }
  | { kind: 'daemon'; options: DaemonOptions }

export class UsageError extends Error {}

export type Env = Record<string, string | undefined>

export const API_KEY_ENV = 'SKIPLEC_API_KEY'
export const API_ENV = 'SKIPLEC_API'

export const DEFAULT_API = 'http://localhost:8088/api'

const COMMON_FLAGS = `Required:
  --base-url <url>      OpenAI-compatible endpoint, e.g. https://llm.example/v1
  --model <id>          Model used for every LLM step
  API key               Environment variable ${API_KEY_ENV} (preferred), or --api-key-env <NAME>
                        to read another variable, or --api-key <key>. A key in argv is visible
                        in shell history and process listings.

The CLI overrides the model endpoint for the run, which needs an admin account.

Optional:
  --api-key-env <NAME>  Read the API key from this environment variable
  --api-key <key>       API key as an argument (redacted from all CLI output)
  --output <dir>        Output root (default ~/Downloads); results go to <dir>/<title>/
  --format <list>       Comma-separated formats (default: all)
  --title <text>        Result title (default: input file name)
  --api <url>           Skiplec API of a local-mode stack, sent without authentication
                        (--api, then ${API_ENV}, then ${DEFAULT_API}; the /api suffix is added when missing)
  --timeout-min <n>     Minutes to wait for each backend task (default 120, minimum 0.01)
  --poll-interval <s>   Seconds between task polls (default 10, minimum 1)
  --help                Show this help`

export const USAGE = `Usage: npm run -s skiplec -- <note|paper|daemon> [flags]

Runs the ParseNote or PaperReader flow against the local Skiplec stack and writes
the results to disk. A JSON summary {command, task_id, output_dir, files} is printed
to stdout; progress goes to stderr.

  note    audio (+ subtitle, slides) -> chaptered lecture note
  paper   PDF + MinerU JSON -> translated paper
  daemon  start, stop or inspect the host Skiplec daemon (agent-connector/)

Run "npm run -s skiplec -- note --help", "npm run -s skiplec -- paper --help" or
"npm run -s skiplec -- daemon --help" for details.`

export const DAEMON_HELP = `Usage: npm run -s skiplec -- daemon <start|stop|status> [--port <n>]

Starts, stops or inspects the Skiplec daemon on this host. The daemon lives in
agent-connector/ (see agent-connector/README.md). \`start\` installs dependencies
when agent-connector/node_modules is missing or older than package-lock.json,
then builds agent-connector/dist/cli.js every time so the running daemon matches
this checkout. \`stop\` and \`status\` reuse that build and build it only when it is
missing. After upgrading, run \`npm run -s skiplec -- daemon stop\` and then \`start\`.

Actions:
  start    Start the daemon (rebuilds agent-connector first)
  stop     Stop the running daemon
  status   Report whether the daemon is running (exit code 1 when stopped)

Flags:
  --port <n>   Daemon port, integer 1-65535
  --help       Show this help`

export const NOTE_HELP = `Usage: pnpm skiplec note --audio <file> --base-url <url> --model <id> [flags]

Creates a task folder, parses slides and recording, generates a chaptered note and
writes it to <output>/<title>/.

Note flags:
  --audio <file>        Lecture recording (required): .m4a .mp3 .wav .mp4
  --subtitle <file>     .vtt/.srt transcript; replaces speech-to-text
  --slides <file>       Slides PDF
  --parse-model <id>    Model for slide and recording parsing (default: --model)

Formats (--format, default pdf,html,md,pages):
  pdf     lecture notes PDF (headless Chrome)
  html    self-contained offline note (the UI "Download HTML" file)
  md      raw Markdown note
  pages   every all_pages.json the task produced

${COMMON_FLAGS}

Example:
  ${API_KEY_ENV}="$MODEL_API_KEY" pnpm skiplec note --audio lec.m4a --subtitle lec.vtt --slides lec.pdf \\
    --base-url https://llm.example/v1 --model claude-sonnet-5-5   # key from ${API_KEY_ENV}`

export const PAPER_HELP = `Usage: pnpm skiplec paper --pdf <file> --mineru-json <file> --base-url <url> --model <id> [flags]

Uploads a paper, translates its MinerU blocks and exports the result to <output>/<title>/.
The MinerU parse JSON is an input: provide the JSON that MinerU produced for the PDF
(a PDF/JSON pair, like the Paper Reader upload).

Paper flags:
  --pdf <file>              Paper PDF (required)
  --mineru-json <file>      MinerU parse JSON for that PDF (required)
  --target-language <code>  Translation language (default zh-CN)
  --language-mode <mode>    translation | both | source (default translation)

Formats (--format, default pdf,md,html):
  pdf     server-rendered PDF (POST /api/paper_reader/export/pdf)
  md      Markdown
  html    self-contained HTML with embedded images (POST /api/paper_reader/export/html)

${COMMON_FLAGS}

Example:
  ${API_KEY_ENV}="$MODEL_API_KEY" pnpm skiplec paper --pdf paper.pdf --mineru-json paper.json \\
    --base-url https://llm.example/v1 --model claude-sonnet-5-5   # key from ${API_KEY_ENV}`

const COMMON_OPTIONS = {
  'base-url': { type: 'string' },
  'api-key': { type: 'string' },
  'api-key-env': { type: 'string' },
  model: { type: 'string' },
  output: { type: 'string' },
  format: { type: 'string' },
  title: { type: 'string' },
  api: { type: 'string' },
  'timeout-min': { type: 'string' },
  'poll-interval': { type: 'string' },
  help: { type: 'boolean' },
} as const

const NOTE_OPTIONS = {
  ...COMMON_OPTIONS,
  audio: { type: 'string' },
  subtitle: { type: 'string' },
  slides: { type: 'string' },
  'parse-model': { type: 'string' },
} as const

const PAPER_OPTIONS = {
  ...COMMON_OPTIONS,
  pdf: { type: 'string' },
  'mineru-json': { type: 'string' },
  'target-language': { type: 'string' },
  'language-mode': { type: 'string' },
} as const

const DAEMON_OPTIONS = {
  port: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const

function expandHome(value: string): string {
  return value === '~' || value.startsWith('~/') ? path.join(os.homedir(), value.slice(1)) : value
}

function parseFormats<T extends string>(raw: string | undefined, allowed: readonly T[]): T[] {
  if (raw === undefined) return [...allowed]
  const items = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
  if (items.length === 0) throw new UsageError(`--format needs at least one of: ${allowed.join(', ')}`)
  const unknown = items.filter((item) => !(allowed as readonly string[]).includes(item))
  if (unknown.length) throw new UsageError(`Unknown format ${unknown.join(', ')}; choose from: ${allowed.join(', ')}`)
  return allowed.filter((format) => items.includes(format))
}

function parseNumber(raw: string | undefined, fallback: number, flag: string, min: number): number {
  if (raw === undefined) return fallback
  const value = raw.trim() === '' ? Number.NaN : Number(raw)
  if (!Number.isFinite(value) || value < min) throw new UsageError(`${flag} must be a number >= ${min}`)
  return value
}

const POSITIONAL_ERROR = 'Unexpected positional argument; every value follows a --flag'
const DAEMON_POSITIONAL_ERROR = 'Unexpected positional argument; daemon takes one action followed by --flags'
const PORT_ERROR = '--port must be an integer between 1 and 65535'

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) throw new UsageError(PORT_ERROR)
  const value = Number(trimmed)
  if (value < 1 || value > 65535) throw new UsageError(PORT_ERROR)
  return value
}

export function normalizeApiRoot(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '')
  return /\/api$/.test(trimmed) ? trimmed : `${trimmed}/api`
}

const API_KEY_MISSING = `--api-key (or --api-key-env NAME, or the ${API_KEY_ENV} environment variable)`

function parseApiRoot(input: string): string {
  const root = normalizeApiRoot(input)
  try {
    const { protocol } = new URL(root)
    if (protocol !== 'http:' && protocol !== 'https:') throw new Error('protocol')
  } catch {
    throw new UsageError('--api must be an http(s) URL')
  }
  return root
}

function requireFlags(values: Record<string, unknown>, flags: string[], apiKey: string | undefined): void {
  const missing = flags.filter((flag) => typeof values[flag] !== 'string' || !(values[flag] as string).trim())
  const labels = missing.map((flag) => `--${flag}`)
  if (!apiKey) labels.push(API_KEY_MISSING)
  if (labels.length) throw new UsageError(`Missing required option(s): ${labels.join(', ')}`)
}

/** Flag name echoed from a parse error; any other token may be a secret passed by mistake. */
function describeParseError(error: unknown): string {
  const failure = error as Error & { code?: string }
  if (failure.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const flag = /'(--[a-z][a-z0-9-]{0,40})'/.exec(failure.message)?.[1]
    return flag ? `Unknown option ${flag}` : 'Unknown option'
  }
  return failure instanceof Error ? failure.message : 'Invalid arguments'
}

function strictParse<T extends Record<string, { type: 'string' | 'boolean' }>>(argv: string[], options: T) {
  try {
    return parseArgs({ args: argv, options, allowPositionals: true, strict: true })
  } catch (error) {
    throw new UsageError(describeParseError(error))
  }
}

function resolveApiKey(values: Record<string, string | boolean | undefined>, env: Env): string | undefined {
  const inline = (values['api-key'] as string | undefined)?.trim()
  const envName = (values['api-key-env'] as string | undefined)?.trim()
  if (inline && envName !== undefined) throw new UsageError('Pass either --api-key or --api-key-env, not both')
  if (envName !== undefined) {
    const fromEnv = (/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName) ? env[envName] : undefined)?.trim()
    if (!fromEnv) throw new UsageError('The environment variable named by --api-key-env is unset or empty')
    return fromEnv
  }
  return inline || env[API_KEY_ENV]?.trim() || undefined
}

/** Secret values visible in argv or the environment, collected before parsing so every message can redact them. */
export function collectSecrets(argv: string[], env: Env): string[] {
  const found = new Set<string>()
  const add = (value: string | undefined) => value && found.add(value.trim())
  let envName: string | undefined
  argv.forEach((arg, index) => {
    const next = argv[index + 1]
    const value = next !== undefined && !next.startsWith('--') ? next : undefined
    if (arg === '--api-key') add(value)
    else if (arg.startsWith('--api-key=')) add(arg.slice('--api-key='.length))
    else if (arg === '--api-key-env') envName = value
    else if (arg.startsWith('--api-key-env=')) envName = arg.slice('--api-key-env='.length)
  })
  if (envName) add(env[envName])
  add(env[API_KEY_ENV])
  found.delete('')
  return [...found]
}

export function parseDaemon(argv: string[]): ParsedDaemon {
  const { values, positionals } = strictParse(argv, DAEMON_OPTIONS)
  if (values.help) return { kind: 'help', text: DAEMON_HELP }
  const [action, ...extra] = positionals
  if (!action) throw new UsageError(`Missing daemon action; use ${DAEMON_ACTIONS.join(', ')}`)
  if (extra.length) throw new UsageError(DAEMON_POSITIONAL_ERROR)
  if (!(DAEMON_ACTIONS as readonly string[]).includes(action)) {
    throw new UsageError(`Unknown daemon action; use ${DAEMON_ACTIONS.join(', ')}`)
  }
  const port = parsePort(values.port as string | undefined)
  return {
    kind: 'daemon',
    options: { command: 'daemon', action: action as DaemonAction, ...(port !== undefined ? { port } : {}) },
  }
}

export function parseCli(argv: string[], env: Env = {}): ParsedCli {
  const [command, ...rest] = argv
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    return { kind: 'help', text: USAGE }
  }
  if (command !== 'note' && command !== 'paper') {
    throw new UsageError('Unknown command; use note or paper')
  }
  const common = (values: Record<string, string | boolean | undefined>, apiKey: string): CommonOptions => ({
    baseUrl: (values['base-url'] as string).trim(),
    apiKey,
    model: (values.model as string).trim(),
    output: path.resolve(expandHome((values.output as string | undefined) ?? path.join(os.homedir(), 'Downloads'))),
    api: parseApiRoot((values.api as string | undefined) ?? (env[API_ENV]?.trim() || DEFAULT_API)),
    title: (values.title as string | undefined)?.trim() || undefined,
    timeoutMin: parseNumber(values['timeout-min'] as string | undefined, 120, '--timeout-min', 0.01),
    pollInterval: parseNumber(values['poll-interval'] as string | undefined, 10, '--poll-interval', 1),
  })

  if (command === 'note') {
    const { values, positionals } = strictParse(rest, NOTE_OPTIONS)
    if (values.help) return { kind: 'help', text: NOTE_HELP }
    if (positionals.length) throw new UsageError(POSITIONAL_ERROR)
    const apiKey = resolveApiKey(values, env)
    requireFlags(values, ['audio', 'base-url', 'model'], apiKey)
    const options: NoteOptions = {
      ...common(values, apiKey as string),
      command: 'note',
      audio: path.resolve(expandHome(values.audio as string)),
      subtitle: values.subtitle ? path.resolve(expandHome(values.subtitle)) : undefined,
      slides: values.slides ? path.resolve(expandHome(values.slides)) : undefined,
      parseModel: (values['parse-model'] as string | undefined)?.trim() || (values.model as string).trim(),
      formats: parseFormats(values.format, NOTE_FORMATS),
    }
    return { kind: 'run', options }
  }

  const { values, positionals } = strictParse(rest, PAPER_OPTIONS)
  if (values.help) return { kind: 'help', text: PAPER_HELP }
  if (positionals.length) throw new UsageError(POSITIONAL_ERROR)
  const apiKey = resolveApiKey(values, env)
  requireFlags(values, ['pdf', 'mineru-json', 'base-url', 'model'], apiKey)
  const mode = (values['language-mode'] as string | undefined) ?? 'translation'
  if (!(LANGUAGE_MODES as readonly string[]).includes(mode)) {
    throw new UsageError(`--language-mode must be one of: ${LANGUAGE_MODES.join(', ')}`)
  }
  const options: PaperOptions = {
    ...common(values, apiKey as string),
    command: 'paper',
    pdf: path.resolve(expandHome(values.pdf as string)),
    mineruJson: path.resolve(expandHome(values['mineru-json'] as string)),
    targetLanguage: (values['target-language'] as string | undefined)?.trim() || 'zh-CN',
    languageMode: mode as LanguageMode,
    formats: parseFormats(values.format, PAPER_FORMATS),
  }
  return { kind: 'run', options }
}
