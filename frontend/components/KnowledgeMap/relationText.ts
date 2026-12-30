import type { TFunction } from 'i18next'
import type { RelationKind, RelationSource } from '../../services/api/knowledgeApi'

const SENTENCES: Record<RelationKind, string> = {
  prerequisite: '{{from}} is a prerequisite of {{to}}',
  contains: '{{from}} contains {{to}}',
  similar: '{{from}} is similar to {{to}}',
}

export const ERROR_TEXT = 'text-destructive'

/** One relation in words; `from` and `to` are terms, oriented as `RelationKind` defines. */
export function relationSentence(t: TFunction, kind: RelationKind, from: string, to: string): string {
  return t(SENTENCES[kind], { from, to })
}

/** Who drew the relation, with the model's confidence. */
export function relationOrigin(t: TFunction, source: RelationSource, confidence: number | null): string {
  return source === 'manual'
    ? t('Added by you')
    : t('Suggested by the model, confidence {{value}}%', { value: confidence ?? 0 })
}

/** The identity of a relation, for list keys and matching decisions. */
export function relationKey(ref: { kind: RelationKind; from_id: string; to_id: string }): string {
  return `${ref.kind}:${ref.from_id}:${ref.to_id}`
}
