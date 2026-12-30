import { useState, useCallback, useEffect, useRef } from 'react'
import { apiService } from '../../services/api'
import { captureError } from '../../lib/errors'
import type { AdminTransactionItem, AdminUserItem } from '../../services/api/adminApi'

interface UseAdminUsersReturn {
  users: AdminUserItem[]
  total: number
  page: number
  pageSize: number
  loading: boolean
  error: string | null
  setPage: (page: number) => void
  refreshUsers: () => Promise<void>
}

interface UseAdminUserDetailReturn {
  selectedUser: AdminUserItem | null
  transactions: AdminTransactionItem[]
  totalTransactions: number
  transactionPage: number
  loadingTransactions: boolean
  transactionsError: string | null
  adjusting: boolean
  adjustError: string | null
  selectUser: (user: AdminUserItem) => void
  clearUser: () => void
  setTransactionPage: (page: number) => void
  adjustBalance: (amount: number, reason: string) => Promise<boolean>
}

export function useAdminUsers(pageSize = 50): UseAdminUsersReturn {
  const [users, setUsers] = useState<AdminUserItem[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const fetchUsers = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const response = await apiService.getAdminUsers({
        page,
        page_size: pageSize,
      })
      setUsers(response.users)
      setTotal(response.total)
    } catch (err) {
      setError(captureError(err, 'admin-fetch-users-directory'))
    } finally {
      setLoading(false)
    }
  }, [page, pageSize])

  useEffect(() => {
    void fetchUsers()
  }, [fetchUsers])

  return {
    users,
    total,
    page,
    pageSize,
    loading,
    error,
    setPage,
    refreshUsers: fetchUsers,
  }
}

export function useAdminUserDetail(onBalanceChanged?: () => void): UseAdminUserDetailReturn {
  const [selectedUser, setSelectedUser] = useState<AdminUserItem | null>(null)
  const [transactions, setTransactions] = useState<AdminTransactionItem[]>([])
  const [totalTransactions, setTotalTransactions] = useState(0)
  const [transactionPage, setTransactionPage] = useState(1)
  const [loadingTransactions, setLoadingTransactions] = useState(false)
  const [transactionsError, setTransactionsError] = useState<string | null>(null)
  const [adjusting, setAdjusting] = useState(false)
  // Keyed by user so a failure that arrives after switching stays off the other user's form.
  const [adjustFailure, setAdjustFailure] = useState<{ username: string; message: string } | null>(null)
  const latestRequest = useRef(0)
  const selectedName = useRef<string>()
  selectedName.current = selectedUser?.username

  const fetchTransactions = useCallback(async (username: string, page: number) => {
    // Only the newest request may fill the panel; an older one can belong to another user.
    const request = ++latestRequest.current
    setLoadingTransactions(true)
    setTransactionsError(null)
    try {
      const response = await apiService.getAdminUserTransactions(username, {
        page,
        page_size: 20,
      })
      if (request !== latestRequest.current) return
      setTransactions(response.transactions)
      setTotalTransactions(response.total)
    } catch (err) {
      const message = captureError(err, 'admin-fetch-transactions')
      if (request === latestRequest.current) setTransactionsError(message)
    } finally {
      if (request === latestRequest.current) setLoadingTransactions(false)
    }
  }, [])

  const selectUser = useCallback(
    (user: AdminUserItem) => {
      setSelectedUser(user)
      setTransactions([])
      setTotalTransactions(0)
      setTransactionPage(1)
      setAdjustFailure(null)
      fetchTransactions(user.username, 1)
    },
    [fetchTransactions],
  )

  const clearUser = useCallback(() => {
    setSelectedUser(null)
    setTransactions([])
    setTotalTransactions(0)
    setAdjustFailure(null)
  }, [])

  const setPage = useCallback(
    (page: number) => {
      setTransactionPage(page)
      if (selectedUser) {
        fetchTransactions(selectedUser.username, page)
      }
    },
    [selectedUser, fetchTransactions],
  )

  const adjustBalance = useCallback(
    async (amount: number, reason: string): Promise<boolean> => {
      if (!selectedUser) return false
      setAdjusting(true)
      setAdjustFailure(null)
      try {
        const result = await apiService.adjustUserBalance(selectedUser.username, amount, reason)
        onBalanceChanged?.()
        // The admin may have moved on to another user while the request was running.
        if (selectedName.current !== selectedUser.username) return true
        setSelectedUser({ ...selectedUser, token_balance: result.new_balance })
        fetchTransactions(selectedUser.username, 1)
        setTransactionPage(1)
        return true
      } catch (err) {
        const message = captureError(err, 'admin-adjust-balance')
        setAdjustFailure({ username: selectedUser.username, message })
        return false
      } finally {
        setAdjusting(false)
      }
    },
    [selectedUser, fetchTransactions, onBalanceChanged],
  )

  return {
    selectedUser,
    transactions,
    totalTransactions,
    transactionPage,
    loadingTransactions,
    transactionsError,
    adjusting,
    adjustError: adjustFailure && adjustFailure.username === selectedUser?.username ? adjustFailure.message : null,
    selectUser,
    clearUser,
    setTransactionPage: setPage,
    adjustBalance,
  }
}
