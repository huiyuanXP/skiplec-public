import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { ApiConfig } from './ApiConfig'
import type { ModelCatalogSource } from '../services/api'
import type { ModelCatalogStatus } from '../contexts/ModelCatalogContext'

const catalog = vi.hoisted(() => ({
  current: {
    sources: [] as ModelCatalogSource[],
    status: 'ready' as ModelCatalogStatus,
    error: null as string | null,
    refresh: vi.fn(),
  },
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (match, name) => String(params?.[name] ?? match)),
  }),
}))

vi.mock('../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => catalog.current,
}))

let mockSelfHosted = true
vi.mock('../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return mockSelfHosted
  },
}))

const sources: ModelCatalogSource[] = [
  {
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
      { id: 'gpt-5.1', label: 'GPT-5.1', thinking_options: [], blocked: {} },
      { id: 'qwen3.8:27b', label: 'qwen3.8:27b', thinking_options: [], blocked: {} },
    ],
  },
  {
    source: 'agent:claude',
    provider_id: 'claude',
    endpoint_id: '',
    label: 'Claude Code',
    kind: 'agent',
    driver: '',
    is_default: false,
    usable: false,
    code: 'provider_unavailable',
    reason: 'The Skiplec daemon is not running.',
    models: [],
  },
]

const renderPage = () =>
  render(
    <MemoryRouter>
      <ApiConfig />
    </MemoryRouter>,
  )

describe('ApiConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSelfHosted = true
    catalog.current = { sources, status: 'ready', error: null, refresh: vi.fn() }
  })

  it('shows one loading line until the catalog arrives', () => {
    catalog.current = { sources: [], status: 'loading', error: null, refresh: vi.fn() }
    renderPage()

    expect(screen.getByRole('heading', { level: 1, name: 'API Configuration' })).toBeInTheDocument()
    expect(screen.getByText('Loading…')).toBeInTheDocument()
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })

  it('lists models grouped by source, showing an id that differs from the label', () => {
    renderPage()

    const openrouter = screen.getByRole('region', { name: 'OpenRouter' })
    const rows = within(openrouter).getAllByRole('listitem')
    expect(rows.map((row) => row.textContent)).toEqual(['GPT-5.1gpt-5.1', 'qwen3.8:27b'])
    const claude = screen.getByRole('region', { name: 'Claude Code' })
    expect(within(claude).getByText('The Skiplec daemon is not running.')).toBeInTheDocument()
  })

  it('shows why source models cannot be picked on a source that still lists them', () => {
    catalog.current = {
      ...catalog.current,
      sources: [{ ...sources[0], usable: false, code: 'endpoint_key_missing', reason: 'Add an API key.' }],
    }
    renderPage()

    const openrouter = screen.getByRole('region', { name: 'OpenRouter' })
    expect(within(openrouter).getByText('Add an API key.')).toBeInTheDocument()
    expect(within(openrouter).getAllByRole('listitem')).toHaveLength(2)
  })

  it.each([
    { edition: 'self-hosted', selfHosted: true, suffix: 'local' },
    { edition: 'hosted', selfHosted: false, suffix: 'hosted' },
  ])('says where the $edition models come from and links to model settings', ({ selfHosted, suffix }) => {
    mockSelfHosted = selfHosted
    renderPage()

    expect(screen.getByText(new RegExp(`api_config_source_${suffix}`))).toBeInTheDocument()
    expect(screen.getByRole('link', { name: `api_config_change_${suffix}` })).toHaveAttribute(
      'href',
      '/setting?section=models#endpoints',
    )
  })

  it('explains a failed load and retries it', async () => {
    const refresh = vi.fn()
    catalog.current = { sources: [], status: 'failed', error: 'Network error', refresh }
    const user = userEvent.setup()
    const { rerender } = renderPage()

    expect(screen.getByRole('alert')).toHaveTextContent('Network error')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refresh).toHaveBeenCalledTimes(1)

    catalog.current = { sources, status: 'ready', error: null, refresh }
    rerender(
      <MemoryRouter>
        <ApiConfig />
      </MemoryRouter>,
    )
    expect(screen.getByText('GPT-5.1')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('says so when the catalog has no sources', () => {
    catalog.current = { sources: [], status: 'ready', error: null, refresh: vi.fn() }
    renderPage()

    expect(screen.getByText('No models available')).toBeInTheDocument()
  })
})
