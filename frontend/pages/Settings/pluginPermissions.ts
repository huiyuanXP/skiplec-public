import type { TFunction } from 'i18next'

/**
 * Every kernel scope a plugin manifest can request, each with the phrase shown in the
 * plugin details. Scopes that read the same thing share one phrase so the row stays short.
 */
const SCOPE_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['notes:read', 'Read notes and sources'],
  ['sources:read', 'Read notes and sources'],
  ['sources:write', 'Add and organize sources'],
  ['notes:write', 'Change notes'],
  ['plugin_documents:read', 'Save documents of its own'],
  ['plugin_documents:write', 'Save documents of its own'],
  ['models:invoke', 'Call models, billed to your account'],
  ['agents:read', 'Run agents'],
  ['agents:run', 'Run agents'],
  ['jobs:read', 'View background jobs'],
  ['jobs:run', 'Start background jobs'],
  ['artifacts:read', 'Read generated files'],
  ['artifacts:write', 'Save generated files'],
  ['checkpoints:read', 'View earlier versions'],
  ['checkpoints:write', 'Restore earlier versions'],
  ['knowledge:read', 'Read knowledge points'],
  ['knowledge:write', 'Change your knowledge points'],
  ['papers:read', 'Read papers'],
  ['papers:write', 'Change papers'],
  ['plugins:read', 'View plugins'],
  ['plugins:write', 'Enable or disable plugins'],
  ['progress:read', 'View study progress'],
  ['progress:write', 'Update study progress'],
  ['proposals:read', 'View Agent proposals'],
  ['settings:read', 'Read settings'],
  ['settings:write', 'Change settings'],
]

const KNOWN_SCOPES = new Set(SCOPE_LABELS.map(([scope]) => scope))

/** Kernel scopes covered by the phrase table. */
export const PERMISSION_SCOPES: readonly string[] = SCOPE_LABELS.map(([scope]) => scope)

/** Human phrases for a plugin's scopes in table order; unknown scopes stay as written. */
export function describePermissions(scopes: readonly string[], t: TFunction): string[] {
  const present = new Set(scopes)
  const seen = new Set<string>()
  const labels: string[] = []
  const add = (label: string) => {
    if (seen.has(label)) return
    seen.add(label)
    labels.push(label)
  }
  for (const [scope, key] of SCOPE_LABELS) {
    if (present.has(scope)) add(t(key))
  }
  for (const scope of scopes) {
    if (!KNOWN_SCOPES.has(scope)) add(scope)
  }
  return labels
}
