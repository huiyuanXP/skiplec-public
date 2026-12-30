/** Output token limits for every browser Agent run, chosen per purpose. */
export type OutputPurpose = 'chat' | 'explain' | 'branch'

/** Largest limit the pi proxy accepts; the server and the resolved Endpoint cap each request further. */
export const MAX_OUTPUT_TOKENS = 32768

/**
 * Each run sends its purpose limit explicitly; the gateway applies the Endpoint's
 * `max_output_tokens` on top. Thinking models need room for reasoning plus the reply.
 */
export const OUTPUT_LIMITS: Record<OutputPurpose, number> = {
  chat: 16384,
  explain: 32768,
  branch: 16384,
}

export function outputLimitFor(purpose: OutputPurpose): number {
  return OUTPUT_LIMITS[purpose]
}
