import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelCatalogSource, ModelDefaultEntry } from '../services/api'
import { createLocaleI18n } from '../test/localeI18n'

const authMode = vi.hoisted(() => ({ local: true }))

vi.mock('../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return authMode.local
  },
}))

import {
  agentProviderId,
  invalidatedDefaultNotice,
  isAgentSource,
  retainedInvalidatedDefault,
} from './endpointState'

function invalidated(overrides: Partial<NonNullable<ModelDefaultEntry['invalidated']>> = {}): ModelDefaultEntry {
  return {
    profile_id: null,
    profile_name: null,
    endpoint_id: 'open',
    model: 'fallback',
    source: 'fallback',
    invalidated: {
      profile_id: 'p1',
      profile_name: 'Codex Fast',
      endpoint_id: 'agent:codex',
      model: 'gpt-5-codex',
      reason: 'provider_unavailable',
      ...overrides,
    },
  }
}

beforeEach(() => {
  authMode.local = true
})

describe('agent sources', () => {
  it('recognizes only the agent: prefix and extracts the provider id', () => {
    expect(isAgentSource('agent:codex')).toBe(true)
    expect(isAgentSource('codex')).toBe(false)
    expect(isAgentSource('')).toBe(false)
    expect(isAgentSource(undefined)).toBe(false)
    expect(agentProviderId('agent:acp/custom')).toBe('acp/custom')
  })
})

describe('retainedInvalidatedDefault', () => {
  it('keeps a missing or disabled endpoint default selected', () => {
    expect(retainedInvalidatedDefault(invalidated({ endpoint_id: 'open', reason: 'endpoint_missing' }))).not.toBeNull()
    expect(retainedInvalidatedDefault(invalidated({ endpoint_id: 'open', reason: 'endpoint_disabled' }))).not.toBeNull()
    expect(retainedInvalidatedDefault({ ...invalidated(), invalidated: null })).toBeNull()
  })

  it('keeps an unavailable agent default selected in the self-hosted edition', () => {
    for (const reason of ['provider_unavailable', 'model_unavailable', 'provider_unsupported'] as const) {
      expect(retainedInvalidatedDefault(invalidated({ reason }))).toMatchObject({
        endpoint_id: 'agent:codex',
        model: 'gpt-5-codex',
        reason,
      })
    }
  })

  it('keeps an endpoint default selected after its model is deselected in the self-hosted edition', () => {
    const entry = invalidated({ endpoint_id: 'open', reason: 'model_unavailable' })
    expect(retainedInvalidatedDefault(entry)).not.toBeNull()
    authMode.local = false
    expect(retainedInvalidatedDefault(entry)).toBeNull()
  })

  it('lets a hosted edition agent default fall back to the automatic choice', () => {
    authMode.local = false
    expect(retainedInvalidatedDefault(invalidated({ reason: 'provider_unavailable' }))).toBeNull()
    expect(retainedInvalidatedDefault(invalidated({ reason: 'endpoint_missing', endpoint_id: 'open' }))).not.toBeNull()
  })

  it('leaves a non-agent provider failure on the automatic choice in self-hosted mode', () => {
    authMode.local = true
    expect(retainedInvalidatedDefault(invalidated({ endpoint_id: 'open', reason: 'provider_unavailable' }))).toBeNull()
  })
})

const DAEMON_OFFLINE =
  "The Skiplec daemon is not running at http://host.docker.internal:17890 (connection refused). Start it on the host with 'npm run -s skiplec -- daemon start'."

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

function notice(lng: 'en' | 'zh', entry: ModelDefaultEntry, catalog: Parameters<typeof invalidatedDefaultNotice>[3] = {}) {
  const { t } = createLocaleI18n(lng)
  return invalidatedDefaultNotice(entry, t, undefined, catalog)
}

describe('invalidatedDefaultNotice', () => {
  const offlineCatalog = [
    source({
      source: 'agent:claude',
      provider_id: 'claude',
      endpoint_id: '',
      label: 'Claude Code',
      kind: 'agent',
      driver: '',
      usable: false,
      code: 'provider_unavailable',
      reason: DAEMON_OFFLINE,
    }),
  ]

  it('uses the catalog reason and start command when the daemon is offline in English', () => {
    const entry = invalidated({
      profile_name: 'Claude',
      endpoint_id: 'agent:claude',
      model: 'claude-haiku-5-5',
      reason: 'provider_unavailable',
    })
    expect(notice('en', entry, { purpose: 'chat', sources: offlineCatalog, catalogReady: true })).toBe(
      `Saved default Claude / claude-haiku-5-5 is unavailable: ${DAEMON_OFFLINE}`,
    )
  })

  it('uses the catalog reason and start command when the daemon is offline in Chinese', () => {
    const entry = invalidated({
      profile_name: 'Claude',
      endpoint_id: 'agent:claude',
      model: 'claude-haiku-5-5',
      reason: 'provider_unavailable',
    })
    expect(notice('zh', entry, { purpose: 'chat', sources: offlineCatalog, catalogReady: true })).toBe(
      '已保存的默认值 Claude / claude-haiku-5-5 不可用：Skiplec daemon 未在 http://host.docker.internal:17890 运行（connection refused）。请在宿主机运行 npm run -s skiplec -- daemon start 启动它。',
    )
  })

  it('keeps the code phrase and asks for another model when the endpoint was removed in English', () => {
    const entry = invalidated({ endpoint_id: 'gone', model: 'm1', reason: 'endpoint_missing' })
    expect(notice('en', entry, { purpose: 'chat', sources: [], catalogReady: false })).toBe(
      'Saved default Codex Fast / m1 is unavailable (Endpoint removed). Choose another model.',
    )
  })

  it('keeps the code phrase and asks for another model when the endpoint was removed in Chinese', () => {
    const entry = invalidated({ endpoint_id: 'gone', model: 'm1', reason: 'endpoint_missing' })
    expect(notice('zh', entry, { purpose: 'chat', sources: [], catalogReady: false })).toBe(
      '已保存的默认值 Codex Fast / m1 不可用（Endpoint 已移除）。请选择其他模型。',
    )
  })

  it('keeps the automatic default suffix when the default is not retained', () => {
    authMode.local = false
    const entry = invalidated({ endpoint_id: 'open', model: 'm1', reason: 'provider_unavailable' })
    expect(notice('en', entry, { purpose: 'chat', sources: [], catalogReady: false })).toBe(
      'Saved default Codex Fast / m1 is unavailable (Provider unavailable). Using the automatic default.',
    )
  })
})
