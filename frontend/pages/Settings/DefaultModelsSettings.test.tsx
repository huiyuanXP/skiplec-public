import { createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { DefaultModelsSettings } from './DefaultModelsSettings'

createLocaleI18n('zh', initReactI18next)

const errors = vi.hoisted(() => ({ defaults: '', profiles: '' }))
vi.mock('../../contexts/EndpointConfigContext', () => ({ useEndpointConfig: () => ({ endpoints: [] }) }))
vi.mock('../../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => ({ error: errors.defaults || null }),
}))
vi.mock('../../contexts/ProfilesContext', () => ({
  useProfiles: () => ({ profiles: [], error: errors.profiles || null }),
}))

it.each([
  ['Model unavailable', '', '模型不可用。请选择其他模型。'],
  ['', 'Profile not found: p1', '未找到 Profile“p1”。请刷新页面查看最新内容。'],
  ['', 'upstream: pool closed', 'upstream: pool closed'],
])('localizes default model and profile errors (%s, %s)', (defaults, profiles, expected) => {
  errors.defaults = defaults
  errors.profiles = profiles
  render(<DefaultModelsSettings />)

  expect(screen.getByRole('alert')).toHaveTextContent(expected)
})
