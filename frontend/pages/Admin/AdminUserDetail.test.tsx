import { setTestLanguage } from '@/test/localeI18n'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AdminUserDetail } from './AdminUserDetail'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

function renderDetail(onAdjustBalance = vi.fn().mockResolvedValue(true), adjusting = false) {
  render(
    <AdminUserDetail
      user={{
        username: 'alice',
        role: 'user',
        token_balance: 100,
        task_count: 2,
        created_at: '2026-11-01T10:00:00',
        last_active: '2026-12-27T08:00:00',
      }}
      transactions={[]}
      totalTransactions={0}
      transactionPage={1}
      loadingTransactions={false}
      transactionsError={null}
      adjusting={adjusting}
      adjustError={null}
      onClose={vi.fn()}
      onPageChange={vi.fn()}
      onAdjustBalance={onAdjustBalance}
    />,
  )
  return {
    user: userEvent.setup(),
    onAdjustBalance,
    amount: screen.getByRole('spinbutton', { name: 'Amount' }),
    reason: screen.getByRole('textbox', { name: 'Reason' }),
  }
}

describe('AdminUserDetail balance adjustment', () => {
  it.each([
    ['50', 'Add 50 tokens', 50],
    ['-50', 'Deduct 50 tokens', -50],
  ])('names the outcome of %s and submits it, then clears the form', async (typed, label, sent) => {
    const { user, onAdjustBalance, amount, reason } = renderDetail()

    await user.type(amount, typed)
    await user.type(reason, '  refund  ')
    await user.click(screen.getByRole('button', { name: label }))

    expect(onAdjustBalance).toHaveBeenCalledWith(sent, 'refund')
    expect(amount).toHaveValue(null)
    expect(reason).toHaveValue('')
  })

  it('keeps the input when the adjustment fails', async () => {
    const { user, amount, reason } = renderDetail(vi.fn().mockResolvedValue(false))

    await user.type(amount, '50')
    await user.type(reason, 'refund')
    await user.click(screen.getByRole('button', { name: 'Add 50 tokens' }))

    expect(amount).toHaveValue(50)
    expect(reason).toHaveValue('refund')
  })

  it.each([
    ['0', 'refund', 'Adjust balance'],
    ['1.5', 'refund', 'Adjust balance'],
    ['', 'refund', 'Adjust balance'],
    ['50', '   ', 'Add 50 tokens'],
  ])('blocks submitting amount "%s" with reason "%s"', async (typed, why, label) => {
    const { user, onAdjustBalance, amount, reason } = renderDetail()

    if (typed) await user.type(amount, typed)
    await user.type(reason, `${why}{Enter}`)

    expect(screen.getByRole('button', { name: label })).toBeDisabled()
    expect(onAdjustBalance).not.toHaveBeenCalled()
  })

  it('disables the button while an adjustment is in flight', () => {
    renderDetail(vi.fn(), true)

    expect(screen.getByRole('button', { name: 'Adjusting…' })).toBeDisabled()
  })

  it('labels the outcome in Chinese', async () => {
    setTestLanguage('zh')
    render(
      <AdminUserDetail
        user={{ username: 'bob', role: 'user', token_balance: 0, task_count: 0, created_at: '', last_active: '' }}
        transactions={[]}
        totalTransactions={0}
        transactionPage={1}
        loadingTransactions={false}
        transactionsError={null}
        adjusting={false}
        adjustError={null}
        onClose={vi.fn()}
        onPageChange={vi.fn()}
        onAdjustBalance={vi.fn()}
      />,
    )

    await userEvent.type(screen.getByRole('spinbutton', { name: '金额' }), '-50')

    expect(screen.getByRole('button', { name: '扣除 50 代币' })).toBeInTheDocument()
  })
})
