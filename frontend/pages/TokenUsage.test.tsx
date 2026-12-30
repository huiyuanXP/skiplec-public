import { createLocaleI18n, fetchError } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TokenUsage } from './TokenUsage'
import { TokenTransactionPage, UsageSummary } from '../services/tokenService'

const i18n = createLocaleI18n('en', initReactI18next)
beforeEach(async () => {
  await i18n.changeLanguage('en')
})

vi.mock('../lib/errors', () => ({
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
}))

const { mockGetTransactions, mockGetUsageSummary } = vi.hoisted(() => ({
  mockGetTransactions: vi.fn(),
  mockGetUsageSummary: vi.fn(),
}))

vi.mock('../services/tokenService', () => ({
  getTransactions: mockGetTransactions,
  getUsageSummary: mockGetUsageSummary,
}))

const summary: UsageSummary = {
  days: 30,
  total_cost: 62.6,
  total_tokens: 97000,
  total_count: 4,
  by_day: [
    { key: '2026-12-14', cost: 0, tokens: 0, count: 0 },
    { key: '2026-12-15', cost: 62.6, tokens: 97000, count: 4 },
  ],
  by_model: [
    { key: 'gpt-6.1-sol', cost: 32.5, tokens: 37000, count: 2 },
    { key: 'gpt-6-luna', cost: 30, tokens: 60000, count: 1 },
  ],
  by_purpose: [
    { key: 'note_generation', cost: 50, tokens: 85000, count: 2 },
    { key: 'cheatsheet_generation', cost: 12.5, tokens: 12000, count: 1 },
    { key: 'vibe_study', cost: 0.1, tokens: 0, count: 1 },
  ],
  by_plugin: [
    { key: '', cost: 50, tokens: 85000, count: 2 },
    { key: 'cheatsheet', cost: 12.5, tokens: 12000, count: 1 },
    { key: 'vibe-study', cost: 0.1, tokens: 0, count: 1 },
  ],
  by_provider: [
    { key: 'pi', cost: 62.6, tokens: 97000, count: 3 },
    { key: '', cost: 0, tokens: 0, count: 1 },
  ],
  by_capability: [
    { key: 'chat', cost: 62.6, tokens: 97000, count: 3 },
    { key: 'document_parse', cost: 0, tokens: 0, count: 1 },
  ],
}

/** The summary of a self-hosted install: every call is recorded at price 0. */
const unbilledSummary: UsageSummary = {
  ...summary,
  total_cost: 0,
  by_day: [
    { key: '2026-12-14', cost: 0, tokens: 24250, count: 1 },
    { key: '2026-12-15', cost: 0, tokens: 97000, count: 4 },
  ],
  by_purpose: [
    { key: 'note_generation', cost: 0, tokens: 85000, count: 2 },
    { key: 'translation', cost: 0, tokens: 21250, count: 3 },
  ],
}

function page(overrides: Partial<TokenTransactionPage> = {}): TokenTransactionPage {
  return {
    items: [
      {
        id: '1',
        created_at: '2026-12-15T09:00:00+00:00',
        amount: -30,
        kind: 'charge',
        transaction_type: 'note_generation',
        model: 'gpt-6-luna',
        total_tokens: 60000,
        description: null,
      },
      {
        id: '2',
        created_at: '2026-12-15T08:00:00+00:00',
        amount: 1200,
        kind: 'credit',
        transaction_type: 'stripe_payment',
        model: null,
        total_tokens: null,
        description: 'Standard Pack (1,200 tokens)',
      },
    ],
    page: 1,
    limit: 10,
    total: 2,
    has_more: false,
    ...overrides,
  }
}

const emptyPage = page({ items: [], total: 0 })
const purchasePage = page({ items: [page().items[1]], total: 1 })

function mockLedger({
  history = page(),
  purchases = purchasePage,
}: { history?: TokenTransactionPage; purchases?: TokenTransactionPage } = {}) {
  mockGetTransactions.mockImplementation((query: { kind?: string; transaction_type?: string }) => {
    if (query.kind === 'credit' && query.transaction_type === 'stripe_payment') return Promise.resolve(purchases)
    return Promise.resolve(history)
  })
}

beforeEach(() => {
  mockGetTransactions.mockReset()
  mockGetUsageSummary.mockReset()
  mockGetUsageSummary.mockResolvedValue(summary)
})

describe('TokenUsage', () => {
  it('localizes usage errors on language change and preserves unknown details', async () => {
    mockGetUsageSummary.mockRejectedValueOnce(new Error('Not authenticated'))
    mockGetTransactions.mockImplementation(({ kind }) =>
      Promise.reject(new Error(kind === 'credit' ? 'upstream: pool closed' : 'Failed to fetch')),
    )
    render(<TokenUsage stripeEnabled />)

    expect(await screen.findByText('Not authenticated. Sign in again.')).toBeVisible()
    await act(async () => {
      await i18n.changeLanguage('zh')
    })
    expect(screen.getByText('尚未登录。请重新登录。')).toBeVisible()
    expect(screen.getByText(fetchError[1])).toBeVisible()
    expect(screen.getByText('upstream: pool closed')).toBeVisible()
  })

  it('shows the 30-day headline, the daily chart and the ledger rows', async () => {
    mockLedger()

    render(<TokenUsage stripeEnabled />)

    const table = await screen.findByRole('table')
    expect(await screen.findByText('62.6')).toBeInTheDocument()
    expect(screen.getByText('credits')).toBeInTheDocument()
    expect(
      screen.getByText('4 calls · 97,000 tokens · Top purpose: Note generation · Top model: gpt-6.1-sol'),
    ).toBeInTheDocument()
    expect(within(table).getByText('Note generation')).toBeInTheDocument()
    expect(within(table).getByText('gpt-6-luna')).toBeInTheDocument()
    expect(within(table).getByText('60,000')).toBeInTheDocument()
    expect(within(table).getByText('-30')).toBeInTheDocument()
    expect(within(table).getByText('+1,200')).toBeInTheDocument()
    expect(screen.getByText('Standard Pack (1,200 tokens)')).toBeInTheDocument()
    expect(screen.getByTestId('usage-reading')).toHaveTextContent('Busiest day: 2026-12-15 with 62.6 credits')
  })

  it('collapses paging while the ledger fits one page', async () => {
    mockLedger()

    render(<TokenUsage stripeEnabled />)

    await screen.findByRole('table')
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Previous' })).not.toBeInTheDocument()
    expect(screen.queryByText('2 entries')).not.toBeInTheDocument()
  })

  it('keeps the filters after a filter matches nothing and clears them on demand', async () => {
    const user = userEvent.setup()
    mockGetTransactions.mockImplementation((query: { kind?: string; transaction_type?: string }) => {
      if (query.kind === 'credit') return Promise.resolve(purchasePage)
      return Promise.resolve(query.transaction_type === 'chat' ? emptyPage : page())
    })

    render(<TokenUsage stripeEnabled />)
    await screen.findByRole('table')

    const featureFilter = screen.getByRole('combobox', { name: 'Filter by feature' })
    await user.selectOptions(featureFilter, 'chat')

    expect(await screen.findByText('No entries match these filters.')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Filter by feature' })).toBeEnabled()
    expect(screen.getByRole('combobox', { name: 'Filter by model' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: 'Clear filters' }))

    expect(await screen.findByRole('table')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Filter by feature' })).toHaveValue('')
  })

  it('names the 30-day window once', async () => {
    mockLedger()

    render(<TokenUsage stripeEnabled />)

    await screen.findByRole('region', { name: 'Where it went' })
    expect(screen.getByRole('heading', { name: 'Usage, last 30 days' })).toBeInTheDocument()
    expect(document.body.textContent?.match(/last 30 days/gi)).toHaveLength(1)
  })

  it('reads out the pointed day and returns to the busiest one', async () => {
    const user = userEvent.setup()
    mockLedger()
    mockGetUsageSummary.mockResolvedValue(unbilledSummary)

    const { container } = render(<TokenUsage stripeEnabled />)

    const reading = await screen.findByTestId('usage-reading')
    const column = container.querySelector('[data-day="2026-12-14"]') as HTMLElement
    expect(reading).toHaveTextContent('Busiest day: 2026-12-15 with 97,000 tokens')

    await user.hover(column)
    expect(reading).toHaveTextContent('2026-12-14: 24,250 tokens')
    expect(column.firstElementChild).toHaveClass('bg-foreground')

    await user.unhover(column)
    expect(reading).toHaveTextContent('Busiest day: 2026-12-15 with 97,000 tokens')
    expect(column.firstElementChild).toHaveClass('bg-foreground/50')
  })

  it('holds a tapped day until a press outside the chart', async () => {
    const user = userEvent.setup()
    mockLedger()
    mockGetUsageSummary.mockResolvedValue(unbilledSummary)

    const { container } = render(<TokenUsage stripeEnabled />)

    const reading = await screen.findByTestId('usage-reading')
    const column = container.querySelector('[data-day="2026-12-14"]') as HTMLElement

    await user.pointer({ keys: '[TouchA]', target: column })
    expect(reading).toHaveTextContent('2026-12-14: 24,250 tokens')

    await user.pointer({ keys: '[TouchA]', target: document.body })
    expect(reading).toHaveTextContent('Busiest day: 2026-12-15 with 97,000 tokens')
  })

  it('pages through the ledger and disables the buttons at the edges', async () => {
    const user = userEvent.setup()
    mockGetTransactions.mockImplementation((query: { page?: number }) =>
      Promise.resolve(
        query.page === 2 ? page({ page: 2, has_more: false, total: 15 }) : page({ page: 1, has_more: true, total: 15 }),
      ),
    )

    render(<TokenUsage stripeEnabled />)

    const next = await screen.findByRole('button', { name: 'Next' })
    const previous = screen.getByRole('button', { name: 'Previous' })
    expect(previous).toBeDisabled()
    expect(next).toHaveAttribute('data-tooltip')
    expect(previous).toHaveAttribute('data-tooltip')

    await user.click(next)

    await waitFor(() =>
      expect(mockGetTransactions).toHaveBeenLastCalledWith({
        page: 2,
        limit: 10,
        kind: undefined,
        transaction_type: undefined,
        model: undefined,
      }),
    )
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Previous' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: 'Previous' }))
    await waitFor(() =>
      expect(mockGetTransactions).toHaveBeenLastCalledWith({
        page: 1,
        limit: 10,
        kind: undefined,
        transaction_type: undefined,
        model: undefined,
      }),
    )
  })

  it('marks the ledger busy while a filter change loads and updates counts with the new page', async () => {
    const user = userEvent.setup()
    let resolvePending: (value: TokenTransactionPage) => void = () => undefined
    mockGetTransactions.mockImplementation((query: { kind?: string; transaction_type?: string }) => {
      if (query.kind === 'credit') return Promise.resolve(purchasePage)
      if (query.transaction_type === 'chat') {
        return new Promise<TokenTransactionPage>((resolve) => {
          resolvePending = resolve
        })
      }
      return Promise.resolve(page())
    })

    render(<TokenUsage stripeEnabled />)

    const table = await screen.findByRole('table')
    const section = table.closest('section') as HTMLElement
    expect(section).toHaveAttribute('aria-busy', 'false')

    await user.selectOptions(screen.getByLabelText('Filter by feature'), 'chat')
    await waitFor(() => expect(section).toHaveAttribute('aria-busy', 'true'))

    resolvePending(
      page({
        total: 15,
        has_more: true,
        items: [{ ...page().items[0], id: 'chat-1', transaction_type: 'chat', model: 'gpt-4o-mini' }],
      }),
    )

    await waitFor(() => expect(section).toHaveAttribute('aria-busy', 'false'))
    expect(screen.getByText('15 entries')).toBeInTheDocument()
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
  })

  it('ignores a response that arrives after a newer filter', async () => {
    const user = userEvent.setup()
    let resolveSlow: (value: TokenTransactionPage) => void = () => undefined
    mockGetTransactions.mockImplementation((query: { kind?: string; transaction_type?: string }) => {
      if (query.kind === 'credit') return Promise.resolve(purchasePage)
      if (query.transaction_type === 'note_generation') {
        return new Promise<TokenTransactionPage>((resolve) => {
          resolveSlow = resolve
        })
      }
      if (query.transaction_type === 'chat') {
        return Promise.resolve(
          page({
            total: 30,
            items: [{ ...page().items[0], id: 'chat-1', transaction_type: 'chat', model: 'chat-model' }],
          }),
        )
      }
      return Promise.resolve(page())
    })

    render(<TokenUsage stripeEnabled />)
    await screen.findByRole('table')

    const featureFilter = screen.getByLabelText('Filter by feature')
    await user.selectOptions(featureFilter, 'note_generation')
    await waitFor(() => expect(featureFilter).toHaveValue('note_generation'))
    await user.selectOptions(featureFilter, 'chat')
    expect(await screen.findByText('chat-model')).toBeInTheDocument()

    await act(async () => {
      resolveSlow(
        page({
          total: 99,
          items: [{ ...page().items[0], id: 'stale-1', transaction_type: 'note_generation', model: 'stale-model' }],
        }),
      )
      await Promise.resolve()
    })

    expect(screen.queryByText('stale-model')).not.toBeInTheDocument()
    expect(screen.queryByText('99 entries')).not.toBeInTheDocument()
    expect(screen.getByText('30 entries')).toBeInTheDocument()
  })

  it('filters by feature and model and returns to the first page', async () => {
    const user = userEvent.setup()
    mockLedger()

    render(<TokenUsage stripeEnabled />)

    const featureFilter = await screen.findByLabelText('Filter by feature')
    const modelFilter = screen.getByLabelText('Filter by model')
    expect(within(featureFilter).getByRole('option', { name: 'Note generation' })).toBeInTheDocument()
    expect(within(modelFilter).getByRole('option', { name: 'gpt-6.1-sol' })).toBeInTheDocument()

    await user.selectOptions(featureFilter, 'note_generation')
    await waitFor(() =>
      expect(mockGetTransactions).toHaveBeenLastCalledWith({
        page: 1,
        limit: 10,
        kind: undefined,
        transaction_type: 'note_generation',
        model: undefined,
      }),
    )

    await user.selectOptions(modelFilter, 'gpt-6-luna')
    await waitFor(() =>
      expect(mockGetTransactions).toHaveBeenLastCalledWith({
        page: 1,
        limit: 10,
        kind: 'charge',
        transaction_type: 'note_generation',
        model: 'gpt-6-luna',
      }),
    )
  })

  it('labels a model-less bucket as unattributed and keeps the top model concrete', async () => {
    const user = userEvent.setup()
    mockLedger()
    mockGetUsageSummary.mockResolvedValue({
      ...summary,
      by_model: [
        { key: '', cost: 50, tokens: 0, count: 3 },
        { key: 'gpt-6-luna', cost: 12.5, tokens: 60000, count: 1 },
      ],
    })

    render(<TokenUsage stripeEnabled />)

    expect(await screen.findByText(/Top model: gpt-6-luna$/)).toBeInTheDocument()
    const modelFilter = screen.getByLabelText('Filter by model')
    expect(within(modelFilter).getByRole('option', { name: 'Unattributed' })).toBeInTheDocument()

    await user.selectOptions(modelFilter, '__unattributed__')

    await waitFor(() =>
      expect(mockGetTransactions).toHaveBeenLastCalledWith({
        page: 1,
        limit: 10,
        kind: 'charge',
        transaction_type: undefined,
        model: '',
      }),
    )
  })

  it('explains an empty ledger and an empty purchase list without filters', async () => {
    mockLedger({ history: emptyPage, purchases: emptyPage })

    render(<TokenUsage stripeEnabled />)

    expect(
      await screen.findByText('No credit activity yet. Charges and top-ups appear here.'),
    ).toBeInTheDocument()
    expect(screen.getByText('No purchases yet. Token packs you buy with Stripe are listed here.')).toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument()
  })

  it('names the missing Stripe configuration in the purchase empty state', async () => {
    mockLedger({ history: emptyPage, purchases: emptyPage })

    render(<TokenUsage stripeEnabled={false} />)

    expect(
      await screen.findByText('Stripe top-ups are off in this environment, so there are no purchases to show.'),
    ).toBeInTheDocument()
  })

  it('reports a failed ledger load and retries on demand', async () => {
    const user = userEvent.setup()
    mockGetTransactions.mockImplementationOnce(() => Promise.reject(new Error('ledger unavailable')))
    mockGetTransactions.mockImplementation(() => Promise.resolve(page()))

    render(<TokenUsage stripeEnabled />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('ledger unavailable')
    expect(screen.queryByRole('table')).not.toBeInTheDocument()

    const retry = within(alert).getByRole('button', { name: 'Retry' })
    expect(retry).toHaveAttribute('data-tooltip')
    await user.click(retry)

    expect(await screen.findByRole('table')).toBeInTheDocument()
    expect(screen.queryByText('ledger unavailable')).not.toBeInTheDocument()
  })

  it('reports a failed summary load without hiding the ledger', async () => {
    mockLedger()
    mockGetUsageSummary.mockRejectedValueOnce(new Error('summary unavailable'))

    render(<TokenUsage stripeEnabled />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('summary unavailable')
    expect(await screen.findByRole('table')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Where it went' })).not.toBeInTheDocument()
    const featureFilter = screen.getByLabelText('Filter by feature')
    expect(within(featureFilter).getByRole('option', { name: 'Note generation' })).toBeInTheDocument()
    expect(within(featureFilter).getByRole('option', { name: 'Stripe top-up' })).toBeInTheDocument()
    expect(within(featureFilter).getByRole('option', { name: 'Signup grant' })).toBeInTheDocument()
  })

  it('reloads a failed summary on retry', async () => {
    const user = userEvent.setup()
    mockLedger()
    mockGetUsageSummary.mockRejectedValueOnce(new Error('summary unavailable'))

    render(<TokenUsage stripeEnabled />)

    await user.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('region', { name: 'Where it went' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('regroups the breakdown by purpose, model, plugin, provider and capability', async () => {
    const user = userEvent.setup()
    mockLedger()

    render(<TokenUsage stripeEnabled />)

    const breakdown = await screen.findByRole('region', { name: 'Where it went' })
    const groups = within(breakdown).getByRole('group', { name: 'Group usage by' })
    const rows = () =>
      within(breakdown)
        .getAllByRole('listitem')
        .map((row) => row.textContent)

    expect(within(groups).getByRole('button', { name: 'Purpose' })).toHaveAttribute('aria-pressed', 'true')
    expect(rows()).toEqual([
      'Note generation50 credits · 85,000 tokens · 2 calls',
      'Cheat sheet12.5 credits · 12,000 tokens · 1 call',
      'Vibe Study0.1 credits · 0 tokens · 1 call',
    ])

    await user.click(within(groups).getByRole('button', { name: 'Model' }))
    expect(rows()).toEqual([
      'gpt-6.1-sol32.5 credits · 37,000 tokens · 2 calls',
      'gpt-6-luna30 credits · 60,000 tokens · 1 call',
    ])

    await user.click(within(groups).getByRole('button', { name: 'Plugin' }))
    expect(within(groups).getByRole('button', { name: 'Plugin' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(groups).getByRole('button', { name: 'Purpose' })).toHaveAttribute('aria-pressed', 'false')
    expect(rows()).toEqual([
      'Core features50 credits · 85,000 tokens · 2 calls',
      'Cheat sheet12.5 credits · 12,000 tokens · 1 call',
      'Vibe Study0.1 credits · 0 tokens · 1 call',
    ])

    await user.click(within(groups).getByRole('button', { name: 'Provider' }))
    expect(rows()).toEqual([
      'pi62.6 credits · 97,000 tokens · 3 calls',
      'Unattributed0 credits · 0 tokens · 1 call',
    ])

    await user.click(within(groups).getByRole('button', { name: 'Capability' }))
    expect(rows()).toEqual([
      'Chat62.6 credits · 97,000 tokens · 3 calls',
      'Document parsing0 credits · 0 tokens · 1 call',
    ])
  })

  it('says only one sentence when the window holds no model calls', async () => {
    mockLedger({ history: emptyPage, purchases: emptyPage })
    mockGetUsageSummary.mockResolvedValue({
      ...summary,
      total_cost: 0,
      total_tokens: 0,
      total_count: 0,
      by_day: [{ key: '2026-12-15', cost: 0, tokens: 0, count: 0 }],
      by_model: [],
      by_purpose: [],
      by_plugin: [],
      by_provider: [],
      by_capability: [],
    })

    render(<TokenUsage stripeEnabled={false} />)

    const section = await screen.findByRole('region', { name: 'Usage, last 30 days' })
    await waitFor(() => expect(within(section).queryByRole('status')).not.toBeInTheDocument())
    expect(section).toHaveTextContent(
      /^Usage, last 30 daysNo model calls yet\. Generate a note, translate or chat, and your usage shows up here\.$/,
    )
    expect(screen.queryByRole('group')).not.toBeInTheDocument()
    expect(screen.queryByTestId('usage-reading')).not.toBeInTheDocument()
  })

  it('folds the chart away when every call measures zero', async () => {
    mockLedger({ history: emptyPage, purchases: emptyPage })
    mockGetUsageSummary.mockResolvedValue({
      ...summary,
      total_cost: 0,
      total_tokens: 0,
      total_count: 1,
      by_day: [{ key: '2026-12-15', cost: 0, tokens: 0, count: 1 }],
      by_model: [{ key: '', cost: 0, tokens: 0, count: 1 }],
      by_purpose: [{ key: 'note_generation', cost: 0, tokens: 0, count: 1 }],
      by_plugin: [{ key: '', cost: 0, tokens: 0, count: 1 }],
      by_provider: [{ key: '', cost: 0, tokens: 0, count: 1 }],
      by_capability: [{ key: 'document_parse', cost: 0, tokens: 0, count: 1 }],
    })

    render(<TokenUsage stripeEnabled={false} />)

    const breakdown = await screen.findByRole('region', { name: 'Where it went' })
    expect(breakdown).toHaveTextContent('Note generation0 tokens · 1 call')
    expect(screen.getByText(/^1 call ·/)).toBeInTheDocument()
    expect(screen.queryByRole('figure', { name: 'Daily usage' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('usage-reading')).not.toBeInTheDocument()
  })

  it('charts model tokens when nothing was charged', async () => {
    mockLedger({ history: emptyPage, purchases: emptyPage })
    mockGetUsageSummary.mockResolvedValue(unbilledSummary)

    const { container } = render(<TokenUsage stripeEnabled={false} />)

    expect(await screen.findByRole('figure', { name: 'Daily usage' })).toBeInTheDocument()
    expect(screen.getByText('97,000')).toBeInTheDocument()
    expect(screen.getByText('tokens')).toBeInTheDocument()
    expect(
      screen.getByText('4 calls · Top purpose: Note generation · Top model: gpt-6.1-sol'),
    ).toBeInTheDocument()
    expect(screen.getByTestId('usage-reading')).toHaveTextContent('Busiest day: 2026-12-15 with 97,000 tokens')
    expect(screen.getByText('2026-12-14: 24,250 tokens')).toBeInTheDocument()
    const bar = (day: string) => container.querySelector(`[data-day="${day}"]`)?.firstElementChild
    expect(bar('2026-12-14')).toHaveStyle({ height: '25%' })
    expect(bar('2026-12-15')).toHaveStyle({ height: '100%' })

    const breakdown = screen.getByRole('region', { name: 'Where it went' })
    const [first, second] = within(breakdown).getAllByRole('listitem')
    expect(first).toHaveTextContent('Note generation85,000 tokens · 2 calls')
    expect(second).toHaveTextContent('Translation21,250 tokens · 3 calls')
    expect(second.querySelector('[style]')).toHaveStyle({ width: '25%' })
    expect(breakdown).not.toHaveTextContent('credits')
  })

  it('shows a charge below one cent of a credit as <0.01', async () => {
    mockLedger({ history: page({ items: [{ ...page().items[0], amount: -0.003 }], total: 1 }) })
    mockGetUsageSummary.mockResolvedValue({
      ...summary,
      total_cost: 0.004,
      by_day: [{ key: '2026-12-15', cost: 0.004, tokens: 12, count: 1 }],
      by_purpose: [{ key: 'chat', cost: 0.004, tokens: 12, count: 1 }],
    })

    render(<TokenUsage stripeEnabled />)

    const table = await screen.findByRole('table')
    expect(within(table).getByText('-<0.01')).toBeInTheDocument()
    expect(screen.getByText('<0.01')).toBeInTheDocument()
    expect(screen.getByTestId('usage-reading')).toHaveTextContent('Busiest day: 2026-12-15 with <0.01 credits')
    expect(screen.getByRole('region', { name: 'Where it went' })).toHaveTextContent(
      'Chat<0.01 credits · 12 tokens · 1 call',
    )
  })

  it('shows unknown token counts as a dash', async () => {
    mockLedger({ history: emptyPage, purchases: emptyPage })
    mockGetUsageSummary.mockResolvedValue({
      ...summary,
      total_cost: 0,
      total_tokens: null,
      total_count: 1,
      by_day: [{ key: '2026-12-15', cost: 0, tokens: null, count: 1 }],
      by_model: [{ key: 'agent-model', cost: 0, tokens: null, count: 1 }],
      by_purpose: [{ key: 'chat', cost: 0, tokens: null, count: 1 }],
      by_plugin: [{ key: '', cost: 0, tokens: null, count: 1 }],
      by_provider: [{ key: 'codex', cost: 0, tokens: null, count: 1 }],
      by_capability: [{ key: 'chat', cost: 0, tokens: null, count: 1 }],
    })

    render(<TokenUsage stripeEnabled={false} />)

    const breakdown = await screen.findByRole('region', { name: 'Where it went' })
    expect(screen.getByText('—')).toBeInTheDocument()
    expect(breakdown).toHaveTextContent('Chat— tokens · 1 call')
    expect(screen.queryByRole('figure', { name: 'Daily usage' })).not.toBeInTheDocument()
  })
})
