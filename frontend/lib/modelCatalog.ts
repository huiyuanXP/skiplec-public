import type { ModelCatalogBlock, ModelCatalogModel, ModelCatalogSource } from '../services/api'
import { explainError, type ProviderErrorTranslate } from './providerErrors'

export type ModelCatalogSources = readonly ModelCatalogSource[]

/** The catalog source with this `source` id, or null when the server no longer lists it. */
export function findSource(sources: ModelCatalogSources, source: string): ModelCatalogSource | null {
  return sources.find((entry) => entry.source === source) ?? null
}

/** The model under one source; equal model ids on different sources stay distinct. */
export function findModel(
  sources: ModelCatalogSources,
  source: string,
  model: string,
): ModelCatalogModel | null {
  const entry = findSource(sources, source)
  return entry?.models.find((item) => item.id === model) ?? null
}

/** Why a saved `(source, model)` cannot serve a purpose, or null when it can. */
export function modelBlock(
  sources: ModelCatalogSources,
  purpose: string,
  source: string,
  model: string,
): ModelCatalogBlock | null {
  if (!source) return { code: 'source_unknown', reason: 'The model source is unknown.' }
  const entry = findSource(sources, source)
  if (!entry) return { code: 'source_missing', reason: 'The model source is not in the model catalog.' }
  if (!entry.usable) return { code: entry.code, reason: entry.reason }
  const item = entry.models.find((candidate) => candidate.id === model)
  if (!item) return { code: 'model_unavailable', reason: 'This source does not offer the model.' }
  return item.blocked[purpose] ?? null
}

/** The localized reason a model cannot be used: a short phrase or a full sentence. */
export function explainBlock(block: ModelCatalogBlock, t: ProviderErrorTranslate): string {
  switch (block.code) {
    case 'source_unknown':
      return t('Source unknown')
    case 'source_missing':
      return t('Source removed')
    case 'endpoint_disabled':
    case 'provider_disabled':
      return t('Source disabled')
    case 'model_unavailable':
      return t('Model unavailable')
    default:
      return block.reason ? explainError(block.reason, t) : t('Provider unavailable')
  }
}

/** `explainBlock` as a notice; a short phrase is followed by what to do next. */
export function blockNotice(block: ModelCatalogBlock, t: ProviderErrorTranslate): string {
  const reason = explainBlock(block, t)
  return /[.。]$/.test(reason) ? reason : `${reason} · ${t('Choose another model.')}`
}

/**
 * Sources whose models match every whitespace-separated word of `query`.
 * Each word matches a model id, a model label or the source label; an unusable source stays when every
 * word matches its label so its reason remains visible. Usable sources without a matching model drop out.
 */
export function searchSources(sources: ModelCatalogSources, query: string): ModelCatalogSource[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return [...sources]
  const results: ModelCatalogSource[] = []
  for (const entry of sources) {
    const sourceLabel = entry.label.toLowerCase()
    const models = entry.models.filter((item) => {
      const id = item.id.toLowerCase()
      const label = item.label.toLowerCase()
      return terms.every((term) => sourceLabel.includes(term) || id.includes(term) || label.includes(term))
    })
    if (models.length > 0) results.push({ ...entry, models })
    else if (!entry.usable && terms.every((term) => sourceLabel.includes(term))) {
      results.push({ ...entry, models: [] })
    }
  }
  return results
}

/** Sources offered as choices; disabled ones stay in the catalog only to explain saved selections. */
export function selectableSources(sources: ModelCatalogSources): ModelCatalogSource[] {
  return sources.filter((entry) => entry.code !== 'endpoint_disabled' && entry.code !== 'provider_disabled')
}

/** True when some source is usable and offers at least one model. */
export function hasUsableModel(sources: ModelCatalogSources): boolean {
  return sources.some((entry) => entry.usable && entry.models.length > 0)
}

/**
 * The model an untouched picker starts on: the first Endpoint model in catalog order that can serve
 * `purpose`. External Agents stay out of automatic selection so a task never silently spends login quota.
 */
export function automaticChoice(
  sources: ModelCatalogSources,
  purpose: string,
): { model: string; provider: string } | null {
  for (const entry of sources) {
    if (entry.kind !== 'endpoint' || !entry.usable) continue
    const model = entry.models.find((item) => !item.blocked[purpose])
    if (model) return { model: model.id, provider: entry.source }
  }
  return null
}
