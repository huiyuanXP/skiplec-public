import { setTestLanguage } from '@/test/localeI18n'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiService } from '../../services/api'
import { AdminUsers } from './AdminUsers'
import { useAdminUserDetail } from './useAdminUserDetail'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)
vi.mock('../../services/api', () => ({
  apiService: { getAdminUserTransactions: vi.fn(), adjustUserBalance: vi.fn() },
}))
vi.mock('../../lib/errors', () => ({ captureError: (err: Error) => err.message }))

const account = {
  role: 'user',
  token_balance: 100,
  task_count: 2,
  created_at: '2026-11-01T10:00:00',
  last_active: '2026-11-02T10:00:00',
}
const users = [
  { username: 'alice', ...account },
  { username: 'bob', ...account },
]
const transaction = {
  id: 1,
  amount: 500,
  transaction_type: 'admin_adjustment',
  description: '[root] welcome gift',
  model: null,
  prompt_tokens: null,
  completion_tokens: null,
  created_at: '2026-11-03T10:00:00',
}
const emptyPage = { transactions: [], total: 0, page: 1, page_size: 20 }
const onePage = { ...emptyPage, transactions: [transaction], total: 1 }

function Harness() {
  const detail = useAdminUserDetail()
  const directory = {
    users,
    total: users.length,
    page: 1,
    pageSize: 50,
    loading: false,
    error: null,
    setPage: vi.fn(),
    refreshUsers: vi.fn(),
  }
  return <AdminUsers directory={directory} detail={detail} query="" onQueryChange={vi.fn()} />
}

async function openUser(name: string) {
  const user = userEvent.setup()
  render(<Harness />)
  await user.click(screen.getByRole('button', { name }))
  return user
}

async function fillAdjustment(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByRole('spinbutton', { name: '金额' }), '500')
  await user.type(screen.getByRole('textbox', { name: '原因' }), 'refund')
}

beforeEach(() => {
  vi.mocked(apiService.getAdminUserTransactions).mockReset().mockResolvedValue(emptyPage)
  vi.mocked(apiService.adjustUserBalance).mockReset()
  Element.prototype.scrollIntoView = vi.fn()
})

describe('admin balance adjustment failures', () => {
  beforeEach(() => setTestLanguage('zh'))

  it('shows the reason, keeps the input, and clears the alert once a retry succeeds', async () => {
    vi.mocked(apiService.adjustUserBalance)
      .mockRejectedValueOnce(new Error('ledger: locked'))
      .mockResolvedValueOnce({ username: 'alice', new_balance: 600 } as never)
    const user = await openUser('alice')
    await fillAdjustment(user)

    await user.click(screen.getByRole('button', { name: '增加 500 代币' }))

    expect(screen.getByRole('alert')).toHaveTextContent('余额调整失败')
    expect(screen.getByRole('alert')).toHaveTextContent('ledger: locked')
    expect(screen.getByRole('spinbutton', { name: '金额' })).toHaveValue(500)
    expect(screen.getByRole('textbox', { name: '原因' })).toHaveValue('refund')

    await user.click(screen.getByRole('button', { name: '增加 500 代币' }))

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('spinbutton', { name: '金额' })).toHaveValue(null)
  })

  it('clears the alert when another user is selected', async () => {
    vi.mocked(apiService.adjustUserBalance).mockRejectedValue(new Error('ledger: locked'))
    const user = await openUser('alice')
    await fillAdjustment(user)
    await user.click(screen.getByRole('button', { name: '增加 500 代币' }))
    expect(screen.getByRole('alert')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'bob' }))

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps a late failure off the user selected in the meantime', async () => {
    let fail: (error: Error) => void = () => {}
    vi.mocked(apiService.adjustUserBalance).mockReturnValue(new Promise((_, reject) => (fail = reject)))
    const user = await openUser('alice')
    await fillAdjustment(user)
    await user.click(screen.getByRole('button', { name: '增加 500 代币' }))
    await user.click(screen.getByRole('button', { name: 'bob' }))

    await act(async () => fail(new Error('ledger: locked')))

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('stays on the user selected while an adjustment was running, with an empty form', async () => {
    let succeed: (result: never) => void = () => {}
    vi.mocked(apiService.adjustUserBalance).mockReturnValue(new Promise((resolve) => (succeed = resolve)))
    const user = await openUser('alice')
    await fillAdjustment(user)
    await user.click(screen.getByRole('button', { name: '增加 500 代币' }))
    await user.click(screen.getByRole('button', { name: 'bob' }))
    expect(screen.getByRole('spinbutton', { name: '金额' })).toHaveValue(null)

    await act(async () => succeed({ username: 'alice', new_balance: 600 } as never))

    expect(screen.getByRole('heading', { name: 'bob' })).toBeInTheDocument()
    expect(apiService.getAdminUserTransactions).toHaveBeenLastCalledWith('bob', { page: 1, page_size: 20 })
  })
})

describe('admin transaction loading failures', () => {
  beforeEach(() => setTestLanguage('zh'))

  it('shows the reason in place of the list and loads it on retry', async () => {
    vi.mocked(apiService.getAdminUserTransactions)
      .mockRejectedValueOnce(new Error('ledger: offline'))
      .mockResolvedValueOnce(onePage)
    const user = await openUser('alice')

    expect(screen.getByRole('alert')).toHaveTextContent('流水加载失败')
    expect(screen.getByRole('alert')).toHaveTextContent('ledger: offline')
    expect(screen.queryByText('暂无流水')).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '流水（0）' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '重试' }))

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('welcome gift')).toBeInTheDocument()
    expect(apiService.getAdminUserTransactions).toHaveBeenLastCalledWith('alice', { page: 1, page_size: 20 })
  })

  it.each([
    ['succeeds', (settle: Settle) => settle.resolve(onePage)],
    ['fails', (settle: Settle) => settle.reject(new Error('ledger: offline'))],
  ])('ignores the previous user’s request when it %s late', async (_, finish) => {
    const settle = {} as Settle
    vi.mocked(apiService.getAdminUserTransactions).mockReturnValueOnce(
      new Promise((resolve, reject) => Object.assign(settle, { resolve, reject })),
    )
    const user = await openUser('alice')
    await user.click(screen.getByRole('button', { name: 'bob' }))

    await act(async () => finish(settle))

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('welcome gift')).not.toBeInTheDocument()
    expect(screen.getByText('暂无流水')).toBeInTheDocument()
  })
})

interface Settle {
  resolve: (value: typeof onePage) => void
  reject: (error: Error) => void
}

describe('admin dates', () => {
  it.each([
    ['zh', '2026/11/1'],
    ['en', '11/1/2026'],
  ])('follow the %s interface language', async (language, expected) => {
    await i18next.init({ lng: language, resources: {} })
    await openUser('alice')

    expect(screen.getAllByText(new RegExp(expected)).length).toBeGreaterThan(0)
  })
})
