import { describe, expect, it, vi } from 'vitest'
import {
  MAX_ENDPOINT_MODELS,
  ENDPOINT_PRESETS,
  addModelId,
  emptyForm,
  formFromPreset,
  formFromEndpoint,
  endpointFormChanged,
  maskedKey,
  toRequest,
  needsKeyDecision,
  validateForm,
  withModelIds,
} from './endpointForm'

describe('endpointFormChanged', () => {
  const initial = { ...emptyForm, model_ids: ['a', 'b'] }

  it('compares model ids in order and by value', () => {
    expect(endpointFormChanged({ ...initial, model_ids: ['a', 'b'] }, initial)).toBe(false)
    expect(endpointFormChanged({ ...initial, model_ids: ['b', 'a'] }, initial)).toBe(true)
    expect(endpointFormChanged({ ...initial, model_ids: ['a'] }, initial)).toBe(true)
  })

  it('tracks edits even when they share the same request representation', () => {
    expect(endpointFormChanged({ ...initial, display_name: ' ' }, initial)).toBe(true)
    expect(endpointFormChanged({ ...initial, clearApiKey: true }, initial)).toBe(true)
  })
})

describe('addModelId', () => {
  it('appends a trimmed id', () => {
    expect(addModelId(['a'], '  b  ')).toEqual({ modelIds: ['a', 'b'], error: null })
  })

  it.each([
    ['   ', 'empty'],
    ['a', 'duplicate'],
    ['x'.repeat(257), 'too-long'],
  ])('refuses %j as %s', (raw, error) => {
    expect(addModelId(['a'], raw)).toEqual({ modelIds: ['a'], error })
  })

  it('refuses the id after the limit', () => {
    const full = Array.from({ length: MAX_ENDPOINT_MODELS }, (_, index) => `m${index}`)
    expect(addModelId(full, 'extra')).toEqual({ modelIds: full, error: 'limit' })
  })
})

describe('withModelIds', () => {
  it('moves the default model to the first remaining id when the default is removed', () => {
    const form = { ...emptyForm, model_ids: ['a', 'b'], default_model: 'a' }
    expect(withModelIds(form, ['b']).default_model).toBe('b')
    expect(withModelIds(form, []).default_model).toBe('')
    expect(withModelIds(form, ['b', 'a']).default_model).toBe('a')
  })
})

describe('endpoint templates', () => {
  it('prefills only the selected service and its protocol', () => {
    expect(ENDPOINT_PRESETS.map((item) => item.label)).toEqual([
      'OpenAI', 'Anthropic', 'Gemini', 'Ollama', 'DMXAPI', 'New API', 'Mistral', 'Codex proxy',
      'Local Whisper server',
    ])
    for (const preset of ENDPOINT_PRESETS) {
      const form = formFromPreset(preset, [])
      expect(form.endpoint_id).toMatch(new RegExp(`^${preset.id}-[a-f0-9]{8}$`))
      expect(form.driver).toBe(preset.label === 'Codex proxy' ? 'openai_responses' : 'openai_chat')
      expect(form.base_url).toBe(preset.base_url)
    }
    expect(ENDPOINT_PRESETS.find((preset) => preset.id === 'mistral')?.base_url).toBe('https://api.mistral.ai/v1')
    expect(ENDPOINT_PRESETS.find((preset) => preset.id === 'whisper')).toMatchObject({
      label: 'Local Whisper server',
      base_url: 'http://host.docker.internal:8000/v1',
    })
    expect(ENDPOINT_PRESETS.map(({ id }) => id)).toEqual([
      'openai', 'anthropic', 'gemini', 'ollama', 'dmxapi', 'newapi', 'mistral', 'codex-proxy', 'whisper',
    ])
  })

  it('uses the official DMXAPI base URL and known service or local hosts', () => {
    const hosts = [
      'api.openai.com',
      'api.anthropic.com',
      'generativelanguage.googleapis.com',
      'host.docker.internal',
      'www.dmxapi.cn',
      'api.mistral.ai',
    ]
    expect(ENDPOINT_PRESETS.find(({ id }) => id === 'dmxapi')?.base_url).toBe('https://www.dmxapi.cn/v1')
    for (const preset of ENDPOINT_PRESETS) {
      if (preset.id === 'newapi') expect(preset.base_url).toBe('')
      else expect(hosts).toContain(new URL(preset.base_url).hostname)
    }
  })

  it('preserves the address of a saved dmxapi connection when editing', () => {
    const stored = {
      ...emptyForm,
      endpoint_id: 'dmxapi',
      display_name: 'My gateway',
      base_url: 'https://gateway.example.test/v1',
      max_output_tokens: 4096,
      is_active: true,
      is_system: false,
      api_key_configured: true,
    }
    const form = formFromEndpoint(stored)
    expect(form.base_url).toBe(stored.base_url)
    expect(toRequest(form, true).base_url).toBe(stored.base_url)
  })

  it('pads the random suffix and retries a collision with an existing id', () => {
    const random = vi.spyOn(crypto, 'getRandomValues')
      .mockReturnValueOnce(new Uint32Array([1]))
      .mockReturnValueOnce(new Uint32Array([10]))
    try {
      expect(formFromPreset(null, ['endpoint-00000001']).endpoint_id).toBe('endpoint-0000000a')
    } finally {
      random.mockRestore()
    }
  })
})

describe('validateForm', () => {
  const valid = { ...emptyForm, endpoint_id: 'mine', display_name: 'Mine', base_url: 'https://api.test/v1' }

  it('accepts a complete form', () => {
    expect(validateForm(valid, false)).toBeNull()
  })

  it('requires a base URL except for the hosted administrator', () => {
    expect(validateForm({ ...valid, base_url: '' }, false)).toBe('Base URL is required.')
    expect(validateForm({ ...valid, base_url: '' }, true)).toBeNull()
  })

  it.each(['ftp://x.test', 'not a url', 'javascript:alert(1)'])('rejects base URL %j', (baseUrl) => {
    expect(validateForm({ ...valid, base_url: baseUrl }, false)).toBe('Base URL must use http:// or https://.')
  })

  it('rejects a models endpoint that is not http(s)', () => {
    expect(validateForm({ ...valid, models_url: 'file:///etc/passwd' }, false)).toBe(
      'Models endpoint must use http:// or https://.',
    )
  })

  it('preserves the stored default when editing just the key before models are selected', () => {
    const form = { ...valid, default_model: 'openrouter/auto', api_key: 'fake' }
    expect(toRequest(form, false).default_model).toBe('openrouter/auto')
    expect(toRequest(withModelIds(form, ['m']), false).default_model).toBe('m')
  })

  it('requires a name for a custom endpoint', () => {
    expect(validateForm({ ...valid, display_name: ' ' }, false)).toBe('Display name cannot be empty.')
  })

  it('keeps the stored key when the key field is blank and no clear is requested', () => {
    const form = { ...valid, api_key: '' }
    expect(toRequest(form, false).api_key).toBeUndefined()
  })

  it('sends an empty key only when the stored key is explicitly cleared', () => {
    expect(toRequest({ ...valid, clearApiKey: true }, false).api_key).toBe('')
    expect(toRequest({ ...valid, clearApiKey: false, api_key: 'sk-new' }, false).api_key).toBe('sk-new')
  })

  it.each([
    ['https://api.test:443/v2', false],
    ['https://api.test:8443/v1', true],
    ['http://api.test/v1', true],
    ['https://other.test/v1', true],
    ['', true],
  ] as const)('checks stored keys against the origin of %s', (base_url, expected) => {
    const stored = {
      ...valid, is_active: true, is_system: false, max_output_tokens: 100, api_key_configured: true,
    }
    const form = { ...valid, base_url }
    expect(needsKeyDecision(form, stored)).toBe(expected)
    expect(needsKeyDecision({ ...form, api_key: 'fake' }, stored)).toBe(false)
    expect(needsKeyDecision({ ...form, clearApiKey: true }, stored)).toBe(false)
    expect(needsKeyDecision(form, { ...stored, api_key_configured: false })).toBe(false)
  })
})

describe('max output tokens', () => {
  it('round-trips the administrator cap as a number and omits a blank field', () => {
    const endpoint = {
      endpoint_id: 'builtin',
      display_name: '内置',
      driver: 'openai_chat' as const,
      base_url: 'https://platform.test/v1',
      models_url: '',
      default_model: 'm1',
      model_ids: ['m1'],
      max_output_tokens: 4096,
      is_active: true,
      is_system: true,
      api_key_configured: true,
    }
    const form = formFromEndpoint(endpoint)
    expect(form.max_output_tokens).toBe('4096')
    expect(toRequest(form, true).max_output_tokens).toBe(4096)
    expect(toRequest({ ...form, max_output_tokens: '' }, true).max_output_tokens).toBeUndefined()

    const valid = { ...emptyForm, endpoint_id: 'mine', display_name: 'Mine', base_url: 'https://api.test/v1' }
    for (const value of ['0', '-1', '1.5', '1000001', 'abc']) {
      expect(validateForm({ ...valid, max_output_tokens: value }, true)).toMatch(/Max output tokens/)
    }
    expect(validateForm({ ...valid, max_output_tokens: '1' }, true)).toBeNull()
    expect(validateForm({ ...valid, max_output_tokens: '1000000' }, true)).toBeNull()
  })
})

describe('maskedKey', () => {
  it('shows only the stored suffix', () => {
    expect(maskedKey('abcd')).toBe('••••abcd')
    expect(maskedKey(undefined)).toBe('••••')
  })
})
