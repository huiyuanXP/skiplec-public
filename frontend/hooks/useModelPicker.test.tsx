import { act, renderHook } from '@testing-library/react'
import { initReactI18next } from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocaleI18n } from '../test/localeI18n'
import type {
  ModelCatalogBlock,
  ModelCatalogModel,
  ModelCatalogSource,
  ModelDefaultEntry,
} from '../services/api'
import { automaticChoice } from '../lib/modelCatalog'
import { useModelPicker, type UseModelPickerOptions } from './useModelPicker'

const catalogState = vi.hoisted(() => ({
  sources: [] as ModelCatalogSource[],
  status: 'ready' as 'loading' | 'ready' | 'failed',
  error: null as string | null,
  refresh: vi.fn(),
}))

vi.mock('../contexts/ModelCatalogContext', () => ({
  useOptionalModelCatalog: () => catalogState,
}))

const defaultsState = vi.hoisted(() => ({
  current: null as {
    defaults: Record<string, ModelDefaultEntry> | null
    savingPurpose: string | null
    error: string | null
    saveDefault: ReturnType<typeof vi.fn>
  } | null,
}))

vi.mock('../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => defaultsState.current,
}))

const authState = vi.hoisted(() => ({ local: true }))

vi.mock('../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return authState.local
  },
}))

const testI18n = createLocaleI18n('en', initReactI18next)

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

function defaultEntry(overrides: Partial<ModelDefaultEntry> = {}): ModelDefaultEntry {
  return {
    profile_id: null,
    profile_name: null,
    endpoint_id: 'openrouter',
    model: 'gpt-x',
    thinking: '',
    source: 'saved',
    invalidated: null,
    ...overrides,
  }
}

function pickerProps(overrides: Partial<UseModelPickerOptions> = {}): UseModelPickerOptions {
  return { purpose: 'chat', selectedModel: '', ...overrides }
}

function renderPicker(overrides: Partial<UseModelPickerOptions> = {}) {
  return renderHook((props: UseModelPickerOptions) => useModelPicker(props), {
    initialProps: pickerProps(overrides),
  })
}

const SESSION_UNSUPPORTED_REASON =
  'Claude Code needs a newer Skiplec daemon to hold a conversation. Update Skiplec on the computer that runs the daemon and restart the daemon, or choose another model.'
const SESSION_UNSUPPORTED_REASON_ZH =
  'Claude Code 需要更新版本的 Skiplec daemon 才能对话。请在运行 daemon 的电脑上更新 Skiplec 并重启 daemon，或改选其他模型。'

beforeEach(async () => {
  vi.clearAllMocks()
  await testI18n.changeLanguage('en')
  catalogState.sources = []
  catalogState.status = 'ready'
  catalogState.error = null
  catalogState.refresh = vi.fn()
  defaultsState.current = {
    defaults: {},
    savingPurpose: null,
    error: null,
    saveDefault: vi.fn().mockResolvedValue(true),
  }
  authState.local = true
})

describe('useModelPicker', () => {
  it('lists equal model ids under each source and checks only the selected source', () => {
    catalogState.sources = [
      source({
        source: 'openrouter',
        label: 'OpenRouter',
        is_default: true,
        models: [model('gpt-x', 'GPT X')],
      }),
      source({
        source: 'agent:claude',
        provider_id: 'claude',
        endpoint_id: '',
        label: 'Claude Code',
        kind: 'agent',
        driver: '',
        models: [model('gpt-x', 'Shared GPT')],
      }),
    ]
    const { result } = renderPicker({
      purpose: 'note_generation',
      selectedModel: 'gpt-x',
      selectedProvider: 'agent:claude',
    })

    expect(result.current.groups.map((group) => group.source)).toEqual(['openrouter', 'agent:claude'])
    expect(result.current.groups[0]).toMatchObject({
      label: 'OpenRouter',
      isDefaultEndpoint: true,
      billing: 'api',
    })
    expect(result.current.groups[1]).toMatchObject({
      label: 'Claude Code',
      isDefaultEndpoint: false,
      billing: 'login',
    })
    expect(result.current.groups.map((group) => group.models.map((option) => option.key))).toEqual([
      ['openrouter\ngpt-x'],
      ['agent:claude\ngpt-x'],
    ])
    expect(result.current.groups.map((group) => group.models[0].isSelected)).toEqual([false, true])
    expect(result.current.sourceLabel).toBe('Claude Code')
  })

  it('translates the reason for an external Agent group blocked from Chat', async () => {
    await act(async () => {
      await testI18n.changeLanguage('zh')
    })
    catalogState.sources = [
      source({
        source: 'agent:claude',
        provider_id: 'claude',
        endpoint_id: '',
        label: 'Claude Code',
        kind: 'agent',
        driver: '',
        models: [
          model('sonnet', 'Sonnet', {
            chat: { code: 'sessions_unsupported', reason: SESSION_UNSUPPORTED_REASON },
          }),
        ],
      }),
    ]
    const { result } = renderPicker({ purpose: 'chat' })

    expect(result.current.groups).toHaveLength(1)
    expect(result.current.groups[0].reason).toBe(SESSION_UNSUPPORTED_REASON_ZH)
    expect(result.current.groups[0].models[0].reason).toBe(SESSION_UNSUPPORTED_REASON_ZH)
  })

  it('explains a selection whose source is unknown', () => {
    catalogState.sources = [source({ source: 'openrouter', label: 'OpenRouter', models: [model('gpt-x')] })]
    const { result } = renderPicker({ selectedModel: 'gpt-x' })

    expect(result.current.unavailable).toBe('Source unknown')
    expect(result.current.label).toBe('Source unknown')
    expect(result.current.modelName).toBeUndefined()
    expect(result.current.sourceLabel).toBe('')
    expect(result.current.unavailableNotice).toBe('Source unknown · gpt-x. Choose another model.')
  })

  it('explains a selection whose source is no longer in the catalog', () => {
    catalogState.sources = [source({ source: 'openrouter', label: 'OpenRouter', models: [model('gpt-x')] })]
    const { result } = renderPicker({ selectedModel: 'gpt-x', selectedProvider: 'gone' })

    expect(result.current.unavailable).toBe('Source removed')
    expect(result.current.label).toBe('Source removed')
    expect(result.current.sourceLabel).toBe('')
    expect(result.current.unavailableNotice).toBe('Source removed · gone / gpt-x. Choose another model.')
  })

  it('explains a selection whose source is disabled and omits the disabled source from choices', () => {
    catalogState.sources = [
      source({
        source: 'off',
        label: 'Off',
        usable: false,
        code: 'endpoint_disabled',
        reason: "Endpoint 'Off' is disabled. Enable it or choose another endpoint.",
        models: [model('gpt-x')],
      }),
    ]
    const { result } = renderPicker({ selectedModel: 'gpt-x', selectedProvider: 'off' })

    expect(result.current.groups).toEqual([])
    expect(result.current.unavailable).toBe('Source disabled')
    expect(result.current.label).toBe('Source disabled')
    expect(result.current.sourceLabel).toBe('Off')
    expect(result.current.unavailableNotice).toBe('Source disabled · Off / gpt-x. Choose another model.')
  })

  it('keeps a selection whose model disappeared from the catalog and explains why', () => {
    catalogState.sources = [source({ source: 'openrouter', label: 'OpenRouter', models: [model('other')] })]
    const { result } = renderPicker({ selectedModel: 'gone-model', selectedProvider: 'openrouter' })

    expect(result.current.unavailable).toBe('Model unavailable')
    expect(result.current.label).toBe('Model unavailable')
    expect(result.current.modelName).toBeUndefined()
    expect(result.current.unavailableNotice).toBe(
      'Model unavailable · OpenRouter / gone-model. Choose another model.',
    )
    expect(result.current.groups[0].models[0].isSelected).toBe(false)
  })

  it('does not call a selection unavailable while the catalog is loading', () => {
    catalogState.status = 'loading'
    catalogState.sources = []
    const { result } = renderPicker({ selectedModel: 'gpt-x', selectedProvider: 'openrouter' })

    expect(result.current.status).toBe('loading')
    expect(result.current.unavailable).toBeNull()
    expect(result.current.label).toBe('gpt-x')
    expect(result.current.unavailableNotice).toBeNull()
    expect(result.current.emptyLabel()).toBe('Loading...')
  })

  it('keeps an unavailable source while every search word matches its name', () => {
    const offline = "The Skiplec daemon is not running at http://host:17890 (ConnectError). Start it on the host with 'npm run -s skiplec -- daemon start'."
    catalogState.sources = [
      source({
        source: 'agent:claude',
        provider_id: 'claude',
        endpoint_id: '',
        label: 'Claude Code',
        kind: 'agent',
        driver: '',
        usable: false,
        code: 'provider_unavailable',
        reason: offline,
        models: [],
      }),
    ]
    const { result } = renderPicker()

    expect(result.current.groups).toHaveLength(1)
    expect(result.current.groups[0].reason).toBe(offline)
    expect(result.current.groups[0].models).toEqual([])
    act(() => result.current.setQuery('claude'))
    expect(result.current.groups).toHaveLength(1)
    expect(result.current.groups[0]).toMatchObject({ label: 'Claude Code', reason: offline, models: [] })
    act(() => result.current.setQuery('claude other'))
    expect(result.current.groups).toEqual([])
  })

  it('says that a usable source has no chosen models', () => {
    catalogState.sources = [source({ source: 'openrouter' })]
    expect(renderPicker().result.current.groups[0].reason).toBe('No models chosen from this source yet.')
  })

  it('lets an external Agent be set as default with its thinking', async () => {
    catalogState.sources = [
      source({
        source: 'agent:claude',
        provider_id: 'claude',
        endpoint_id: '',
        label: 'Claude Code',
        kind: 'agent',
        driver: '',
        models: [model('sonnet', 'Sonnet')],
      }),
    ]
    const { result } = renderPicker({
      purpose: 'note_generation',
      selectedModel: 'sonnet',
      selectedProvider: 'agent:claude',
      selectedThinking: 'high',
    })

    expect(result.current.canSetDefault).toBe(true)
    let saved = false
    await act(async () => {
      saved = await result.current.setDefault()
    })
    expect(saved).toBe(true)
    expect(defaultsState.current?.saveDefault).toHaveBeenCalledWith(
      'note_generation',
      'agent:claude',
      'sonnet',
      'high',
    )
  })

  it('turns off setting the default when the saved default matches source, model and thinking', () => {
    catalogState.sources = [source({ source: 'openrouter', models: [model('gpt-x')] })]
    defaultsState.current = {
      defaults: { chat: defaultEntry({ thinking: 'high' }) },
      savingPurpose: null,
      error: null,
      saveDefault: vi.fn(),
    }
    const { result, rerender } = renderPicker({
      selectedModel: 'gpt-x',
      selectedProvider: 'openrouter',
      selectedThinking: 'high',
    })
    expect(result.current.canSetDefault).toBe(false)

    rerender(pickerProps({ selectedModel: 'gpt-x', selectedProvider: 'openrouter', selectedThinking: 'low' }))
    expect(result.current.canSetDefault).toBe(true)
  })

  it('hides setting the default when the caller turns it off', () => {
    catalogState.sources = [source({ source: 'openrouter', models: [model('gpt-x')] })]
    const { result } = renderPicker({
      selectedModel: 'gpt-x',
      selectedProvider: 'openrouter',
      showSetDefault: false,
    })
    expect(result.current.canSetDefault).toBe(false)
  })

  it('reports a failed catalog load and retries', () => {
    catalogState.status = 'failed'
    catalogState.error = 'catalog offline'
    const { result } = renderPicker()

    expect(result.current.status).toBe('failed')
    expect(result.current.loadProblem).toBe('catalog offline')
    expect(result.current.label).toBe('Select Model')
    expect(result.current.emptyLabel()).toBe('catalog offline')
    act(() => result.current.retry())
    expect(catalogState.refresh).toHaveBeenCalledOnce()

    catalogState.status = 'failed'
    catalogState.error = null
    const fallback = renderPicker()
    expect(fallback.result.current.loadProblem).toBe('Failed to load models')
  })

  it('explains a saved default invalidated by its missing source', () => {
    catalogState.sources = [source({ source: 'openrouter', label: 'OpenRouter', models: [model('gpt-x')] })]
    defaultsState.current = {
      defaults: {
        chat: defaultEntry({
          endpoint_id: 'gone',
          model: 'm1',
          invalidated: {
            profile_id: 'p1',
            profile_name: 'Profile One',
            endpoint_id: 'gone',
            model: 'm1',
            reason: 'endpoint_missing',
          },
        }),
      },
      savingPurpose: null,
      error: null,
      saveDefault: vi.fn(),
    }
    const { result } = renderPicker({ selectedModel: 'm1', selectedProvider: 'gone' })

    expect(result.current.defaultInvalidatedNotice).toBe(
      'Saved default Profile One / m1 is unavailable (Source removed). Choose another model.',
    )
    expect(result.current.unavailableNotice).toBeNull()
  })

  it('explains an unavailable selection that is not the invalidated saved default', () => {
    catalogState.sources = [
      source({ source: 'openrouter', label: 'OpenRouter', models: [model('gpt-x')] }),
      source({
        source: 'off',
        label: 'Off',
        usable: false,
        code: 'endpoint_disabled',
        reason: "Endpoint 'Off' is disabled. Enable it or choose another endpoint.",
        models: [model('gpt-y')],
      }),
    ]
    defaultsState.current = {
      defaults: {
        chat: defaultEntry({
          endpoint_id: 'gone',
          model: 'm1',
          invalidated: {
            profile_id: 'p1',
            profile_name: 'Profile One',
            endpoint_id: 'gone',
            model: 'm1',
            reason: 'endpoint_missing',
          },
        }),
      },
      savingPurpose: null,
      error: null,
      saveDefault: vi.fn(),
    }
    const { result } = renderPicker({ selectedModel: 'gpt-y', selectedProvider: 'off' })

    expect(result.current.unavailable).toBe('Source disabled')
    expect(result.current.unavailableNotice).toBe('Source disabled · Off / gpt-y. Choose another model.')
    expect(result.current.defaultInvalidatedNotice).toBe(
      'Saved default Profile One / m1 is unavailable (Source removed). Choose another model.',
    )
  })

  it('reports a failed default save', async () => {
    catalogState.sources = [source({ source: 'openrouter', models: [model('gpt-x')] })]
    defaultsState.current = {
      defaults: {},
      savingPurpose: null,
      error: 'Model is not allowed for this purpose',
      saveDefault: vi.fn().mockResolvedValue(false),
    }
    const { result } = renderPicker({ selectedModel: 'gpt-x', selectedProvider: 'openrouter' })

    let saved = true
    await act(async () => {
      saved = await result.current.setDefault()
    })
    expect(saved).toBe(false)
    expect(result.current.saveError).toBe('Model is not allowed for this purpose')
  })
})

describe('automaticChoice', () => {
  it('picks the first usable Endpoint model that serves the purpose', () => {
    const catalog = [
      source({
        source: 'blocked',
        models: [
          model('blocked-model', 'blocked-model', {
            chat: { code: 'sessions_unsupported', reason: SESSION_UNSUPPORTED_REASON },
          }),
        ],
      }),
      source({
        source: 'agent:claude',
        provider_id: 'claude',
        endpoint_id: '',
        kind: 'agent',
        driver: '',
        models: [model('sonnet')],
      }),
      source({ source: 'openrouter', models: [model('gpt-x')] }),
    ]
    expect(automaticChoice(catalog, 'chat')).toEqual({ model: 'gpt-x', provider: 'openrouter' })
  })

  it('returns null when only external Agents offer a model', () => {
    const catalog = [
      source({
        source: 'agent:claude',
        provider_id: 'claude',
        endpoint_id: '',
        kind: 'agent',
        driver: '',
        models: [model('sonnet')],
      }),
    ]
    expect(automaticChoice(catalog, 'chat')).toBeNull()
  })
})
