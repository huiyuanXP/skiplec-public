import { describe, expect, it } from 'vitest'
import type { ModelCatalogBlock, ModelCatalogModel, ModelCatalogSource } from '../services/api'
import {
  findModel,
  findSource,
  hasUsableModel,
  modelBlock,
  searchSources,
  selectableSources,
} from './modelCatalog'

function model(id: string, label = id, blocked: Record<string, ModelCatalogBlock> = {}): ModelCatalogModel {
  return { id, label, thinking_options: [], blocked }
}

function source(overrides: Partial<ModelCatalogSource> & Pick<ModelCatalogSource, 'source'>): ModelCatalogSource {
  return {
    provider_id: 'pi',
    endpoint_id: overrides.source,
    label: overrides.source,
    kind: 'endpoint',
    driver: 'openai_chat',
    is_default: false,
    usable: true,
    code: '',
    reason: '',
    models: [],
    ...overrides,
  }
}

const openrouter = source({
  source: 'openrouter',
  label: 'OpenRouter',
  models: [
    model('gpt-x', 'GPT X', { slide_parsing: { code: 'vision_unsupported', reason: 'No image input' } }),
    model('claude-x', 'Claude X'),
  ],
})
const claudeAgent = source({
  source: 'agent:claude',
  provider_id: 'claude',
  endpoint_id: '',
  label: 'Claude Code',
  kind: 'agent',
  driver: '',
  models: [model('gpt-x', 'Shared GPT'), model('sonnet', 'Sonnet')],
})
const disabledEndpoint = source({
  source: 'off-endpoint',
  usable: false,
  code: 'endpoint_disabled',
  reason: 'Endpoint disabled',
  models: [model('m1')],
})
const disabledProvider = source({
  source: 'agent:off',
  kind: 'agent',
  driver: '',
  endpoint_id: '',
  usable: false,
  code: 'provider_disabled',
  reason: 'Provider disabled',
  models: [model('m2')],
})
const keylessEndpoint = source({
  source: 'keyless',
  usable: false,
  code: 'endpoint_key_missing',
  reason: 'API key missing',
})

const catalog = [openrouter, claudeAgent, disabledEndpoint, disabledProvider, keylessEndpoint]

describe('findSource and findModel', () => {
  it('looks up equal model ids under their own source', () => {
    expect(findModel(catalog, 'openrouter', 'gpt-x')?.label).toBe('GPT X')
    expect(findModel(catalog, 'agent:claude', 'gpt-x')?.label).toBe('Shared GPT')
  })

  it('returns null for a source or model the catalog does not list', () => {
    expect(findSource(catalog, 'missing')).toBeNull()
    expect(findModel(catalog, 'openrouter', 'missing')).toBeNull()
    expect(findModel(catalog, 'missing', 'gpt-x')).toBeNull()
  })
})

describe('modelBlock', () => {
  it('asks the user to choose a source when the saved source is empty', () => {
    expect(modelBlock(catalog, 'chat', '', 'gpt-x')).toEqual({
      code: 'source_unknown',
      reason: 'The model source is unknown.',
    })
  })

  it('reports a source the catalog no longer lists', () => {
    expect(modelBlock(catalog, 'chat', 'gone', 'gpt-x')).toEqual({
      code: 'source_missing',
      reason: 'The model source is not in the model catalog.',
    })
  })

  it('uses the source code and reason while the source is unusable', () => {
    expect(modelBlock(catalog, 'chat', 'keyless', 'gpt-x')).toEqual({
      code: 'endpoint_key_missing',
      reason: 'API key missing',
    })
  })

  it('reports a model the source does not offer', () => {
    expect(modelBlock(catalog, 'chat', 'openrouter', 'absent')?.code).toBe('model_unavailable')
  })

  it('returns the purpose block and null for a supported purpose', () => {
    expect(modelBlock(catalog, 'slide_parsing', 'openrouter', 'gpt-x')).toEqual({
      code: 'vision_unsupported',
      reason: 'No image input',
    })
    expect(modelBlock(catalog, 'chat', 'openrouter', 'gpt-x')).toBeNull()
  })
})

describe('searchSources', () => {
  it('finds matching models across sources and drops sources without one', () => {
    const results = searchSources(catalog, 'gpt')
    expect(results.map((entry) => entry.source)).toEqual(['openrouter', 'agent:claude'])
    expect(results[0].models.map((item) => item.id)).toEqual(['gpt-x'])
    expect(results[1].models.map((item) => item.id)).toEqual(['gpt-x'])
  })

  it('requires every word to match a model id or label or the source label', () => {
    expect(searchSources(catalog, 'openrouter claude').map((entry) => [entry.source, ...entry.models.map((item) => item.id)]))
      .toEqual([['openrouter', 'claude-x']])
    expect(searchSources(catalog, 'claude code').map((entry) => entry.source)).toEqual(['agent:claude'])
  })

  it('keeps every model for an empty query and nothing for an unmatched query', () => {
    expect(searchSources(catalog, '   ')).toEqual(catalog)
    expect(searchSources(catalog, 'nothing-here')).toEqual([])
  })

  it('keeps an unusable source when every word matches its name', () => {
    const offline = source({
      source: 'agent:offline',
      provider_id: 'claude',
      endpoint_id: '',
      label: 'Claude Code',
      kind: 'agent',
      driver: '',
      usable: false,
      code: 'provider_unavailable',
      reason: 'The daemon is not running.',
      models: [],
    })
    expect(searchSources([offline], 'claude')).toEqual([offline])
    expect(searchSources([offline], 'claude code')).toEqual([offline])
    expect(searchSources([offline], 'claude codex')).toEqual([])
    expect(searchSources([keylessEndpoint], 'keyless')).toEqual([keylessEndpoint])
  })

  it('drops a usable source whose models do not match', () => {
    const empty = source({ source: 'empty', label: 'Empty Source' })
    expect(searchSources([empty], 'empty')).toEqual([])
    expect(searchSources([openrouter], 'keyless')).toEqual([])
  })
})

describe('selectableSources', () => {
  it('drops disabled endpoints and providers and keeps other sources', () => {
    expect(selectableSources(catalog).map((entry) => entry.source)).toEqual([
      'openrouter',
      'agent:claude',
      'keyless',
    ])
  })
})

describe('hasUsableModel', () => {
  it('is true only when a usable source offers a model', () => {
    expect(hasUsableModel([openrouter])).toBe(true)
    expect(hasUsableModel([disabledEndpoint])).toBe(false)
    expect(hasUsableModel([source({ source: 'empty', models: [] })])).toBe(false)
    expect(hasUsableModel([disabledEndpoint, keylessEndpoint])).toBe(false)
  })
})
