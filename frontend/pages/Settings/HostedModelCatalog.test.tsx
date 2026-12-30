import { render, screen } from '@testing-library/react'
import { createLocaleI18n, modelErrorCases } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { expect, it, vi } from 'vitest'
import { HostedModelCatalog } from './HostedModelCatalog'

createLocaleI18n('zh', initReactI18next)

it.each(modelErrorCases)('explains model catalog failures and preserves unknown details: %s', (message, expected) => {
  render(<HostedModelCatalog endpoints={[]} isLoading={false} modelsError={message} onRetry={vi.fn()} />)
  expect(screen.getByRole('alert')).toHaveTextContent(expected)
})
