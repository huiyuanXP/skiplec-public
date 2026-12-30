/**
 * Presentation rules for token usage: the low-balance threshold, ledger type and
 * usage bucket labels, and number/day formatting shared by `/tokens` and the header.
 */

/**
 * Balance at or below which the UI warns that tokens are nearly gone.
 *
 * The cheapest pack sells 500 tokens for $5, so 100 is a fifth of it: a user at
 * this level still finishes the work in front of them before topping up, and
 * sees the warning while there is time to react.
 */
export const LOW_TOKEN_BALANCE = 100

/** True when the balance is known and at or below the warning threshold. */
export function isLowTokenBalance(balance: number | null): boolean {
  return balance !== null && balance <= LOW_TOKEN_BALANCE
}

/** i18n key for each transaction type; unknown types render their raw id. */
export const TRANSACTION_TYPE_KEYS: Record<string, string> = {
  signup: 'token_usage_type_signup',
  stripe_payment: 'token_usage_type_stripe_payment',
  admin_adjustment: 'token_usage_type_admin_adjustment',
  chat: 'token_usage_type_chat',
  gateway_compat: 'token_usage_type_gateway_compat',
  gateway_compat_reserve: 'token_usage_type_gateway_compat_reserve',
  document: 'token_usage_type_document',
  image: 'token_usage_type_image',
  note_generation: 'token_usage_type_note_generation',
  slides_parse: 'token_usage_type_slides_parse',
  recording_parse: 'token_usage_type_recording_parse',
  paper_parse: 'token_usage_type_paper_parse',
  cheatsheet_generation: 'token_usage_type_cheatsheet_generation',
  translation: 'token_usage_type_translation',
  transcription: 'token_usage_type_transcription',
  vibe_study: 'token_usage_type_vibe_study',
  connection_test: 'token_usage_type_connection_test',
  relation_extraction: 'token_usage_type_relation_extraction',
  knowledge_explanation: 'token_usage_type_knowledge_explanation',
  quiz_generation: 'token_usage_type_quiz_generation',
  quiz_grading: 'token_usage_type_quiz_grading',
  knowledge_suggestion: 'token_usage_type_knowledge_suggestion',
  term_extraction: 'token_usage_type_term_extraction',
}

/** Ledger types offered by the feature filter, including top-ups and grants. */
export const TRANSACTION_TYPES = [
  'note_generation',
  'chat',
  'gateway_compat',
  'cheatsheet_generation',
  'relation_extraction',
  'knowledge_explanation',
  'quiz_generation',
  'quiz_grading',
  'knowledge_suggestion',
  'term_extraction',
  'slides_parse',
  'recording_parse',
  'paper_parse',
  'document',
  'image',
  'translation',
  'transcription',
  'vibe_study',
  'connection_test',
  'stripe_payment',
  'signup',
  'admin_adjustment',
] as const

/** Human label for a ledger transaction type. */
export function transactionTypeLabel(translate: (key: string) => string, transactionType: string): string {
  const key = TRANSACTION_TYPE_KEYS[transactionType]
  return key ? translate(key) : transactionType
}

/** Dimensions the usage breakdown can be grouped by; each names a `by_*` list of the summary. */
export const USAGE_DIMENSIONS = ['purpose', 'model', 'plugin', 'provider', 'capability'] as const

export type UsageDimension = (typeof USAGE_DIMENSIONS)[number]

/** i18n key for the bucket keys that need a human name; other ids render as they are. */
const BUCKET_LABEL_KEYS: Record<Exclude<UsageDimension, 'purpose'>, Record<string, string>> = {
  model: {},
  // The empty plugin id stands for the core app.
  plugin: { '': 'token_usage_plugin_core', cheatsheet: 'Cheat sheet', 'vibe-study': 'Vibe Study' },
  provider: {},
  capability: {
    chat: 'token_usage_capability_chat',
    vision: 'token_usage_capability_vision',
    stt: 'token_usage_capability_stt',
    document_parse: 'token_usage_capability_document_parse',
  },
}

/** Human label for one bucket of the usage breakdown. */
export function usageBucketLabel(
  translate: (key: string) => string,
  dimension: UsageDimension,
  key: string,
): string {
  const labelKey = dimension === 'purpose' ? undefined : BUCKET_LABEL_KEYS[dimension][key]
  if (labelKey) return translate(labelKey)
  if (!key) return translate('token_usage_model_unattributed')
  return dimension === 'purpose' ? transactionTypeLabel(translate, key) : key
}

/**
 * Select value standing for the usage bucket whose model is empty.
 *
 * `''` already means "all models" in the filter, so the unattributed bucket
 * carries this sentinel in the select and is sent to the API as `model=`.
 */
export const UNATTRIBUTED_MODEL = '__unattributed__'

/**
 * Token amounts keep two decimals at most and stay grouped by thousands. A non-zero
 * amount below that precision reads `<0.01`, so a small charge never looks free.
 */
export function formatTokenAmount(value: number): string {
  if (value !== 0 && Math.abs(value) < 0.01) return value < 0 ? '-<0.01' : '<0.01'
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 })
}

/** Token counts sent to storage must be non-negative integers; non-finite stream values count as zero. */
export function normalizeTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** Application token fees must be non-negative finite numbers; other values are omitted. */
export function normalizeTokenCost(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Short axis label for a `YYYY-MM-DD` bucket. */
export function formatDayBucket(key: string): string {
  const [, month, day] = key.split('-')
  return month && day ? `${Number(month)}/${Number(day)}` : key
}
