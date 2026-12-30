import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import { TokenProvider, useToken } from './TokenContext'

// Mock the token service
const { mockGetBalance } = vi.hoisted(() => ({
  mockGetBalance: vi.fn(),
}))

vi.mock('../services/tokenService', () => ({
  getBalance: mockGetBalance,
}))

// Mock the AuthContext
const { mockUseAuth } = vi.hoisted(() => ({
  mockUseAuth: vi.fn(),
}))

let mockSelfHosted = false
vi.mock('./AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return mockSelfHosted
  },
  useAuth: mockUseAuth,
}))

// Suppress console logs during tests
vi.spyOn(console, 'error').mockImplementation(() => {})

// Test component that uses the token context
function TestConsumer({ testFn }: { testFn: (token: ReturnType<typeof useToken>) => void }) {
  const token = useToken()
  testFn(token)
  return <div data-testid="consumer">Consumer</div>
}

// Component for displaying token state
function TokenDisplay() {
  const { balance, loading, error } = useToken()
  return (
    <div>
      {loading && <span data-testid="loading">Loading...</span>}
      {error && <span data-testid="error">{error}</span>}
      {balance !== null && <span data-testid="balance">{balance}</span>}
    </div>
  )
}

describe('TokenContext', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetBalance.mockReset()
    mockSelfHosted = false

    // Default: authenticated user
    mockUseAuth.mockReturnValue({
      user: { username: 'testuser', role: 'user' },
      isLoading: false,
      isAdmin: false,
      options: null,
      login: vi.fn(),
      register: vi.fn(),
      guestLogin: vi.fn(),
      logout: vi.fn(),
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('TokenProvider', () => {
    it('should render children', () => {
      mockGetBalance.mockResolvedValue({ balance: 100 })

      render(
        <TokenProvider>
          <div data-testid="child">Child content</div>
        </TokenProvider>,
      )

      expect(screen.getByTestId('child')).toBeInTheDocument()
    })

    it('should throw error when useToken is used outside provider', () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      expect(() => {
        render(<TestConsumer testFn={() => {}} />)
      }).toThrow('useToken must be used within TokenProvider')

      consoleSpy.mockRestore()
    })
  })

  describe('self-hosted edition', () => {
    it('provides an empty idle balance and never requests it', async () => {
      mockSelfHosted = true
      let token: ReturnType<typeof useToken> | undefined

      render(
        <TokenProvider>
          <TestConsumer testFn={(value) => (token = value)} />
        </TokenProvider>,
      )
      await act(async () => {
        await token!.refreshBalance()
      })

      expect(token).toMatchObject({ balance: null, loading: false, error: null })
      expect(mockGetBalance).not.toHaveBeenCalled()
    })
  })

  describe('initial state', () => {
    it('should start with loading true', () => {
      mockGetBalance.mockImplementation(() => new Promise(() => {})) // Never resolves

      let loadingState = false

      render(
        <TokenProvider>
          <TestConsumer
            testFn={(token) => {
              loadingState = token.loading
            }}
          />
        </TokenProvider>,
      )

      expect(loadingState).toBe(true)
    })

    it('should start with balance null', () => {
      mockGetBalance.mockImplementation(() => new Promise(() => {}))

      let balanceState: number | null = 999

      render(
        <TokenProvider>
          <TestConsumer
            testFn={(token) => {
              balanceState = token.balance
            }}
          />
        </TokenProvider>,
      )

      expect(balanceState).toBe(null)
    })

    it('should start with error null', () => {
      mockGetBalance.mockImplementation(() => new Promise(() => {}))

      let errorState: string | null = 'some error'

      render(
        <TokenProvider>
          <TestConsumer
            testFn={(token) => {
              errorState = token.error
            }}
          />
        </TokenProvider>,
      )

      expect(errorState).toBe(null)
    })
  })

  describe('fetching balance', () => {
    it('should fetch balance on mount', async () => {
      mockGetBalance.mockResolvedValue({ balance: 500 })

      render(
        <TokenProvider>
          <TokenDisplay />
        </TokenProvider>,
      )

      await waitFor(() => {
        expect(screen.getByTestId('balance')).toHaveTextContent('500')
      })

      expect(mockGetBalance).toHaveBeenCalledTimes(1)
    })

    it('should set loading to false after successful fetch', async () => {
      mockGetBalance.mockResolvedValue({ balance: 1000 })

      render(
        <TokenProvider>
          <TokenDisplay />
        </TokenProvider>,
      )

      // Initially loading
      expect(screen.getByTestId('loading')).toBeInTheDocument()

      // After fetch, loading should be gone
      await waitFor(() => {
        expect(screen.queryByTestId('loading')).not.toBeInTheDocument()
      })
    })

    it('should set error on fetch failure', async () => {
      mockGetBalance.mockRejectedValue(new Error('Network error'))

      render(
        <TokenProvider>
          <TokenDisplay />
        </TokenProvider>,
      )

      await waitFor(() => {
        expect(screen.getByTestId('error')).toBeInTheDocument()
      })
    })

    it('should set loading to false on fetch failure', async () => {
      mockGetBalance.mockRejectedValue(new Error('Network error'))

      render(
        <TokenProvider>
          <TokenDisplay />
        </TokenProvider>,
      )

      await waitFor(() => {
        expect(screen.queryByTestId('loading')).not.toBeInTheDocument()
      })
    })
  })

  describe('refreshBalance', () => {
    it('should provide refreshBalance function', async () => {
      mockGetBalance.mockResolvedValue({ balance: 100 })

      let refreshFn: ReturnType<typeof useToken>['refreshBalance']

      render(
        <TokenProvider>
          <TestConsumer
            testFn={(token) => {
              refreshFn = token.refreshBalance
            }}
          />
        </TokenProvider>,
      )

      expect(refreshFn!).toBeDefined()
      expect(typeof refreshFn!).toBe('function')
    })

    it('should refetch balance when refreshBalance is called', async () => {
      mockGetBalance.mockResolvedValueOnce({ balance: 100 }).mockResolvedValueOnce({ balance: 200 })

      let refreshFn: ReturnType<typeof useToken>['refreshBalance']

      render(
        <TokenProvider>
          <TestConsumer
            testFn={(token) => {
              refreshFn = token.refreshBalance
            }}
          />
          <TokenDisplay />
        </TokenProvider>,
      )

      // Wait for initial fetch
      await waitFor(() => {
        expect(screen.getByTestId('balance')).toHaveTextContent('100')
      })

      // Call refresh
      await act(async () => {
        await refreshFn!()
      })

      // Should show updated balance
      await waitFor(() => {
        expect(screen.getByTestId('balance')).toHaveTextContent('200')
      })

      expect(mockGetBalance).toHaveBeenCalledTimes(2)
    })

    it('should handle refresh error gracefully', async () => {
      mockGetBalance.mockResolvedValueOnce({ balance: 100 }).mockRejectedValueOnce(new Error('Refresh failed'))

      let refreshFn: ReturnType<typeof useToken>['refreshBalance']

      render(
        <TokenProvider>
          <TestConsumer
            testFn={(token) => {
              refreshFn = token.refreshBalance
            }}
          />
          <TokenDisplay />
        </TokenProvider>,
      )

      // Wait for initial fetch
      await waitFor(() => {
        expect(screen.getByTestId('balance')).toHaveTextContent('100')
      })

      // Call refresh
      await act(async () => {
        await refreshFn!()
      })

      // Should show error
      await waitFor(() => {
        expect(screen.getByTestId('error')).toBeInTheDocument()
      })
    })
  })

  describe('context value stability', () => {
    it('should memoize context value', async () => {
      mockGetBalance.mockResolvedValue({ balance: 100 })

      const values: ReturnType<typeof useToken>[] = []

      render(
        <TokenProvider>
          <TestConsumer
            testFn={(token) => {
              values.push(token)
            }}
          />
        </TokenProvider>,
      )

      await waitFor(() => {
        expect(mockGetBalance).toHaveBeenCalled()
      })

      // The refreshBalance function should be stable
      if (values.length >= 2) {
        expect(values[0].refreshBalance).toBe(values[1].refreshBalance)
      }
    })
  })

  describe('balance value handling', () => {
    it('should handle zero balance', async () => {
      mockGetBalance.mockResolvedValue({ balance: 0 })

      render(
        <TokenProvider>
          <TokenDisplay />
        </TokenProvider>,
      )

      await waitFor(() => {
        expect(screen.getByTestId('balance')).toHaveTextContent('0')
      })
    })

    it('should handle large balance', async () => {
      mockGetBalance.mockResolvedValue({ balance: 999999 })

      render(
        <TokenProvider>
          <TokenDisplay />
        </TokenProvider>,
      )

      await waitFor(() => {
        expect(screen.getByTestId('balance')).toHaveTextContent('999999')
      })
    })
  })
})
