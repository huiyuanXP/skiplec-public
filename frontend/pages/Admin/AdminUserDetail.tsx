import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import { explainFailure } from '@/lib/providerErrors'
import { transactionTypeLabel } from '../../lib/tokenUsage'
import { cn } from '../../lib/utils'
import { controlButton, controlField, rowList } from '../../components/ui/controls'
import type { AdminTransactionItem, AdminUserItem } from '../../services/api/adminApi'
import { formatDateTime, formatInteger } from './adminFormat'

interface AdminUserDetailProps {
  user: AdminUserItem
  transactions: AdminTransactionItem[]
  totalTransactions: number
  transactionPage: number
  loadingTransactions: boolean
  transactionsError: string | null
  adjusting: boolean
  adjustError: string | null
  onClose: () => void
  onPageChange: (page: number) => void
  onAdjustBalance: (amount: number, reason: string) => Promise<boolean>
}

/** The adjustment to send, or null unless the field holds a non-zero integer. */
function parseAmount(value: string): number | null {
  const amount = Number(value)
  return Number.isInteger(amount) && amount !== 0 ? amount : null
}

function AdjustBalanceForm({
  adjusting,
  error,
  onSubmit,
}: {
  adjusting: boolean
  error: string | null
  onSubmit: (amount: number, reason: string) => Promise<boolean>
}) {
  const { t } = useTranslation()
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const parsed = parseAmount(amount)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (parsed === null || !reason.trim()) return
    const success = await onSubmit(parsed, reason.trim())
    if (success) {
      setAmount('')
      setReason('')
    }
  }

  // The button names the outcome so the sign of the amount is checked before submitting.
  function submitLabel() {
    if (adjusting) return t('Adjusting…')
    if (parsed === null) return t('Adjust balance')
    const size = { amount: formatInteger(Math.abs(parsed)) }
    return parsed > 0 ? t('Add {{amount}} tokens', size) : t('Deduct {{amount}} tokens', size)
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col items-start gap-2">
      <div className="flex w-full gap-2">
        <input
          type="number"
          step="1"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder={t('Amount (+/-)')}
          aria-label={t('Amount')}
          className={cn(controlField, 'h-8 w-28')}
        />
        <input
          type="text"
          {...contentLabel(reason)}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder={t('Reason')}
          aria-label={t('Reason')}
          className={cn(controlField, 'h-8 flex-1')}
        />
      </div>
      <button type="submit" disabled={adjusting || parsed === null || !reason.trim()} className={controlButton}>
        {submitLabel()}
      </button>
      {error && (
        <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
          {explainFailure('Failed to adjust balance', error, t)}
        </p>
      )}
    </form>
  )
}

function TransactionRow({ txn }: { txn: AdminTransactionItem }) {
  const { t } = useTranslation()

  function description() {
    if (txn.model && txn.prompt_tokens != null) {
      return t('{{model}} · {{input}} in / {{output}} out', {
        model: txn.model,
        input: formatInteger(txn.prompt_tokens),
        output: formatInteger(txn.completion_tokens ?? 0),
      })
    }
    if (txn.transaction_type === 'admin_adjustment' && txn.description) {
      // description format: "[admin_user] reason" — extract just the reason
      const match = txn.description.match(/^\[.*?\]\s*(.*)$/)
      const reason = match ? match[1] : txn.description
      return <span {...contentLabel(reason)}>{reason}</span>
    }
    return txn.description ?? ''
  }

  return (
    <li className="grid grid-cols-[4rem_1fr_auto] items-baseline gap-x-2 py-2 text-xs sm:grid-cols-[4rem_7rem_1fr_auto]">
      <span className={cn('text-right tabular-nums', txn.amount < 0 ? 'text-foreground' : 'text-foreground/70')}>
        {txn.amount > 0 ? '+' : ''}
        {formatInteger(txn.amount)}
      </span>
      <span className="text-muted-foreground [overflow-wrap:anywhere]">
        {transactionTypeLabel(t, txn.transaction_type)}
      </span>
      <span className="text-muted-foreground [overflow-wrap:anywhere] max-sm:col-span-2 max-sm:col-start-2 max-sm:row-start-2">
        {description()}
      </span>
      <span className="text-right tabular-nums text-muted-foreground max-sm:col-start-3 max-sm:row-start-1">
        {formatDateTime(txn.created_at)}
      </span>
    </li>
  )
}

export function AdminUserDetail({
  user,
  transactions,
  totalTransactions,
  transactionPage,
  loadingTransactions,
  transactionsError,
  adjusting,
  adjustError,
  onClose,
  onPageChange,
  onAdjustBalance,
}: AdminUserDetailProps) {
  const { t } = useTranslation()
  const totalPages = Math.ceil(totalTransactions / 20)

  function renderTransactions() {
    if (loadingTransactions) {
      return (
        <p role="status" className="text-sm text-muted-foreground">
          {t('Loading data…')}
        </p>
      )
    }
    if (transactionsError) {
      return (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
            {explainFailure('Failed to load transactions', transactionsError, t)}
          </p>
          <button type="button" onClick={() => onPageChange(transactionPage)} className={controlButton}>
            {t('Retry')}
          </button>
        </div>
      )
    }
    if (!transactions.length) {
      return <p className="text-sm text-muted-foreground">{t('No transactions')}</p>
    }
    return (
      <ul className={rowList}>
        {transactions.map((txn) => (
          <TransactionRow key={txn.id} txn={txn} />
        ))}
      </ul>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-col gap-tight border-b border-border px-4 py-3">
        <div className="flex items-center justify-between gap-row">
          <h2
            {...contentLabel(user.username)}
            className="min-w-0 font-serif text-lg font-medium text-foreground [overflow-wrap:anywhere]"
          >
            {user.username}
          </h2>
          <button type="button" onClick={onClose} className={controlButton}>
            {t('Close')}
          </button>
        </div>
        <p className="text-xs tabular-nums text-muted-foreground">
          {[
            user.role,
            t('Balance {{balance}}', { balance: formatInteger(user.token_balance) }),
            t('{{count}} tasks', { count: user.task_count }),
            t('Registered {{date}}', { date: formatDateTime(user.created_at) }),
            t('Last active {{date}}', { date: formatDateTime(user.last_active) }),
          ].join(' · ')}
        </p>
      </div>

      <div className="border-b border-border px-4 py-3">
        <AdjustBalanceForm key={user.username} adjusting={adjusting} error={adjustError} onSubmit={onAdjustBalance} />
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3">
        {/* A failed first load has no count to report. */}
        {!(transactionsError && !totalTransactions) && (
          <h3 className="mb-tight text-sm font-medium text-foreground">
            {t('Transactions ({{total}})', { total: formatInteger(totalTransactions) })}
          </h3>
        )}
        {renderTransactions()}
      </div>

      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-2 border-t border-border py-2">
          <button
            type="button"
            disabled={transactionPage <= 1}
            onClick={() => onPageChange(transactionPage - 1)}
            className={controlButton}
          >
            {t('Previous page')}
          </button>
          <span className="text-xs tabular-nums text-muted-foreground">
            {transactionPage} / {totalPages}
          </span>
          <button
            type="button"
            disabled={transactionPage >= totalPages}
            onClick={() => onPageChange(transactionPage + 1)}
            className={controlButton}
          >
            {t('Next page')}
          </button>
        </div>
      )}
    </div>
  )
}
