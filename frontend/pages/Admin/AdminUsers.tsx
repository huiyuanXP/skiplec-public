import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import { Search } from 'lucide-react'
import { explainError } from '@/lib/providerErrors'
import { controlButton, controlFieldInner, controlFieldShell, focusRing, rowList } from '../../components/ui/controls'
import { cn } from '../../lib/utils'
import type { AdminUserItem } from '../../services/api/adminApi'
import { formatDateTime, formatInteger } from './adminFormat'
import { AdminUserDetail } from './AdminUserDetail'
import { useRevealDetail } from './useRevealDetail'
import type { useAdminUserDetail, useAdminUsers } from './useAdminUserDetail'

export function AdminUsers({
  directory,
  detail,
  query,
  onQueryChange,
}: {
  directory: ReturnType<typeof useAdminUsers>
  detail: ReturnType<typeof useAdminUserDetail>
  query: string
  onQueryChange: (query: string) => void
}) {
  const { t } = useTranslation()
  const { selectedUser } = detail
  const detailPane = useRevealDetail<HTMLDivElement>()
  const { page, pageSize, total } = directory
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const needle = query.trim().toLowerCase()
  const users = needle
    ? directory.users.filter(
        (user) => user.username.toLowerCase().includes(needle) || user.role.toLowerCase().includes(needle),
      )
    : directory.users
  const searchLabel = t('Search by username or role')

  function renderDirectory() {
    if (directory.error) {
      return (
        <div className="flex flex-wrap items-center gap-row text-sm text-destructive">
          <p>{explainError(directory.error, t)}</p>
          <button type="button" onClick={() => void directory.refreshUsers()} className={controlButton}>
            {t('Retry')}
          </button>
        </div>
      )
    }
    if (directory.loading && !directory.users.length) {
      return <p className="text-sm text-muted-foreground">{t('Loading data…')}</p>
    }
    if (!users.length) {
      return (
        <div className="flex flex-wrap items-center gap-row text-sm text-muted-foreground">
          <p>{needle ? t('No users match this search.') : t('No users found on this page.')}</p>
          {needle && (
            <button type="button" onClick={() => onQueryChange('')} className={controlButton}>
              {t('Clear filters')}
            </button>
          )}
        </div>
      )
    }
    return (
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b border-border text-left text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="p-2 font-medium">
                {t('User')}
              </th>
              <th scope="col" className="p-2 font-medium max-sm:hidden">
                {t('Role')}
              </th>
              <th scope="col" className="p-2 text-right font-medium">
                {t('Balance')}
              </th>
              <th scope="col" className="p-2 text-right font-medium">
                {t('Last active')}
              </th>
            </tr>
          </thead>
          <tbody className={rowList}>
            {users.map((user: AdminUserItem) => {
              const selected = selectedUser?.username === user.username
              return (
                // Clicks and Enter on the name button bubble to this row handler.
                <tr
                  key={user.username}
                  onClick={() => {
                    detail.selectUser(user)
                    detailPane.reveal()
                  }}
                  className={cn(
                    'cursor-pointer align-top transition-colors hover:bg-foreground/[0.04]',
                    selected && 'bg-foreground/[0.06]',
                  )}
                >
                  <td className="p-2 [overflow-wrap:anywhere]">
                    <button
                      type="button"
                      {...contentLabel(user.username)}
                      aria-current={selected ? 'true' : undefined}
                      className={cn('rounded-sm text-left font-sans font-medium text-foreground', focusRing)}
                    >
                      {user.username}
                    </button>
                    <p className="text-xs text-muted-foreground">
                      {t('Joined {{date}} · {{count}} tasks', {
                        date: formatDateTime(user.created_at),
                        count: user.task_count,
                      })}
                    </p>
                  </td>
                  <td className="p-2 text-muted-foreground max-sm:hidden">{user.role}</td>
                  <td className="p-2 text-right tabular-nums text-muted-foreground">
                    {formatInteger(user.token_balance)}
                  </td>
                  <td className="p-2 text-right text-xs tabular-nums text-muted-foreground">
                    {formatDateTime(user.last_active)}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    )
  }

  return (
    <section className="grid items-start gap-block xl:grid-cols-[11fr_9fr]">
      <div className="flex min-w-0 flex-col gap-row">
        <h2 className="font-serif text-lg font-medium">{t('Users')}</h2>
        <div className="flex flex-wrap items-center gap-row">
          <div className={cn(controlFieldShell, 'h-8 w-full max-w-md px-3')}>
            <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <input
              {...contentLabel(query)}
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              placeholder={searchLabel}
              aria-label={searchLabel}
              className={controlFieldInner}
            />
          </div>
          <p className="text-sm text-muted-foreground">{t('Total users {{total}}', { total: formatInteger(total) })}</p>
        </div>

        {renderDirectory()}

        {!directory.error && totalPages > 1 && (
          <div className="flex items-center justify-between gap-row text-sm text-muted-foreground">
            <span>{t('Page {{page}} of {{pages}}', { page, pages: totalPages })}</span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => directory.setPage(page - 1)}
                className={controlButton}
              >
                {t('Previous page')}
              </button>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => directory.setPage(page + 1)}
                className={controlButton}
              >
                {t('Next page')}
              </button>
            </div>
          </div>
        )}
      </div>

      {selectedUser ? (
        <div ref={detailPane.ref} className="min-w-0 overflow-hidden rounded-lg ring-1 ring-border">
          <AdminUserDetail
            user={selectedUser}
            transactions={detail.transactions}
            totalTransactions={detail.totalTransactions}
            transactionPage={detail.transactionPage}
            loadingTransactions={detail.loadingTransactions}
            transactionsError={detail.transactionsError}
            adjusting={detail.adjusting}
            adjustError={detail.adjustError}
            onClose={detail.clearUser}
            onPageChange={detail.setTransactionPage}
            onAdjustBalance={detail.adjustBalance}
          />
        </div>
      ) : (
        <p className="py-block text-sm text-muted-foreground">
          {t('Select a user to see balance history and adjust tokens.')}
        </p>
      )}
    </section>
  )
}
