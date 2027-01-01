import { ApiError } from '../services/api/client'

export type ProviderErrorTranslate = (key: string, options?: Record<string, unknown>) => string

// Codes answered by AgentProviderError in backend/app/gateway/errors.py and the daemon client.
const AGENT_PROVIDER_CODES = new Set([
  'provider_unavailable',
  'not_installed',
  'not_signed_in',
  'sandbox_unavailable',
  'checking',
  'probe_failed',
  'protocol_version_mismatch',
  'unauthorized',
  'concurrency_limit',
  'provider_auth_error',
  'provider_error',
  'provider_permission_denied',
  'provider_rate_limited',
  'provider_quota_exhausted',
  'rate_limited',
  'timeout',
  'cancelled',
  'provider_disabled',
  'provider_unknown',
  'model_unavailable',
  'capability_unsupported',
  'forbidden_host',
  'internal',
  'provider_catalog_missing',
  'daemon_error',
  'invalid_request',
  'payload_too_large',
])

/**
 * The backend message of a failed external Agent Provider call, or null for any other error.
 * `unauthorized` and `invalid_request` also name non-Agent gateway errors; their Agent responses
 * carry the Agent status codes (503 and 502).
 */
export function agentProviderFailure(error: unknown): string | null {
  if (!(error instanceof ApiError) || !error.code || !AGENT_PROVIDER_CODES.has(error.code)) return null
  if (error.code === 'unauthorized' && error.statusCode !== 503) return null
  if (error.code === 'invalid_request' && error.statusCode !== 502) return null
  return error.message
}

const NO_SEPARATORS = { nsSeparator: false, keySeparator: false, nest: false } as const
const RETRY_MODEL = 'Try again, or choose another model.'
const CHANGE_MODEL = 'Choose another model.'
const RETRY_SERVER = 'Try again in a moment.'
const REFRESH = 'Refresh the page to see the latest content.'

function rule(key: string, step?: string, fields: Record<string, RegExp> = {}, inlineStep = false) {
  const source = key
    .replace(/\.$/, '')
    .split(/\{\{(\w+)\}\}/)
    .map((part, index) => {
      if (index % 2) return `(?<${part}>${fields[part]?.source ?? '.+?'})`
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
    .join('')
  const trailingCause = key.endsWith('{{reason}}') || key.endsWith('{{detail}}')
  return { key, step, trailingCause, inlineStep, pattern: new RegExp('^' + source + '$', trailingCause ? 's' : '') }
}

function withStep(step: string, ...keys: string[]) {
  return keys.map((key) => rule(key, step))
}

// Endpoint names are user input, such as "api.example.com" or "Lab 1.0".
const provider = /(?:[^.;:\n]|[.:](?! ))+?/
const sttName = /.+?/
// An identifier or filename ends before the recovery sentence on a second pass.
const identifier = /(?!.*\. [A-Z][a-z]+ [^.]+$).+/
const retryReason = /(?!.*\. Try again in a moment$).+/
const modelFailure = rule('The model call failed: {{detail}}', undefined, { detail: /[\s\S]+/ })
const modelFailureDetail = rule('Model {{model}} failed: {{detail}}', undefined, {
  model: /[^;\n]+?/,
  detail: /(?![\s\S]*\. (?:Try again, or choose another model|Top up, then try again)\.?$)[\s\S]+/,
})

export const errorRules = [
  modelFailure,
  rule('Term extraction failed for some passages: {{reason}}'),
  rule('{{provider}} is not configured. Add its API key in Settings → Models.', undefined, { provider }),
  rule("Endpoint '{{endpoint}}' is in the Trash. Restore it or choose another endpoint."),
  rule('This endpoint is in the Trash. Restore it or use another ID.'),
  rule('Could not list your notes; try again later'),
  rule('Could not list legacy note snapshots; try again later'),
  rule('Could not list pending outputs; try again later'),
  rule('Could not read pending output; try again later'),
  rule('Could not remove pending output; try again later'),
  rule('Could not save the transcript; try again later'),
  rule('Could not save the source index; try again later'),
  rule('Could not save the outline; try again later'),
  rule('Could not save the chapter; try again later'),
  rule('Could not save the repair; try again later'),
  rule('Could not read {{file}}; try again later'),
  rule('Could not save {{file}}; try again later'),
  rule('Could not list the notes of {{task}}; try again later'),
  rule('Could not list {{items}}; try again later'),
  rule('A note can store at most {{limit}} highlights', undefined, { limit: /\d+/ }),
  rule('A point can have at most {{limit}} prerequisites, those in the trash included', undefined, { limit: /\d+/ }),
  rule('A user can hold at most {{limit}} knowledge points', undefined, { limit: /\d+/ }),
  rule('You can hold at most {{limit}} relations, suggestions included', undefined, { limit: /\d+/ }),
  rule('highlight quotes may total at most {{limit}} characters', undefined, { limit: /\d+/ }),
  rule('Import files are limited to {{limit}} bytes', undefined, { limit: /\d+/ }),
  rule('Import files are limited to {{limit}} rows', undefined, { limit: /\d+/ }),
  rule('Line {{line}}: a quotation mark is opened but never closed', undefined, { line: /\d+/ }),
  rule('Line {{line}}: extra characters after the closing quotation mark', undefined, { line: /\d+/ }),
  rule('Front exceeds {{limit}} characters', undefined, { limit: /\d+/ }),
  rule('Back exceeds {{limit}} characters', undefined, { limit: /\d+/ }),
  rule('Tags exceed {{limit}} characters', undefined, { limit: /\d+/ }),
  rule('Term already appears on line {{line}} with different content', undefined, { line: /\d+/ }),
  rule('A paper holds at most {{limit}} block notes', undefined, { limit: /\d+/ }),
  rule('The workspace exceeds {{limit}} MB', undefined, { limit: /\d+/ }),
  rule('Branches nest at most {{limit}} levels', undefined, { limit: /\d+/ }),
  rule('A comparison item has an unreadable {{field}}', RETRY_MODEL, { field: /why|link/ }),
  rule('Invalid package ID: {{packageId}}', undefined, { packageId: identifier }),
  rule('Package {{packageId}} is not available for purchase'),
  rule('Redirect URL host not allowed: {{host}}', undefined, { host: identifier }),
  rule('Unsupported file type for this material; allowed: {{extensions}}', undefined, { extensions: identifier }),
  rule('PowerPoint and Keynote files need to be exported to PDF first. Choose the exported PDF.'),
  rule('Two slide files have the same name. Rename one of them, then upload again.'),
  rule('The text encoding of this subtitle file could not be recognized. Save it as UTF-8, then choose it again.'),
  rule('Failed to read {{format}} file', undefined, { format: /PDF|JSON/ }),
  rule('{{format}} file exceeds the 200 MB limit', undefined, { format: /PDF|JSON/ }),
  rule('File size exceeds maximum allowed ({{limit}} GB)', undefined, { limit: /\d+/ }),
  rule(
    'Upload integrity check failed: expected {{expected}} bytes, got {{actual}} bytes. The incomplete file has been removed.',
    undefined,
    { expected: /\d+/, actual: /\d+/ },
  ),
  ...['Slide parsing', 'Transcription', 'Screenshot extraction'].map((label) =>
    rule(label + ' task ended as {{taskStatus}}', RETRY_SERVER, { taskStatus: /\w+/ }),
  ),
  rule(
    'Task is not in a cancellable state. Current status: {{taskStatus}}',
    REFRESH,
    { taskStatus: /(?:TaskStatus\.)?\w+/ },
  ),
  rule('Your notes could not be read right now. Nothing was changed or charged; try again.'),
  rule(
    'MinerU 未配置',
    'If you self-host, enter your MinerU token in Settings → Models. On the hosted edition, contact the administrator.',
  ),
  rule('Note not found: {{notes}}; Course not found: {{courses}}', REFRESH, { notes: identifier, courses: identifier }),
  rule('Note not found: {{notes}}', REFRESH, { notes: identifier }),
  rule('Course not found: {{courses}}', REFRESH, { courses: identifier }),
  rule('No files found in directory: {{folder}}', RETRY_SERVER, { folder: retryReason }),
  rule('Image processing failed for {{failed}}/{{total}} images: {{reason}}', RETRY_MODEL, {
    failed: /\d+/, total: /\d+/,
  }),
  rule('Failed to purge trashed material {{material}}', RETRY_SERVER, { material: retryReason }),
  rule('Task {{task}} not found or could not be deleted', REFRESH),
  rule(
    'Version conflict: your version {{localVersion}} does not match server version {{serverVersion}}',
    undefined,
    { localVersion: /\d+/, serverVersion: /\d+/ },
  ),
  rule('This folder was changed in another tab. The latest version is shown. Try again.'),
  rule('types must be a comma list of {{types}}', undefined, { types: identifier }),
  rule('{{field}} must be an ISO 8601 date or datetime', undefined, { field: /modified_after|modified_before/ }),
  rule(
    'Checkpoint {{checkpoint}} target {{kind}}/{{key}} v{{version}} is no longer available',
    REFRESH,
    { version: /\d+/ },
  ),
  rule('Group {{group}} created {{kind}}/{{key}} and has no earlier version to restore'),
  rule('Group {{group}} target {{kind}}/{{key}} v{{version}} is no longer available', REFRESH, { version: /\d+/ }),
  rule('No rewind projection is registered for artifact kind {{kind}}', undefined, { kind: identifier }),
  rule("Agent Provider '{{provider}}' is disabled."),
  rule("Choose a model for Agent Provider '{{provider}}'."),
  rule("Agent Provider '{{provider}}' run was cancelled before it started."),
  rule("Endpoint must be empty for Agent Provider '{{provider}}'."),
  rule("Mode '{{mode}}' is not available for Agent Provider '{{provider}}'."),
  rule("Model '{{model}}' is not available for Agent Provider '{{provider}}'.", CHANGE_MODEL),
  rule(
    "Model '{{model}}' is not available for Agent Provider '{{provider}}'. Choose another model in Settings → Agent Providers.",
  ),
  rule("Model '{{model}}' is not available for Endpoint '{{endpoint}}'.", CHANGE_MODEL),
  rule("Thinking option '{{thinking}}' is not available for Agent Provider '{{provider}}'."),
  rule('Unknown Agent Provider: {{provider}}', undefined, { provider: identifier }),
  rule('Unknown endpoint: {{endpoint}}', undefined, { endpoint: identifier }),
  rule('Profile not found: {{profile}}', REFRESH, { profile: /[\w.-]+/ }),
  rule('Unknown profile: {{profile}}', undefined, { profile: identifier }),
  rule('Unknown purpose: {{purpose}}', undefined, { purpose: identifier }),
  rule('max_output_tokens must be between 1 and {{limit}}', undefined, { limit: /\d+/ }),
  rule('Models for the built-in pi provider are managed in Endpoint settings'),
  rule('enabled must be a boolean'),
  rule('{{field}} is required.', undefined, { field: /Name|Agent Provider|Model/ }),
  rule(
    '{{field}} must be at most {{limit}} characters.',
    undefined,
    { field: /Name|Agent Provider|Model|Mode|Thinking option|System prompt|Endpoint/, limit: /\d+/ },
  ),
  rule(
    '{{field}} can have at most {{limit}} entries',
    undefined,
    { field: /additional_models|hidden_models/, limit: /\d+/ },
  ),
  rule(
    '{{field}} entries must be at most {{limit}} characters',
    undefined,
    { field: /additional_models|hidden_models/, limit: /\d+/ },
  ),
  rule('{{field}} entries must be strings', undefined, { field: /additional_models|hidden_models/ }),
  rule('{{field}} entries must not be empty', undefined, { field: /additional_models|hidden_models/ }),
  rule('{{field}} must be a list of model ids', undefined, { field: /additional_models|hidden_models/ }),
  rule("Endpoint '{{endpoint}}' no longer exists. Choose another endpoint."),
  rule("Endpoint '{{endpoint}}' is disabled. Enable it or choose another endpoint."),
  rule("Model '{{model}}' is unavailable on endpoint '{{endpoint}}'. Choose another model."),
  rule("Model '{{model}}' is not available on '{{label}}'. Choose another model."),
  rule("Model '{{model}}' does not accept images. Choose a model that accepts images for this step."),
  rule("Model '{{model}}' is not in the note-generation model list for your account. Choose a listed model for this step."),
  rule('Unsupported endpoint driver: {{driver}}', undefined, { driver: identifier }),
  rule('Model {{model}} responded', undefined, { model: /[^;\n]+?/ }),
  rule("Cannot access PDF file '{{file}}': {{reason}}", RETRY_SERVER),
  rule("Cannot open PDF file '{{file}}': the file may be corrupted or not a valid PDF."),
  rule("Cannot open PDF file '{{file}}': the file is password-protected. Remove the password and upload it again."),
  rule('Could not redraw some previous slides. Retry to reuse their descriptions. Pages that fail again will be described again and may incur charges.'),
  rule('Could not save slide redraw failures. Retry later.'),
  rule("Cannot determine the page count of '{{file}}'. Check the PDF and retry to keep slide references accurate."),
  rule('Cannot map slide page key {{slide}}: no readable PDF page mapping'),
  rule('Cannot retry images: source PDF could not be read: {{file}}', undefined, { file: identifier }),
  rule('Cannot retry images: source PDF is not available: {{file}}', undefined, { file: identifier }),
  rule('Cannot retry images: {{detail}}', undefined, {
    detail: /(?!(?:original slide files not found|slide input files do not match task result|source PDF ))[\s\S]+/,
  }),
  rule("Chapter '{{title}}' has an empty time range"),
  rule("Chapter '{{title}}' has no slides and no time range"),
  rule("Chapter '{{title}}' needs a time range"),
  rule('Chapter {{position}} needs a title', undefined, { position: /\d+/ }),
  rule('The outline can have at most {{limit}} chapters', undefined, { limit: /\d+/ }),
  rule(
    'The title of chapter {{position}} is longer than {{limit}} characters',
    undefined,
    { position: /\d+/, limit: /\d+/ },
  ),
  rule('Unknown slide in skipped_keys: {{slide}}', undefined, { slide: identifier }),
  rule("Unknown slide {{slide}} in chapter '{{title}}'"),
  rule(
    "Slide {{slide}} appears in chapter '{{title}}' and in {{location}}",
    undefined,
    { location: /skipped|chapter \d+/ },
  ),
  rule('Slide {{slide}} belongs to no chapter; skip it or put it in a chapter'),
  rule('Choose both a model and an endpoint for step {{stepId}}', undefined, { stepId: /[\w:-]+/ }),
  rule('Duplicate step id: {{stepId}}', undefined, { stepId: /[\w:-]+/ }),
  rule('Unknown step id: {{stepId}}', undefined, { stepId: /[\w:-]+/ }),
  rule('Plan is missing steps: {{steps}}', undefined, { steps: identifier }),
  rule('Step {{stepId}} cannot be regenerated', undefined, { stepId: /[\w:-]+/ }),
  rule('Step {{stepId}} does not accept a parsing model', undefined, { stepId: /[\w:-]+/ }),
  rule('Step {{stepId}} has no saved output to keep', undefined, { stepId: /[\w:-]+/ }),
  rule('Step {{stepId}} has no parsing model configured', undefined, { stepId: /[\w:-]+/ }),
  ...[
    'Could not read slide image {{file}}',
    'Could not stage slide image {{file}}',
    'Could not stage page checkpoint {{checkpoint}}',
    'Staged file is unreadable: {{file}}',
    'Staged transcript file is unreadable: {{file}}',
    'MinerU file upload failed: {{reason}}',
    'MinerU parsing failed: {{reason}}',
    'MinerU request failed: {{reason}}',
    'MinerU result archive download failed: {{reason}}',
    'MinerU upload link request failed: {{reason}}',
    'MinerU result poll failed: {{reason}}',
  ].map((key) => rule(key, RETRY_SERVER, { file: retryReason, checkpoint: retryReason })),
  rule('Could not remove {{file}}; try again later'),
  rule('Enrichment model error: {{detail}}', undefined, { detail: /[\s\S]+/ }),
  rule('Every chapter failed; first error: {{detail}}', undefined, { detail: /[\s\S]+/ }),
  rule('Failed to start combined parsing: {{detail}}', undefined, { detail: /[\s\S]+/ }),
  rule('Failed to start recording parsing: {{detail}}', undefined, { detail: /[\s\S]+/ }),
  rule('Failed to start slides parsing: {{detail}}', undefined, { detail: /[\s\S]+/ }),
  rule('Failed to upload {{failed}} of {{total}} result files to storage. Please retry.', undefined, {
    failed: /\d+/,
    total: /\d+/,
  }),
  rule('GPT error: {{detail}}', undefined, { detail: /[\s\S]+/ }),
  rule('Image keys not in failed list: {{images}}', undefined, { images: /\[.*\]/ }),
  rule('Invalid selected_sources: {{sources}}', undefined, { sources: identifier }),
  rule('Unknown recording sources: {{sources}}', undefined, { sources: identifier }),
  rule('Model error: {{detail}}', undefined, { detail: /[\s\S]+/ }),
  rule('PDF layout needs more than {{pages}} pages', undefined, { pages: /\d+/ }),
  rule('Presigned upload S3 key not found: {{file}}', undefined, { file: identifier }),
  rule('Retry not supported for task type: {{taskType}}', undefined, { taskType: identifier }),
  rule(
    'Task folder not found: {{folder}}',
    REFRESH,
    { folder: /(?!.*\. Refresh the page to see the latest content$).+/ },
  ),
  rule('Task not found for transcription: {{task}}', REFRESH, { task: /[\w.-]+/ }),
  rule('Task not found: slides={{slides}}, recording={{recording}}', REFRESH, { recording: /[\w.-]+/ }),
  rule('Task not found: {{task}}', REFRESH, { task: /[\w.-]+/ }),
  rule(
    'The model provider failed for {{count}} section(s) ({{sections}}); the note was left unchanged. Run enrichment again to retry them.',
    undefined,
    { count: /\d+/ },
  ),
  rule(
    'The model provider failed for {{count}} section(s) ({{sections}}); the note was left unchanged. Run enrichment again to retry them. {{detail}}',
    undefined,
    { count: /\d+/, detail: /[\s\S]+/ },
  ),
  rule('Paper parsing failed: {{detail}}', undefined, { detail: /[\s\S]+/ }),
  rule('Agent exceeded the maximum provider turn limit ({{limit}})', RETRY_MODEL, { limit: /\d+/ }),
  rule("chapter {{chapter}}: output is empty or does not start with '## '", RETRY_MODEL, { chapter: /\d+/ }),
  rule('Enriched note lost {{count}} citation(s)/image(s): {{items}}', RETRY_MODEL, { count: /\d+/, items: identifier }),
  rule('Failed to delete paper object {{file}}', RETRY_SERVER, { file: retryReason }),
  rule('Could not measure audio chunk {{file}}', RETRY_SERVER, { file: retryReason }),
  rule('Invalid timestamps for audio chunk {{index}}', RETRY_SERVER, { index: /\d+/ }),
  rule('Audio for {{file}} is missing; the CPU stage must prepare it. task={{task}}', RETRY_SERVER, { task: /[\w.-]+/ }),
  rule('Transcription failed: {{reason}}', RETRY_SERVER),
  rule('Mistral STT failed with both models: {{primary}}, {{fallback}}: {{reason}}', RETRY_SERVER),
  rule('Mistral STT {{model}} failed: {{reason}}. Run stopped before retry', RETRY_SERVER),
  rule('Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.'),
  rule('STT model is not configured'),
  rule('Connection successful'),
  rule('Connection successful. Choose a model to send it one test request.'),
  rule(
    'This service does not provide a model catalog. Choose a model and test again; that sends one request to the model and may incur charges.',
  ),
  rule('endpoint_id is required'),
  rule('model is required'),
  rule('model must be at most {{limit}} characters', undefined, { limit: /\d+/ }),
  rule('language must be a lowercase language code like en or zh-CN'),
  rule('chunk_seconds must be an integer'),
  rule('chunk_seconds must be between {{min}} and {{max}}', undefined, { min: /\d+/, max: /\d+/ }),
  rule('parallel must be an integer'),
  rule('parallel must be between {{min}} and {{max}}', undefined, { min: /\d+/, max: /\d+/ }),
  rule('timestamps must be segment or text'),
  rule('Failed to split audio file for transcription'),
  rule('Audio splitting did not produce any chunks'),
  rule('Auto-trigger failed: {{reason}}', RETRY_SERVER),
  rule('ECS RunTask failed: {{reason}}', RETRY_SERVER),
  rule('Lambda invoke returned unexpected status {{code}}', RETRY_SERVER, { code: /\d+/ }),
  rule('Work directory not found for upload: {{file}}', RETRY_SERVER, { file: retryReason }),
  rule('Agent CLI could not finish: timed out after {{seconds}} seconds', RETRY_SERVER, { seconds: /[\d.]+/ }),
  rule('Agent CLI could not finish: {{reason}}', RETRY_SERVER),
  rule('Agent CLI returned non-JSON output (exit {{code}})', RETRY_SERVER, { code: /-?\d+/ }),
  rule('Agent CLI exited with {{code}}', RETRY_SERVER, { code: /-?\d+/ }),
  rule('Skiplec daemon rate limited this request: {{reason}}', RETRY_SERVER),
  rule('Skiplec daemon error ({{code}}): {{reason}}', RETRY_SERVER),
  rule('余额不足，当前余额 {{balance}} tokens', 'Top up, then try again.', { balance: /-?[\d.]+/ }),
  rule("Skiplec daemon does not report Agent Provider '{{provider}}'.", 'Check the Provider configuration on the host.'),
  rule('it is not available on this host', 'Check the Provider configuration on the host.'),
  ...[
    '{{catalogPath}} must be a non-empty string',
    '{{catalogPath}} must be an array',
    '{{catalogPath}} must be an object',
    '{{catalogPath}}.available must be a boolean',
    '{{catalogPath}}.code must be a string',
    '{{catalogPath}}.reason must be a string',
    '{{catalogPath}}.images must be a boolean',
    "{{catalogPath}}.structured_output must be 'native' or 'prompted'",
    '{{catalogPath}}.streaming must be a boolean',
    '{{catalogPath}}.sessions must be a boolean',
    "{{catalogPath}}.id duplicates model id '{{model}}'",
    '{{catalogPath}}.description must be a string',
    "{{catalogPath}}.extends must be '{{base}}' for provider '{{provider}}'",
    "{{catalogPath}}.id '{{provider}}' conflicts with a built-in provider",
    "{{catalogPath}} must extend 'acp' to add a custom provider",
    "{{catalogPath}}.id duplicates provider id '{{provider}}'",
  ].map((key) => rule(key, 'Check the Provider configuration on the host.', {
    catalogPath: /provider_catalog(?:\[\d+\]|\.\w+)*/,
  })),
  rule('Skiplec daemon returned an invalid provider catalog: {{reason}}', 'Check the Provider configuration on the host.'),
  rule(
    'Timed out waiting for the Skiplec daemon at {{url}}. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.',
    undefined,
    { url: /\S+?/ },
  ),
  rule(
    "Agent Provider '{{provider}}' timed out waiting for the Skiplec daemon at {{url}}. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.",
    undefined,
    { url: /\S+?/ },
  ),
  rule('username is required for Celery note generation', 'Contact the administrator.'),
  rule('Agent tool definitions are too large', 'Contact the administrator.'),
  rule('Missing one-off ECS configuration: {{items}}', 'Contact the administrator.', { items: identifier }),
  rule('Lambda function name not configured for kind={{kind}}', 'Contact the administrator.', { kind: identifier }),
  rule('REDIS_URL is not configured for Celery {{service}}', 'Contact the administrator.', { service: identifier }),
  rule(
    'The video has no audio track, so there is nothing to transcribe',
    'Upload a video with an audio track or provide subtitles.',
  ),
  rule(
    'Agent context is {{size}} chars, over the {{limit}}-char budget',
    'Shorten the input and try again.',
    { size: /\d+/, limit: /\d+/ },
  ),
  rule('Unsupported pi Agent provider driver: {{driver}}', CHANGE_MODEL, { driver: identifier }),
  rule(
    'Regeneration exceeded the {{seconds}}s run budget while {{stage}}',
    RETRY_SERVER,
    { seconds: /[\d.]+/, stage: retryReason },
  ),
  rule('Could not record checkpoint for {{file}}', RETRY_SERVER, { file: retryReason }),
  rule('Could not preserve {{file}} before replacement', RETRY_SERVER),
  rule('Could not store {{file}}', RETRY_SERVER, { file: /[^/\n]+\.\w+/ }),
  rule('Could not write {{file}}', RETRY_SERVER, { file: /[^/\n]+\.\w+/ }),
  rule(
    "Skiplec daemon is not configured: the credential file is missing or empty at {{path}}. Start the daemon on the host with '{{command}}' so ~/.skiplec/credential is mounted.",
  ),
  rule(
    "Skiplec daemon rejected the credential from {{path}}. Restart the daemon on the host with '{{command}}' to refresh it.",
  ),
  rule(
    'Skiplec daemon rejected the Host header for {{url}}. Use 127.0.0.1, localhost or host.docker.internal in SKIPLEC_DAEMON_URL.',
  ),
  rule('Skiplec daemon is at its concurrency limit; retry the task later ({{diagnostic}}).'),
  rule('幻灯片/帧已重新生成，请使用重新生成恢复 (slides/frames were regenerated; use regeneration to restore)'),
  rule('Unsupported audio format: {{format}}. Supported formats: {{formats}}'),
  rule('Mistral STT failed with both models: {{primary}}, {{fallback}}', RETRY_SERVER, { fallback: /[\w.-]+/ }),
  rule('Unsupported STT provider: {{provider}}', undefined, { provider: identifier }),
  rule('Subtitle file not found: {{file}}', undefined, { file: identifier }),
  rule('Audio file not found: {{file}}', undefined, { file: identifier }),
  rule(
    'Incomplete recording: {{readable}}s readable, expected {{expected}}s. Re-export the recording or upload the complete file.',
    undefined,
    { readable: /[\d.]+/, expected: /[\d.]+/ },
  ),
  rule(
    'Incomplete recording: {{readable}}s readable, expected {{expected}}s{{raw}}',
    undefined,
    { readable: /[\d.]+/, expected: /[\d.]+/, raw: /[\s\S]*/ },
  ),
  rule('The recording cannot be read. Choose a file that plays normally and upload it again.'),
  rule("This recording's audio could not be converted. Choose a file that plays normally and upload it again."),
  rule('screenshots skipped: frame extraction failed ({{reason}})', undefined, { reason: /[\s\S]+/ }),
  rule(
    'ffmpeg conversion failed (exit {{code}}): The video has no audio track, so there is nothing to transcribe',
    'Upload a video with an audio track or provide subtitles.',
    { code: /-?\d+/ },
  ),
  rule('ffmpeg conversion failed (exit {{code}}): {{raw}}', undefined, { code: /-?\d+/, raw: /[\s\S]+/ }),
  rule('ffmpeg frame extraction failed (exit {{code}}): {{raw}}', undefined, { code: /-?\d+/, raw: /[\s\S]+/ }),
  rule('ffprobe frame extraction failed (exit {{code}}): {{raw}}', undefined, { code: /-?\d+/, raw: /[\s\S]+/ }),
  rule('Endpoint protocol {{protocol}} does not support chat completions', CHANGE_MODEL),
  rule('Endpoint protocol {{protocol}} does not support streaming', CHANGE_MODEL),
  rule(
    'Endpoint provider={{provider}} model={{model}} does not support capability {{capability}} (available: {{available}})',
    CHANGE_MODEL,
  ),
  rule(
    'Skiplec daemon protocol version mismatch: backend speaks protocol {{backendVersion}}, daemon reported {{daemonVersion}}. Update and restart the daemon and backend together.',
  ),
  rule("The Skiplec daemon is not running at {{url}} ({{diagnostic}}). Start it on the host with '{{command}}'."),
  rule(
    'The Skiplec container cannot resolve {{host}}. Set SKIPLEC_HOST_GATEWAY in deploy/.env to the host address and run the start command again.',
  ),
  rule('Skiplec daemon returned a non-JSON response for {{method}} {{path}}.', undefined, { method: /\S+/, path: /\S+/ }),
  rule('Skiplec daemon returned an unexpected response shape for {{method}} {{path}}.', undefined, {
    method: /\S+/, path: /\S+/,
  }),
  rule("Agent Provider '{{provider}}' is rate limited (HTTP 429): {{reason}}", RETRY_SERVER),
  rule("Agent Provider '{{provider}}' rejected its local login: {{reason}}", 'Sign in again.'),
  rule("Agent Provider '{{provider}}' run was cancelled: {{reason}}"),
  rule("Agent Provider '{{provider}}' timed out: {{reason}}. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.", undefined, {
    reason: /[\s\S]+?/,
  }, true),
  rule("Agent Provider '{{provider}}' reached this run's time limit. Regenerate fewer steps at a time, then retry."),
  rule("Agent Provider '{{provider}}' task failed: {{reason}}", RETRY_SERVER),
  rule("Agent Provider '{{provider}}' could not deliver a tool result: {{detail}}", RETRY_SERVER),
  rule("Regeneration failed at '{{stepTitle}}': {{reason}}", RETRY_SERVER),
  rule(
    'Model {{model}} failed: Upstream returned HTTP {{status}}',
    RETRY_MODEL,
    { model: /[^;\n]+?/, status: /\d{3}/ },
  ),
  rule('Model {{model}} failed: Upstream request timed out', RETRY_MODEL, { model: /[^;\n]+?/ }),
  rule('Model {{model}} failed: Upstream request failed', RETRY_MODEL, { model: /[^;\n]+?/ }),
  rule('Model {{model}} failed: Upstream returned invalid JSON', RETRY_MODEL, { model: /[^;\n]+?/ }),
  rule(
    'Model {{model}} failed: Insufficient token balance for this request',
    'Top up, then try again.',
    { model: /[^;\n]+?/ },
  ),
  rule(
    'The model service has no remaining credit (HTTP {{status}}). Top up with the provider, then try again.',
    undefined,
    { status: /\d{3}/ },
  ),
  rule(
    'The model service rejected the API key (HTTP {{status}}). Update the key in Settings → Models, then try again.',
    undefined,
    { status: /\d{3}/ },
  ),
  rule(
    'The model service refused access (HTTP {{status}}). Check that this API key may use the selected model, then try again.',
    undefined,
    { status: /\d{3}/ },
  ),
  rule(
    'The model service is limiting requests (HTTP {{status}}). Wait a while, then try again.',
    undefined,
    { status: /\d{3}/ },
  ),
  rule("Agent Provider '{{provider}}' is unavailable: Skiplec daemon does not report Agent Provider '{{missing}}'."),
  modelFailureDetail,
  rule("Agent Provider '{{provider}}' is unavailable: {{reason}}", RETRY_SERVER),
  ...withStep(
    RETRY_MODEL,
    'An error occurred while generating the response.',
    'A key point was not judged',
    'A met key point is not quoted from the answer',
    'Each key point needs exactly one judgement',
    'A truncated whiteboard needs at least one step',
    'A whiteboard needs at least two steps',
    'Responses provider failed',
    'Note generation failed',
    'chapter generation failed',
    'A single diagram has no steps',
    'The choice answer key must contain distinct, non-blank labels',
    'The key points were not judged',
    'The model wrote no questions',
    'The numeric answer key is not a number',
    'A comparison item is not an object',
    'A missing idea has no learner phrase',
    'A present idea needs the learner phrase',
    'A quoted statement is not in the retelling',
    'A wrong idea differs from the expected idea',
    'The diagram must be one <svg> element',
    'The judgement does not hold together',
    'The reply has no comparison',
    'The verdict disagrees with its comparison',
    'Chapter generation exceeded the run deadline',
    "GPT response missing 'choices' field",
    'No content generated',
    'Note generation exceeded the run deadline',
    'Note repair exceeded the run deadline',
    'Outline generation exceeded the run deadline',
    'Responses provider returned inconsistent tool arguments',
    'reply is not a JSON object',
    'the outline has no usable chapters',
    'Note generation returned None',
    'HTML note generation returned None',
    'Note generation timed out',
    'The model still could not produce a usable outline; the current outline is kept.',
  ),
  ...withStep(
    RETRY_SERVER,
    'Unknown error',
    'Failed to delete note storage',
    'Failed to delete note translation cache',
    'Failed to record source change after material restore',
    'Task store unavailable',
    'Failed to migrate the paper chat keys',
    'STT gateway call failed',
    '(stderr unavailable)',
    'Unknown ffmpeg error',
    'ffmpeg conversion failed (see server logs for details)',
    'Mistral upstream returned no transcription text',
    'ECS RunTask returned no tasks',
    'Agent CLI stream ended without a result object',
    'Agent CLI returned JSON that is not an object',
    'Chapter completion could not be saved',
    'Failed to load endpoint configuration.',
    'Failed to load models for this task.',
    'Failed to load overview',
    'Could not update notes.',
    'Task stopped reporting progress and was timed out before retry',
    'Could not resolve chat note IDs',
    'Could not save the exported note',
    'Failed to clear the source-change state',
    'Failed to delete task',
    'Failed to delete the cheat sheet',
    'Failed to delete the item permanently',
    'Failed to delete the material',
    'Failed to delete the paper translation',
    'Failed to delete the source material',
    'Failed to empty the trash',
    'Failed to generate video access URL',
    'Failed to get note content',
    'Failed to move the material to Trash',
    'Failed to read the source material state',
    'Failed to rename note',
    'Failed to replace the material',
    'Failed to restore note version',
    'Failed to restore the material',
    'Failed to save the source-change state',
    'Failed to start cheat sheet generation',
    'Failed to start the relation search',
    'Failed to store PDF manifest',
    'Failed to list notes',
    'Highlights are temporarily unavailable',
    'Toolbar preferences are temporarily unavailable',
    'Failed to store highlights',
    'Failed to store the cheat sheet',
    'Failed to store the material',
    'Failed to store uploaded PDF',
    'Failed to update task inputs',
    'Failed to update the source material state',
    'Knowledge point batch upsert failed',
    'Note files are temporarily unavailable',
    'Note search is temporarily unavailable',
    'Reading progress could not be deleted',
    'Reading progress could not be reset',
    'Reading progress could not be saved',
    'Storage service unavailable',
    'The stored highlights could not be read',
    'Version history is temporarily unavailable',
    'Task owner or scope not found',
    'Cheat sheet storage is temporarily unavailable',
    'Cheat sheet generation failed',
    'Relation search failed',
    'A chat message could not be stored',
    'Could not resolve chat note ID',
    'Export storage temporarily unavailable',
    'Failed to cancel the paper parse',
    'Failed to clear the paper translation trash entry',
    'Failed to delete attachment',
    'Failed to delete paper',
    'Failed to delete the Lens workspace',
    'Failed to delete the paper',
    'Failed to delete the paper artifact rows',
    'Failed to delete the paper conversations',
    'Failed to delete the paper directory',
    'Failed to delete the paper metadata object',
    'Failed to delete the paper parse tasks',
    'Failed to delete the paper translation artifacts',
    'Failed to embed one or more paper images',
    'Failed to export paper PDF',
    'Failed to fetch Stripe sessions',
    'Failed to list PaperReader documents',
    'Failed to list attachment files',
    'Failed to list local uploaded papers',
    'Failed to list the paper files for deletion',
    'Failed to list uploaded papers',
    'Failed to move paper',
    'Failed to read PaperReader document metadata',
    'Failed to read PaperReader file from object storage',
    'Failed to read PaperReader file metadata from object storage',
    'Failed to read PaperReader file range from object storage',
    'Failed to read the Vibe Study file',
    'Failed to read uploaded paper listing',
    'Failed to remove the deleted explanation',
    'Failed to rename paper',
    'Failed to save MinerU settings',
    'Failed to save note',
    'Failed to save paper reader translation options',
    'Failed to save toolbar preferences',
    'Failed to sign the export download URL',
    'Failed to start account data export',
    'Failed to store attachment',
    'Failed to store attachment metadata',
    'Failed to store the Lens workspace',
    'Failed to store the Vibe Study file',
    'Failed to store the export archive',
    'Internal error creating checkout session',
    'PDF pages could not be rendered for figure extraction',
    'Paper could not be persisted',
    'Paper could not be persisted to object storage',
    'Paper storage is unavailable',
    'Payment provider error',
    'The paper layout could not be read',
    'The paper metadata could not be read',
    'The paper translations could not be read',
    'The stored Lens workspace could not be read',
    'The stored toolbar preferences could not be read',
    'Token history is temporarily unavailable',
    'Usage summary is temporarily unavailable',
    'the workspace could not be stored',
    'Paper parsing stopped',
    'Failed to start paper parsing',
    'Could not persist task folder deletion',
    'Could not record the note checkpoint before enrichment',
    'Could not save the note topic',
    'Failed to generate presigned upload URL',
    'Failed to recover unfinished note folders',
    'Failed to start note enrichment',
    'Failed to start the retry',
    'Failed to upload recording to object storage',
    'Failed to upload slides to object storage',
    'Failed to upload subtitle to object storage',
    'MinerU parsing timed out',
    'MinerU result archive download timed out',
    'MinerU result archive is invalid',
    'MinerU result archive is missing layout JSON',
    'MinerU result is missing the archive download URL',
    'MinerU upload link request returned no batch_id',
    'MinerU upload link request returned no data',
    'MinerU upload link request returned no upload URL',
    'Transcription produced no transcript file',
    'chapter regeneration stream closed',
    'note stream closed',
    'regeneration stream closed',
    'Failed to save note file',
    'Failed to save HTML note file',
    'Slides task failed',
    'Recording task failed',
    'An internal error occurred during note generation',
    'MinerU upload link request returned an invalid response',
    'MinerU upload link request returned invalid JSON',
    'MinerU result poll returned an invalid response',
    'MinerU result poll returned invalid JSON',
    'Slide parsing produced no slide images',
    'Slide parsing produced no all_pages.json',
    'Screenshot extraction produced no frames',
    'Screenshot descriptions produced no all_pages.json',
    'Slide parsing timed out',
    'Transcription timed out',
    'Screenshot extraction timed out',
  ),
  ...withStep(
    REFRESH,
    'Could not resolve file path',
    'Task was deleted or cancelled',
    'the note was deleted',
    'Invalid task folder',
    'Invalid task id',
    'Invalid version id',
    'Invalid video file name',
    'Knowledge review recording conflict',
    'Knowledge review recording lost a concurrency race',
    'The prerequisites changed since they were loaded',
    'The question is already closed',
    'The question was already answered',
    'This relation already exists',
    'Unknown trash kind',
    'A message id belongs to another conversation',
    'Ambiguous chat note ID',
    'Branch leaf is not in this conversation',
    'Conversation id is already in use',
    'Follow-up ids must be unique within a card',
    'Invalid course id',
    'Invalid note id',
    'Invalid paper reader document ID',
    'Invalid paper reader document path',
    'Invalid paper reader file path',
    'Invalid retelling target',
    'Message branch has a cycle',
    'Message id is already in use',
    'Message parent is not in this conversation',
    'Node ids must be unique',
    'Paper parsing is already complete',
    'Stored study tree is missing a trashed branch',
    'Task owner is no longer available',
    'Task owner not found',
    'The content being retold changed or was removed',
    'The selected follow-up belongs to the parent card',
    'The study tree changed since it was loaded',
    'The tree has one root, listed first',
    'The update conflicts with stored study branches',
    'User setup already completed',
    'Prerequisite course not found',
    'Prerequisite knowledge point not found',
    'Invalid material_id',
    'Invalid task_folder format',
    'No failed images to retry',
    'No note generation is waiting for outline review',
    'Task is already running',
    'Task could not be claimed for retry',
    'Task owner or folder not found',
    'Slide parsing task disappeared',
    'Transcription task disappeared',
    'Screenshot extraction task disappeared',
  ),
  rule('The background worker stopped before finishing. Try again.'),
  ...withStep(
    'Sign in again.',
    'Invalid token',
    'Invalid token: missing subject (clerk_user_id)',
    'Invalid token: session version',
    'User Account was not found',
    'User not found for Clerk ID',
  ),
  rule('Text is longer than {{limit}} characters', undefined, { limit: /\d+/ }),
  rule('This heading does not match a generated chapter of this note, so nothing was regenerated.'),
  rule('Insufficient balance: {{balance}} tokens. Please top up.'),
  ...withStep(
    'Top up, then try again.', 'Insufficient token balance for this request', 'Insufficient tokens to send a message.',
  ),
  ...withStep(
    'Check your network connection, then try again.',
    'Failed to fetch', 'Load failed', 'NetworkError', 'NetworkError when attempting to fetch resource.', 'Network error',
    'Network error during S3 upload',
  ),
  rule('Upstream returned HTTP {{status}}', RETRY_MODEL, { status: /\d+/ }),
  ...withStep(
    RETRY_MODEL,
    'Model gateway call failed', 'Model gateway billing failed', 'Model gateway stream failed',
    'Model gateway endpoint resolution failed', 'Model gateway authorization failed',
    'Upstream request failed', 'Upstream request timed out', 'Upstream returned invalid JSON',
    'Upstream returned an error', 'The model returned an error', 'The model returned no message',
    'The model response contained no message', 'Reply truncated (length)', 'Model refusal',
    'Upstream stream failed', 'Upstream stream error', 'Upstream stream ended before completion',
    'Upstream stream closed without data', 'Upstream stream exceeded the gateway duration limit',
    'The model did not answer in time', 'The model returned an empty cheat sheet', 'The model returned an empty reply',
    'The model reply was cut off before it ended', 'The model reply is not valid JSON',
    'The model reply is not a JSON object with a "relations" array',
    'The model did not reply with JSON', 'The model did not reply with valid JSON',
    'The model did not reply with a JSON object', 'Model returned empty content', 'Translation model returned empty content',
    'The model returned an outline with no usable chapters', 'The model returned an invalid outline',
    'The model still could not produce a usable outline.', 'The model did not return an outline.',
  ),
  ...withStep(
    CHANGE_MODEL,
    "Model '{{model}}' has no price and is unavailable", 'Model unavailable',
    'Model is not available for this endpoint', 'Model is not selected for this endpoint',
    'Unknown or unavailable model provider',
  ),
  rule('HTTP {{status}}', RETRY_SERVER, { status: /5\d\d/ }),
  rule('S3 upload failed: {{status}}', RETRY_SERVER),
  ...withStep(
    RETRY_SERVER,
    'Gateway Time-out', 'Backend unreachable (504 Gateway Time-out)',
    'API request failed: Gateway Time-out', 'API request failed: 504 Gateway Time-out',
    'Request Timeout', 'Too Many Requests',
  ),
  ...[
    ['Sign in again.', 'Unauthorized'],
    ['Top up, then try again.', 'Payment Required'],
    ['Check your access permissions.', 'Forbidden'],
    [REFRESH, 'Conflict', 'Gone'],
    ['Reduce the size of the upload and try again.', 'Request Entity Too Large', 'Payload Too Large', 'Content Too Large'],
    [
      'Check the request and try again.', 'Bad Request', 'Method Not Allowed', 'Unsupported Media Type',
      'Unprocessable Entity', 'Unprocessable Content',
    ],
  ].flatMap(([step, ...labels]) => {
    const status = new RegExp('(?:\\d{3} )?(?:' + labels.join('|') + ')')
    return [
      ...withStep(step, ...labels),
      rule('API request failed: {{status}}', step, { status }),
      rule('Backend unreachable ({{status}})', step, { status }),
    ]
  }),
  rule('API request failed: {{status}}', RETRY_SERVER, { status: /[^.。]+/ }),
  rule('Backend unreachable ({{status}})', RETRY_SERVER),
  ...withStep(
    RETRY_SERVER,
    'Internal Server Error', 'Internal server error', 'Bad Gateway', 'Service Unavailable', 'Gateway Timeout',
    'An unexpected error occurred', 'Account database temporarily unavailable',
    'Knowledge storage is temporarily unavailable', 'Progress storage is temporarily unavailable',
    'Quiz storage is temporarily unavailable',
    'Translation storage is temporarily unavailable', 'Document storage is temporarily unavailable',
  ),
  ...withStep(
    'Sign in again.',
    'Not authenticated', 'Invalid or expired token', 'Invalid authentication credentials', 'Authentication failed',
    'Authentication is required for model gateway calls',
  ),
  ...withStep(
    REFRESH,
    'Not Found', 'Item not found in the trash', 'Uploaded file was not found in storage',
    'This course was not found.', 'This lesson was not found.', 'This knowledge point was not found.',
    ...[
      'Account', 'Answer', 'Artifact', 'Attachment', 'Chapter', 'Cheat sheet', 'Checkpoint', 'Checkpoint group',
      'Conversation', 'Course', 'Current document', 'Explanation', 'Export', 'File', 'Folder', 'Highlight',
      'Image file', 'Knowledge point', 'Lesson', 'Material', 'Message', 'Note', 'Note content', 'Note or course',
      'Paper', 'Paper document', 'Question', 'Relation', 'Share', 'Shared note', 'Shared note import', 'Study branch',
      'Task', 'Translation', 'Translation block', 'Uploaded PDF', 'User', 'Version', 'Video', 'Workspace',
    ].map((name) => name + ' not found'),
  ),
  rule('Skiplec daemon did not report its provider catalog; the daemon is older than this backend. Update the daemon on the host and restart it.'),
  rule("Agent Provider '{{provider}}' is not configured for this call. Choose an Agent Provider model in Settings → Agent Providers."),
  rule("Agent Provider '{{provider}}' is available in the self-hosted edition only. Choose a model on the platform Endpoint."),
  rule("Unknown Agent Provider '{{provider}}'. Check the provider id in Settings → Agent Providers."),
  rule("Agent Provider '{{provider}}' is disabled. Enable it in Settings → Agent Providers."),
  rule("Agent Provider '{{provider}}' is not available. Check it in Settings → Agent Providers."),
  rule("Agent Provider '{{provider}}' is unavailable.", 'Check it in Settings → Agent Providers.'),
  rule("No model is selected for Agent Provider '{{provider}}'. Choose a model in Settings → Agent Providers."),
  rule("Agent Provider '{{provider}}' accepts images as png, jpeg, webp or gif data URLs only. Choose another attachment or a Pi model for this step."),
  rule("Agent Provider '{{provider}}' could not read an image data URL. Choose another attachment or a Pi model for this step."),
  rule("Agent Provider '{{provider}}' received an image without a URL. Choose another attachment or a Pi model for this step."),
  rule(
    "Agent Provider '{{provider}}' lost its connection to the Skiplec daemon mid-run ({{detail}}). The daemon may have stopped; retry the request once it is running at {{url}}.",
    undefined,
    { detail: /[^)\n]+/, url: /\S+/ },
  ),
  rule(
    "Agent Provider '{{provider}}' lost its connection to the Skiplec daemon before the run finished. The daemon may have stopped; retry the request once it is running at {{url}}.",
    undefined,
    { url: /\S+/ },
  ),
  rule(
    "Skiplec lost its connection to the Skiplec daemon mid-run ({{detail}}). The daemon may have stopped; retry the request once it is running at {{url}}.",
    undefined,
    { detail: /[^)\n]+/, url: /\S+/ },
  ),
  rule("Agent Provider '{{provider}}' exhausted its quota: {{reason}}", 'Wait for the limit to reset or choose another model.'),
  rule("Agent Provider '{{provider}}' had actions denied: {{reason}}", 'Choose another model or retry.'),
  rule("Agent Provider '{{provider}}' does not support this request: {{reason}}", CHANGE_MODEL),
  rule("Agent Provider '{{provider}}' run was cancelled."),
  rule("{{provider}} needs a newer Skiplec daemon to hold a conversation. Update Skiplec on the computer that runs the daemon and restart the daemon, or choose another model."),
  rule("{{provider}} is not supported for this step yet: this step runs in Skiplec's built-in agent. Choose an API model for this step."),
  rule("{{provider}} runs one-shot tasks in Skiplec, and writing a note by chapters needs Skiplec's tool loop. Start the new note again and choose a Pi model as the note generation model."),
  rule("{{provider}} does not accept images. Choose a model that accepts images or a Pi model for this step."),
  rule("{{provider}} does not support {{capability}}. Choose a Pi model or the matching Endpoint for this step.", undefined, {
    capability: /\w+/,
  }),
  rule("Provider {{provider}} ({{id}}) does not accept images. Choose a model that accepts images.", undefined, {
    id: /[\w.-]+/,
  }),
  rule("{{provider}} availability is being checked; try again shortly."),
  rule("Claude Code executable was not found at {{bin}}. Install Claude Code or set SKIPLEC_CLAUDE_BIN, then retry.", undefined, {
    bin: /[^\n]+?/,
  }),
  rule("Codex executable was not found at {{bin}}. Install Codex or set SKIPLEC_CODEX_BIN, then retry.", undefined, {
    bin: /[^\n]+?/,
  }),
  rule("Antigravity executable was not found at {{target}}. Install Antigravity or set SKIPLEC_AGY_BIN, then retry.", undefined, {
    target: /[^\n]+?/,
  }),
  rule(
    "{{provider}} executable was not found. Install it or check the providers.json entry for {{id}}, then retry.",
    undefined,
    { id: /[\w.-]+/ },
  ),
  rule("Claude Code is not signed in on this computer. Run `claude` in a terminal, sign in, then retry."),
  rule("Codex is not signed in on this computer. Run `codex` in a terminal, sign in, then retry."),
  rule(
    "Antigravity has no sign-in file Skiplec can use. Run `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` in a terminal, sign in, then retry.",
  ),
  rule(
    "{{provider}} is not signed in. Sign in with its own command, list its login file under homeFiles in providers.json, then retry.",
  ),
  rule("Claude Code executable is missing at {{bin}}; set SKIPLEC_CLAUDE_BIN", undefined, { bin: /[^\n]+?/ }),
  rule("Codex executable is missing at {{bin}}; set SKIPLEC_CODEX_BIN", undefined, { bin: /[^\n]+?/ }),
  rule("Claude Code executable could not start: {{bin}}", undefined, { bin: /[^\n]+?/ }),
  rule("Codex sandbox or executable could not start: {{bin}}", undefined, { bin: /[^\n]+?/ }),
  rule("{{provider}} sandbox or executable could not start: {{command}}", undefined, { command: /[^\n]+?/ }),
  rule("{{provider}} sandbox failed: {{detail}}", 'Check the Provider configuration on the host.', { detail: /[\s\S]+/ }),
  rule("Claude provider returned no result", RETRY_SERVER),
  rule("Claude provider returned no result: {{detail}}", RETRY_SERVER, { detail: /[\s\S]+/ }),
  rule("Claude Code hit the maxTurns limit before finishing. Raise max_turns or simplify the request."),
  rule(
    "Claude Code hit the maxTurns limit before finishing: {{detail}}. Raise max_turns or simplify the request.",
    undefined,
    { detail: /[\s\S]+?/ },
  ),
  rule("Claude Code used all of its tool turns before answering. Ask a narrower question, then retry."),
  rule("Unsupported Claude Code mode: {{mode}}. Use default or plan.", undefined, { mode: /[^.\n]+/ }),
  rule(
    "Claude Code could not produce valid structured output within its retry limit. Simplify the schema or prompt, then retry.",
  ),
  rule(
    "Claude Code could not produce valid structured output within its retry limit: {{detail}}. Simplify the schema or prompt, then retry.",
    undefined,
    { detail: /[\s\S]+?/ },
  ),
  rule("{{provider}} ACP probe failed: {{reason}}", 'Check the Provider configuration on the host.'),
  rule("{{provider}} ACP session/new returned no session id", RETRY_SERVER),
  rule('{{provider}} does not offer model "{{model}}"; choose another model. Available models: {{available}}', undefined, {
    model: /[^"]+/,
  }),
  rule('{{provider}} does not offer mode "{{mode}}"; available modes: {{available}}', undefined, {
    mode: /[^"]+/,
  }),
  rule(
    '{{provider}} did not switch to model "{{model}}" (current model is "{{current}}"); choose another model.',
    undefined,
    { model: /[^"]+/, current: /[^"]+/ },
  ),
  rule("{{provider}} ACP process error: {{detail}}", RETRY_SERVER),
  rule("{{provider}} ACP process exited unexpectedly (code {{code}}, signal {{signal}})", RETRY_SERVER, {
    code: /-?\d+|null/,
    signal: /\w+|null/,
  }),
  rule("{{provider}} ACP process exited unexpectedly (code {{code}}, signal {{signal}}): {{detail}}", RETRY_SERVER, {
    code: /-?\d+|null/,
    signal: /\w+|null/,
  }),
  rule("Codex app-server exited unexpectedly (code {{code}}, signal {{signal}})", RETRY_SERVER, {
    code: /-?\d+|null/,
    signal: /\w+|null/,
  }),
  rule("Codex app-server exited unexpectedly (code {{code}}, signal {{signal}}): {{detail}}", RETRY_SERVER, {
    code: /-?\d+|null/,
    signal: /\w+|null/,
  }),
  rule("Codex app-server error: {{detail}}", RETRY_SERVER),
  // Agent wrappers own nested failures. Transcript details take precedence over generic Provider suffixes.
  rule('{{name}} took too long to answer. Try again, or use shorter chunks in the transcription settings.', undefined, { name: sttName }),
  rule(
    '{{name}} rejected the API key (HTTP {{status}}). Update the key in Settings → Models, then try again.',
    undefined,
    { name: sttName, status: /\d{3}/ },
  ),
  rule('{{name}} has no remaining credit. Top up there, then try again.', undefined, { name: sttName }),
  rule('{{name}} is limiting requests (HTTP 429). Wait a while, then try again.', undefined, { name: sttName }),
  rule(
    '{{name}} has no transcription service or model at this address (HTTP 404). Check the connection and model in the transcription settings.',
    undefined,
    { name: sttName },
  ),
  rule(
    'Could not reach {{name}}. Check that the service is running and that its address is reachable from Skiplec, then try again.',
    undefined,
    { name: sttName },
  ),
  rule(
    '{{name}} could not transcribe the audio (HTTP {{status}}). Check the connection and model in the transcription settings, then try again.',
    undefined,
    { name: sttName, status: /\d{3}/ },
  ),
  ...[
    'expected an object',
    'expected string text',
    'missing or non-numeric timestamp',
    'invalid numeric timestamp',
    'no transcription result',
    'non-string transcription text',
    'expected a list of segment objects',
    'timestamp outside the supported range',
    'no segment text',
  ].map((reason) => rule(`{{name}} returned an unusable transcript: ${reason}`, undefined, { name: sttName })),
  rule(
    '{{name}} returned an unusable transcript: {{cause}}',
    undefined,
    { cause: /(?![\s\S]*\. Check whether the model supports speech-to-text, or try another model$)[\s\S]+/ },
  ),
  rule('{{name}} answered but heard no speech in the test audio. Try another model.', undefined, { name: sttName }),
  rule("{{provider}} ACP stdin is closed before {{method}} could be sent", RETRY_SERVER, { method: /\S+/ }),
  rule("{{provider}} ACP request {{method}} could not be written", RETRY_SERVER, { method: /\S+/ }),
  rule("{{provider}} model refused the request.", CHANGE_MODEL),
  rule("{{provider}} output was truncated (stop reason {{reason}}).", RETRY_MODEL, { reason: /\S+/ }),
  rule("{{provider}} ended with stop reason {{reason}}.", RETRY_SERVER, { reason: /\S+/ }),
  rule("{{provider}} returned an empty reply.", RETRY_MODEL),
  rule(
    "{{provider}} denied tool actions ({{actions}}). Skiplec runs agents without tools; choose another model or retry.",
    undefined,
    { actions: /[\s\S]+?/ },
  ),
  rule(
    "{{provider}} denied tool actions ({{actions}}) and produced no answer. Skiplec runs agents without tools; choose another model or retry.",
    undefined,
    { actions: /[\s\S]+?/ },
  ),
  rule(
    "{{provider}} tried actions that Skiplec does not allow ({{actions}}) and wrote no answer. Retry, or choose another model.",
    undefined,
    { actions: /[\s\S]+?/ },
  ),
  rule("{{provider}} ACP error (code {{code}})", RETRY_SERVER, { code: /-?\d+/ }),
  rule("{{provider}} ACP error", RETRY_SERVER),
  rule("Codex structured outputs require {{schemaPath}} to set additionalProperties to false for object schemas", 'Contact the administrator.', {
    schemaPath: /[^\n]+?/,
  }),
  rule("Codex structured outputs require a JSON object schema", 'Contact the administrator.'),
  rule("Codex structured outputs require a root object schema", 'Contact the administrator.'),
  rule("Codex app-server stdin is closed before the request could be sent", RETRY_SERVER),
  rule("Codex app-server did not return a thread id", RETRY_SERVER),
  rule("Codex turn was interrupted", RETRY_SERVER),
  rule("Codex turn ended with status {{status}}", RETRY_SERVER, { status: /\w+/ }),
  rule("Codex returned an empty final message", RETRY_MODEL),
  rule("Codex turn failed", RETRY_SERVER),
  rule("{{provider}} quota exhausted."),
  rule("{{provider}} authentication failed."),
  rule("{{provider}} rate limit exceeded", RETRY_SERVER),
  rule("{{provider}} network request failed", RETRY_SERVER),
  rule("{{provider}} provider failed", RETRY_SERVER),
  rule('{{reason}} Wait for the limit to reset or choose another model.', undefined, { reason: /[\s\S]+?/ }, true),
  rule(
    '{{reason}} Sign in to {{provider}} again on this computer, then retry.',
    undefined,
    { reason: /[\s\S]+?/, provider: /[^.\n]+?/ },
    true,
  ),
  rule("Run timed out in the Skiplec daemon"),
  rule("Skiplec daemon shut down before the run finished", "Start the daemon again, then retry."),
  rule("Client disconnected; the daemon cancelled the run"),
  rule("Run was cancelled"),
  rule('Unknown provider "{{provider}}"; available providers: {{available}}', 'Check the Provider configuration on the host.', {
    provider: /[^"\n]+/,
    available: identifier,
  }),
  rule("Run {{runId}} is already active", RETRY_SERVER, { runId: /[\w.:-]+/ }),
  rule("Skiplec daemon is at its concurrency limit ({{limit}} active runs); retry later", undefined, { limit: /\d+/ }),
  rule("Provider executable is missing at {{path}}", 'Check the Provider configuration on the host.', { path: identifier }),
  rule("Sandbox executable is missing or not executable at {{path}}; the daemon does not run Providers without a sandbox", 'Install the sandbox or set SKIPLEC_SANDBOX_BIN, then retry.', {
    path: /[^\n;]+?/,
  }),
  rule('Sandbox is unavailable on Linux: bubblewrap (bwrap) was not found; install bubblewrap or set SKIPLEC_SANDBOX_BIN. The daemon does not run Providers without a sandbox'),
  rule('Sandbox is unavailable on macOS: sandbox-exec was not found; set SKIPLEC_SANDBOX_BIN to a working sandbox-exec. The daemon does not run Providers without a sandbox'),
  rule("Sandbox is unavailable on platform {{platform}}; the daemon does not run Providers without a sandbox", 'Run Skiplec daemon on Linux or macOS, then retry.', {
    platform: /\w+/,
  }),
  rule(
    "Sandbox capability probe failed for {{binary}}: {{detail}}; the daemon does not run Providers without a sandbox",
    'Install a working sandbox or set SKIPLEC_SANDBOX_BIN, then retry.',
    { binary: /\S+?/, detail: /[\s\S]+?/ },
  ),
  rule("Sandbox write limit exceeded: provider directory {{used}} bytes used (limit {{limit}} bytes)", RETRY_SERVER, {
    used: /\d+/,
    limit: /\d+/,
  }),
  rule("Sandbox write limit exceeded: {{used}} bytes used (limit {{limit}} bytes)", RETRY_SERVER, {
    used: /\d+/,
    limit: /\d+/,
  }),
  rule("Sandbox write limit exceeded: scan entry limit {{limit}} exceeded", RETRY_SERVER, { limit: /\d+/ }),
  rule(
    'No content available for note generation after {{attempts}} attempts. Missing: transcription file (transcription.vtt or transcription.txt), slides is not provided, frames is not provided. Please ensure slides/recording processing completed successfully before generating notes.',
    undefined,
    { attempts: /\d+/ },
  ),
]

type Explanation = { reason: string; step?: string; reasonKey?: string }

function literal(text: string, t: ProviderErrorTranslate): string | undefined {
  // Backend text can itself contain i18next syntax, including variable names and nested keys.
  if (!text || text.includes('{{')) return
  const options = { ...NO_SEPARATORS, skipInterpolation: true, defaultValue: '' }
  const plain = t(text, options)
  if (plain && plain !== text) return plain
  const sentence = t(text + '.', options)
  // A translator that echoes both lookup keys has no distinct wording for this message.
  if (plain === text && sentence === text + '.') return
  return sentence || plain || undefined
}

function translateSingle(message: string, t: ProviderErrorTranslate, fallbackStep?: string): Explanation | undefined {
  const text = message
    .trimStart()
    .replace(/^the Skiplec daemon is not running at /, 'The Skiplec daemon is not running at ')
    .replace(/^the Skiplec container cannot resolve /, 'The Skiplec container cannot resolve ')
    .replace(/^Outline model error:\s*/, '')
    .replace(/^Proxy error:\s*\d{3}\s*/, '')
    .replace(/^\d{3}:\s*/, '')
  const bare = text
    .trimEnd()
    .replace(/\s*\(call_id=[^)]*\)[.。]?$/, '')
    .replace(/[.。]$/, '')
  for (const entry of errorRules) {
    const { key, pattern, step } = entry
    // The nested failure owns its punctuation and call id, including when the detail is unknown.
    const match = pattern.exec(entry.trailingCause ? text : bare)
    if (!match) continue
    const fields = match.groups
    if (fields?.detail || fields?.reason) {
      const field = fields.detail ? 'detail' : 'reason'
      const rawCause = fields[field]
      const causeStep = entry.inlineStep ? undefined : (step ?? fallbackStep)
      const causeParts = rawCause.split(/;\s+(?=[^:;]+ failed:\s*)/)
      const cause = causeParts.length > 1
        ? { reason: causeParts.map((part) => translate(part, t, causeStep).reason).join('; ') }
        : translate(rawCause, t, causeStep)
      // Inline recovery templates supply the sentence boundary in each locale.
      const detail = entry.inlineStep ? withoutPunctuation(cause.reason) : cause.reason
      const reason = t(key, { ...NO_SEPARATORS, ...fields, [field]: detail })
      return entry.inlineStep ? { reason, reasonKey: key } : { ...cause, reason }
    }
    // A fixed phrase such as "the note" has a more specific translation than a filename.
    if (fields && !step) {
      const reason = literal(bare, t)
      if (reason) return { reason, reasonKey: bare }
    }
    if (fields?.stage) {
      const stage = /^(waiting for|starting|running|finishing|committing) (.+)$/.exec(fields.stage)
      fields.stage = literal(fields.stage, t) ?? (stage
        ? t(stage[1] + ' {{target}}', { ...NO_SEPARATORS, target: literal(stage[2], t) ?? stage[2] })
        : fields.stage)
    }
    if (fields?.taskStatus) {
      const status = fields.taskStatus.replace(/^TaskStatus\./, '').toLowerCase()
      fields.taskStatus = literal(status, t) ?? status
    }
    if (fields?.status) {
      fields.status = fields.status.replace(
        /^(\d{3} )?([A-Za-z ]+)$/,
        (_, code = '', label) => code + (literal(label, t) ?? label),
      )
    }
    if (fields?.capability) {
      fields.capability = literal(fields.capability, t) ?? fields.capability
    }
    return { reason: t(key, { ...NO_SEPARATORS, ...fields }), step, reasonKey: key }
  }
  const reason = literal(bare, t)
  return reason ? { reason, reasonKey: bare } : undefined
}

const recoverySteps = new Set(errorRules.flatMap(({ step }) => (step ? [step] : [])))

function endsWithRecoveryStep(message: string, t: ProviderErrorTranslate): boolean {
  if (!/[.。]$/.test(message)) return false
  for (const step of recoverySteps) {
    if (message.endsWith(t(step, NO_SEPARATORS))) return true
  }
  return false
}

function translate(message: string, t: ProviderErrorTranslate, fallbackStep?: string): Explanation {
  const parts = message.trim().split(/;\s+(?=[^:;]+ failed:\s*)/)
  if (parts.length > 1) {
    let changed = false
    const translated = parts.map((part) => {
      const match = /^([^:;]+ failed:\s*)([\s\S]*)$/.exec(part)
      if (!match) return part
      const result = translateSingle(match[2], t)
      if (!result) return part
      changed = true
      return match[1] + result.reason
    })
    if (changed) return { reason: translated.join('; ') }
  }
  const result = translateSingle(message, t, fallbackStep)
  if (result) return result
  // FastAPI may report several independent validation issues in one response.
  if (message.includes('; ')) {
    const issues = message.split('; ').map((part) => translateSingle(part, t)?.reason)
    if (issues.every((issue): issue is string => !!issue)) {
      const reason = issues.reduce((first, second) => t('{{first}}; {{second}}', { ...NO_SEPARATORS, first, second }))
      return { reason }
    }
  }
  // A second pass can match an English wrapper around a complete, already localized explanation.
  if (fallbackStep && /[.。]$/.test(message)) {
    if (endsWithRecoveryStep(message, t)) return { reason: message }
    // Some English translations already include the instruction in the same dictionary entry.
    const boundary = message.lastIndexOf('. ')
    if (boundary > 0 && translateSingle(message.slice(0, boundary), t)?.reason === message) {
      return { reason: message }
    }
  }
  return { reason: message, step: fallbackStep }
}

export function formatProviderError(message: string, t: ProviderErrorTranslate): string {
  return translate(message, t).reason
}

function withoutPunctuation(text: string): string {
  return text.trim().replace(/[.!?。！？]+$/, '')
}

function joinSentences(first: string, second: string, t: ProviderErrorTranslate): string {
  return t('{{reason}} {{step}}', {
    ...NO_SEPARATORS,
    reason: /[.!?。！？]$/.test(first) ? first : t('{{sentence}}.', { ...NO_SEPARATORS, sentence: first }),
    step: second,
  })
}

function errorExplanation(error: unknown, t: ProviderErrorTranslate): Explanation {
  const message =
    error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message
      : String(error ?? '')
  return message.trim() ? translate(message, t) : { reason: '' }
}

function hasInlineStep(key: string, t: ProviderErrorTranslate): boolean {
  // The English template separates recovery from the cause even when another locale merges them.
  // Inspect only dictionary templates so filenames and unknown server details cannot look like instructions.
  const options = { ...NO_SEPARATORS, lng: 'en', skipInterpolation: true, defaultValue: '' }
  const template = t(key, options) || t(key + '.', options)
  return template.startsWith(key.replace(/\.$/, '') + '. ') ||
    /\. (?:Add|Ask|Attach|Check|Choose|Contact|Enable|Fix|Install|Please|Raise|Retry|Run|Set|Sign in|Simplify|Start|Update|Use|Wait for) |; (?:choose|install|set|try again|retry)\b/.test(template)
}

function renderExplanation({ reason, step, reasonKey }: Explanation, t: ProviderErrorTranslate, fallbackStep?: string): string {
  if (step) return joinSentences(reason, t(step, NO_SEPARATORS), t)
  if (!fallbackStep || !reason) return reason
  if ((reasonKey && hasInlineStep(reasonKey, t)) || endsWithRecoveryStep(reason, t)) return reason
  // Only the UI's fallback key can nest menu labels. Backend details stay literal.
  const hint = t(fallbackStep, { ...NO_SEPARATORS, nest: true })
  return reason.endsWith(hint) ? reason : joinSentences(reason, hint, t)
}

/** A fallback locale key supplies the next step when the cause has none. */
export function explainError(error: unknown, t: ProviderErrorTranslate, fallbackStep?: string): string {
  return renderExplanation(errorExplanation(error, t), t, fallbackStep)
}

/** Names the failed action before a distinct reason. */
export function explainFailure(action: string, error: unknown, t: ProviderErrorTranslate): string {
  const label = t(action, NO_SEPARATORS)
  const explanation = errorExplanation(error, t)
  if (!explanation.reason || withoutPunctuation(label) === withoutPunctuation(explanation.reason)) {
    return renderExplanation({ ...explanation, reason: label }, t, RETRY_SERVER)
  }
  return joinSentences(label, renderExplanation(explanation, t), t)
}
