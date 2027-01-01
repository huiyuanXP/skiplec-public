import { createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { ModelDefaultEntry } from '../../services/api'
import { DefaultModelsSettings } from './DefaultModelsSettings'

createLocaleI18n('zh', initReactI18next)

const state = vi.hoisted(() => ({
  error: '' as string,
  defaults: null as Record<string, ModelDefaultEntry> | null,
}))
vi.mock('../../contexts/EndpointConfigContext', () => ({ useEndpointConfig: () => ({ endpoints: [] }) }))
vi.mock('../../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => ({
    defaults: state.defaults,
    loading: false,
    error: state.error || null,
    savingPurpose: null,
    refreshDefaults: vi.fn(),
    saveDefault: vi.fn(),
    saveProfileDefault: vi.fn(),
  }),
}))

beforeEach(() => {
  state.error = ''
  state.defaults = null
})

it.each([
  ['Model unavailable', '模型不可用。请选择其他模型。'],
  ['upstream: pool closed', 'upstream: pool closed'],
])('localizes default model errors (%s)', (defaults, expected) => {
  state.error = defaults
  render(<DefaultModelsSettings />)

  expect(screen.getByRole('alert')).toHaveTextContent(expected)
})

it('names the user-named profile a default comes from', () => {
  state.defaults = {
    chat: {
      profile_id: 'p1',
      profile_name: 'Fast',
      endpoint_id: 'main',
      model: 'm1',
      thinking: '',
      source: 'saved',
      invalidated: null,
    },
  }
  render(<DefaultModelsSettings />)

  expect(screen.getByText('来自 Profile「Fast」')).toBeInTheDocument()
})

it('keeps an auto-created profile unnamed', () => {
  state.defaults = {
    chat: {
      profile_id: 'p1',
      profile_name: 'm1',
      endpoint_id: 'main',
      model: 'm1',
      thinking: '',
      source: 'saved',
      invalidated: null,
    },
  }
  render(<DefaultModelsSettings />)

  expect(screen.queryByText(/来自 Profile/)).not.toBeInTheDocument()
})

it('shows why a saved default was invalidated with a short phrase', () => {
  state.defaults = {
    chat: {
      profile_id: 'p-old',
      profile_name: '旧配置',
      endpoint_id: 'gone',
      model: 'gone-model',
      thinking: '',
      source: 'fallback',
      invalidated: {
        profile_id: 'p-old',
        profile_name: '旧配置',
        endpoint_id: 'gone',
        model: 'gone-model',
        reason: 'endpoint_missing',
      },
    },
  }
  render(<DefaultModelsSettings />)

  expect(screen.getByTestId('default-invalidated-chat')).toHaveTextContent(
    '已保存的默认值 旧配置 / gone-model 不可用（Endpoint 已移除）。请选择其他模型。',
  )
})
