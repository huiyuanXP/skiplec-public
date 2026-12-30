import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { ApiConfig } from './ApiConfig'
import { apiService, type AvailableModelsResponse } from '../services/api'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (match, name) => String(params?.[name] ?? match)),
  }),
}))

vi.mock('../services/api', () => ({
  apiService: {
    getAvailableModels: vi.fn(),
  },
}))

let mockSelfHosted = true
vi.mock('../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return mockSelfHosted
  },
}))

const models = {
  note_generation: [
    { id: 'gpt-5.1', name: 'GPT-5.1' },
    { id: 'qwen3.8:27b', name: 'qwen3.8:27b' },
  ],
  parsing: [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' }],
} as AvailableModelsResponse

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
    vi.mocked(apiService.getAvailableModels).mockResolvedValue(models)
  })

  it('shows one loading line until the models arrive', () => {
    vi.mocked(apiService.getAvailableModels).mockReturnValue(new Promise(() => undefined))
    renderPage()

    expect(screen.getByRole('heading', { level: 1, name: 'API Configuration' })).toBeInTheDocument()
    expect(screen.getByText('Loading…')).toBeInTheDocument()
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })

  it('lists each purpose row by row and shows an id that differs from the name', async () => {
    renderPage()

    const generation = await screen.findByRole('region', { name: 'Note generation' })
    const rows = within(generation).getAllByRole('listitem')
    expect(rows.map((row) => row.textContent)).toEqual(['GPT-5.1gpt-5.1', 'qwen3.8:27b'])
    const parsing = screen.getByRole('region', { name: 'Parsing' })
    expect(within(parsing).getByText('Gemini 2.5 Flash')).toBeInTheDocument()
    expect(within(parsing).getByText('gemini-2.5-flash')).toBeInTheDocument()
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
    vi.mocked(apiService.getAvailableModels).mockRejectedValueOnce(new Error('Network error'))
    const user = userEvent.setup()
    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load models')
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('GPT-5.1')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(apiService.getAvailableModels).toHaveBeenCalledTimes(2)
  })

  it('says so when a purpose has no models', async () => {
    vi.mocked(apiService.getAvailableModels).mockResolvedValue({ ...models, parsing: [] })
    renderPage()

    const parsing = await screen.findByRole('region', { name: 'Parsing' })
    expect(within(parsing).getByText('No models available')).toBeInTheDocument()
    expect(within(parsing).queryByRole('list')).not.toBeInTheDocument()
  })
})
