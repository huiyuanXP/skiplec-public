import { createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelCatalogSource } from '../services/api'
import { ThinkingSelector } from './ThinkingSelector'

const catalogHost = vi.hoisted(() => ({
  sources: [] as ModelCatalogSource[],
}))

vi.mock('../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => ({ sources: catalogHost.sources, status: 'ready', error: null, refresh: vi.fn() }),
}))

const i18n = createLocaleI18n('en', initReactI18next)
beforeEach(async () => {
  await i18n.changeLanguage('en')
})

function catalogSource(): ModelCatalogSource {
  return {
    source: 'openrouter',
    provider_id: 'pi',
    endpoint_id: 'openrouter',
    label: 'OpenRouter',
    kind: 'endpoint',
    driver: 'openai_chat',
    is_default: true,
    usable: true,
    code: '',
    reason: '',
    models: [
      {
        id: 'model-a',
        label: 'Model A',
        thinking_options: [
          { id: 'low', label: 'low' },
          { id: 'xhigh', label: 'xhigh' },
          { id: 'turbo', label: 'Turbo' },
        ],
        blocked: {},
      },
      {
        id: 'model-b',
        label: 'Model B',
        thinking_options: [{ id: 'max', label: 'max' }],
        blocked: {},
      },
      { id: 'model-plain', label: 'Model Plain', thinking_options: [], blocked: {} },
    ],
  }
}

beforeEach(() => {
  catalogHost.sources = [catalogSource()]
})

describe('ThinkingSelector', () => {
  it('lists only the efforts of the current model with readable labels', async () => {
    const user = userEvent.setup()
    render(
      <ThinkingSelector model="model-a" provider="openrouter" value="" onChange={vi.fn()} />,
    )

    await user.click(screen.getByRole('button', { name: 'Thinking: Default' }))

    expect(screen.getByRole('menuitemradio', { name: 'Default' })).toBeVisible()
    expect(screen.getByRole('menuitemradio', { name: 'Low' })).toBeVisible()
    expect(screen.getByRole('menuitemradio', { name: 'Very high' })).toBeVisible()
    expect(screen.getByRole('menuitemradio', { name: 'Turbo' })).toBeVisible()
    expect(screen.queryByRole('menuitemradio', { name: 'Max' })).not.toBeInTheDocument()
  })

  it('reports the chosen effort and the default choice', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(
      <ThinkingSelector model="model-a" provider="openrouter" value="low" onChange={onChange} />,
    )

    await user.click(screen.getByRole('button', { name: 'Thinking: Low' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Very high' }))
    expect(onChange).toHaveBeenCalledWith('xhigh')

    await user.click(screen.getByRole('button', { name: 'Thinking: Low' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Default' }))
    expect(onChange).toHaveBeenCalledWith('')
  })

  it('returns to the default once when the new model does not offer the current effort', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <ThinkingSelector model="model-a" provider="openrouter" value="xhigh" onChange={onChange} />,
    )
    expect(screen.getByRole('button', { name: 'Thinking: Very high' })).toBeVisible()

    rerender(
      <ThinkingSelector model="model-b" provider="openrouter" value="xhigh" onChange={onChange} />,
    )
    expect(screen.getByRole('button', { name: 'Thinking: Default' })).toBeVisible()
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('')

    rerender(
      <ThinkingSelector model="model-b" provider="openrouter" value="xhigh" onChange={onChange} />,
    )
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('disables the control and explains why when the model has no effort options', () => {
    render(
      <ThinkingSelector model="model-plain" provider="openrouter" value="" onChange={vi.fn()} />,
    )

    const trigger = screen.getByRole('button', { name: 'Thinking: Default' })
    expect(trigger).toBeDisabled()
    expect(trigger).toHaveAttribute('data-tooltip-hint', 'This model has no adjustable thinking effort')
  })
})
