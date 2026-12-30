export type LogFields = Record<string, unknown>
export type Logger = (event: string, fields?: LogFields) => void

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***'],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***'],
  [/\b(api[_-]?key|token|authorization|password)\s*[=:]\s*[^\s,;]+/gi, '$1=***'],
]

/** Remove common credential shapes from a diagnostic string before it reaches logs or error responses. */
export function redactText(value: string, limit = 600): string {
  let text = value
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement)
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

export function createLogger(write: (line: string) => void): Logger {
  return (event, fields = {}) => {
    const entry: Record<string, unknown> = { ts: new Date().toISOString(), event }
    for (const [key, value] of Object.entries(fields)) {
      entry[key] = typeof value === 'string' ? redactText(value, 1000) : value
    }
    try {
      write(`${JSON.stringify(entry)}\n`)
    } catch {
      // Logging must never take the daemon down.
    }
  }
}

export const stderrLogger: Logger = createLogger((line) => process.stderr.write(line))
