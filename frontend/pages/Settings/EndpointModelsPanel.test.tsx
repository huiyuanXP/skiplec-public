import { render, screen } from '@testing-library/react'
import { createLocaleI18n, modelErrorCases } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { expect, it, vi } from 'vitest'
import { emptyForm } from './endpointForm'
import { EndpointModelsPanel } from './EndpointModelsPanel'

createLocaleI18n('zh', initReactI18next)

function renderCatalog(count: number) {
  const liveModels = Array.from({ length: count }, (_, index) => ({ id: `m${index}`, name: `m${index}` }))
  render(
    <EndpointModelsPanel
      form={{ ...emptyForm, model_ids: ['m0', 'm1'] }}
      onFormChange={vi.fn()}
      liveModels={liveModels}
      modelsLoading={false}
      modelsLoadError={null}
      canRefresh
      isSaving={false}
      onRefresh={vi.fn()}
      onSaveEndpointAndRetry={vi.fn()}
    />,
  )
}

it('counts the selected models and keeps a short catalog free of search', () => {
  renderCatalog(8)
  expect(screen.getByText('已选 2 项')).toBeVisible()
  expect(screen.queryByRole('textbox', { name: '搜索模型' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: '刷新列表' })).toBeEnabled()
})

it('adds search once the catalog is longer than eight models', () => {
  renderCatalog(9)
  expect(screen.getByRole('textbox', { name: '搜索模型' })).toBeVisible()
})

it.each(modelErrorCases)('explains model catalog failures and preserves unknown details: %s', (message, expected) => {
  render(
    <EndpointModelsPanel
      form={emptyForm}
      onFormChange={vi.fn()}
      liveModels={[]}
      modelsLoading={false}
      modelsLoadError={message}
      canRefresh
      isSaving={false}
      onRefresh={vi.fn()}
      onSaveEndpointAndRetry={vi.fn()}
    />,
  )
  expect(screen.getByRole('alert')).toHaveTextContent(expected)
  expect(screen.getByRole('button', { name: '重试' })).toBeEnabled()
})
