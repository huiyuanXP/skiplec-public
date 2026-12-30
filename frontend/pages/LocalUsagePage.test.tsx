import { createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as tokenService from '../services/tokenService'
import { LocalUsagePage } from './LocalUsagePage'

vi.hoisted(() => vi.stubEnv('VITE_AUTH_MODE', 'local'))
vi.mock('../services/tokenService')

vi.mock('../lib/errors', () => ({
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
}))

const getUsageSummary = vi.mocked(tokenService.getUsageSummary)
const summary: tokenService.UsageSummary = {
  days: 30,
  total_cost: 0,
  total_tokens: 97000,
  total_count: 1,
  by_day: [{ key: '2026-12-15', cost: 0, tokens: 97000, count: 1 }],
  by_model: [{ key: 'gpt-6-luna', cost: 0, tokens: 97000, count: 1 }],
  by_purpose: [{ key: 'chat', cost: 0, tokens: 97000, count: 1 }],
  by_plugin: [],
  by_provider: [],
  by_capability: [],
}

function renderPage() {
  createLocaleI18n('en', initReactI18next)
  return render(
    <MemoryRouter initialEntries={['/tokens?success=true']}>
      <LocalUsagePage />
    </MemoryRouter>,
  )
}

describe('/tokens in local auth mode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getUsageSummary.mockResolvedValue(summary)
  })

  it('shows recorded usage and requests only the usage summary', async () => {
    renderPage()

    expect(await screen.findByRole('region', { name: 'Where it went' })).toHaveTextContent('Chat97,000 tokens · 1 call')
    expect(screen.getByRole('heading', { level: 1, name: 'Usage' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Go Back' })).toBeInTheDocument()
    expect(screen.getByText('1 call · Top purpose: Chat · Top model: gpt-6-luna')).toBeInTheDocument()
    expect(document.body.textContent?.match(/last 30 days/gi)).toHaveLength(1)
    expect(document.body.textContent).not.toMatch(/balance|credit|purchase|promotion|payment|remaining|discord/i)
    expect(tokenService.getUsageSummary).toHaveBeenCalledTimes(1)
    for (const [name, request] of Object.entries(tokenService)) {
      if (name !== 'getUsageSummary') expect(request).not.toHaveBeenCalled()
    }
  })

  it('shows one empty state and a way to the notes before the first call', async () => {
    getUsageSummary.mockResolvedValue({
      ...summary,
      total_tokens: 0,
      total_count: 0,
      by_day: [],
      by_model: [],
      by_purpose: [],
    })

    renderPage()

    expect(await screen.findByRole('heading', { name: 'No model calls in the last 30 days' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Go to notes' })).toHaveAttribute('href', '/html-notes')
    expect(document.body.textContent?.match(/last 30 days/gi)).toHaveLength(1)
    expect(screen.queryByRole('group')).not.toBeInTheDocument()
    expect(screen.queryByRole('figure')).not.toBeInTheDocument()
  })

  it('explains a failed load and retries it', async () => {
    const user = userEvent.setup()
    getUsageSummary.mockRejectedValueOnce(new Error('summary unavailable'))

    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('summary unavailable')
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('region', { name: 'Where it went' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
