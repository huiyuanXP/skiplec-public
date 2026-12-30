import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  getBalance,
  getPackages,
  getTransactions,
  getUsageSummary,
  createCheckoutSession,
  TokenBalanceResponse,
  TokenPackage,
  CheckoutSessionResponse,
} from './tokenService'
import { ApiError } from './api'

// Mock fetch globally
const mockFetch = vi.fn()
global.fetch = mockFetch

// Mock localStorage
const mockLocalStorage = {
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  clear: vi.fn(),
  length: 0,
  key: vi.fn(),
}
Object.defineProperty(window, 'localStorage', { value: mockLocalStorage })

describe('tokenService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLocalStorage.getItem.mockReturnValue(null)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('getBalance', () => {
    it('should fetch token balance successfully', async () => {
      const mockResponse: TokenBalanceResponse = { balance: 500 }
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse),
      })

      const result = await getBalance()

      expect(result).toEqual(mockResponse)
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/tokens/balance'),
        expect.objectContaining({
          credentials: 'include',
        }),
      )
    })

    it('should include auth token in header when available', async () => {
      const mockToken = 'test-auth-token'
      mockLocalStorage.getItem.mockReturnValue(mockToken)

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ balance: 100 }),
      })

      await getBalance()

      const init = mockFetch.mock.calls[0][1] as RequestInit
      expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${mockToken}`)
    })

    it('should throw ApiError on non-ok response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        text: () => Promise.resolve('Not authenticated'),
      })

      await expect(getBalance()).rejects.toThrow(ApiError)
    })

    it('should throw ApiError with correct status code', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        text: () => Promise.resolve('Server error'),
      })

      try {
        await getBalance()
        expect.fail('Should have thrown an error')
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError)
        expect((error as ApiError).statusCode).toBe(500)
        expect(mockFetch).toHaveBeenCalledTimes(2)
      }
    })

    it('should return zero balance correctly', async () => {
      const mockResponse: TokenBalanceResponse = { balance: 0 }
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse),
      })

      const result = await getBalance()

      expect(result.balance).toBe(0)
    })

    it('should return large balance correctly', async () => {
      const mockResponse: TokenBalanceResponse = { balance: 1000000 }
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse),
      })

      const result = await getBalance()

      expect(result.balance).toBe(1000000)
    })
  })

  describe('getPackages', () => {
    const mockPackages: TokenPackage[] = [
      { id: 'basic', price_cents: 500, tokens: 500, name: 'Basic Pack' },
      { id: 'standard', price_cents: 1000, tokens: 1200, name: 'Standard Pack' },
      { id: 'premium', price_cents: 2500, tokens: 3500, name: 'Premium Pack' },
    ]

    it('should fetch packages successfully', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockPackages),
      })

      const result = await getPackages()

      expect(result).toEqual(mockPackages)
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/stripe/packages'),
        expect.objectContaining({
          credentials: 'include',
        }),
      )
    })

    it('should include auth token in header when available', async () => {
      const mockToken = 'test-auth-token'
      mockLocalStorage.getItem.mockReturnValue(mockToken)

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockPackages),
      })

      await getPackages()

      const init = mockFetch.mock.calls[0][1] as RequestInit
      expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${mockToken}`)
    })

    it('should return all package properties correctly', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockPackages),
      })

      const result = await getPackages()

      expect(result).toHaveLength(3)
      expect(result[0]).toEqual({
        id: 'basic',
        price_cents: 500,
        tokens: 500,
        name: 'Basic Pack',
      })
    })

    it('should throw ApiError on failure', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        text: () => Promise.resolve('Server error'),
      })

      await expect(getPackages()).rejects.toThrow(ApiError)
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })
  })

  describe('createCheckoutSession', () => {
    const mockCheckoutResponse: CheckoutSessionResponse = {
      checkout_url: 'https://checkout.stripe.com/c/pay/cs_test_123',
    }

    it('should create checkout session successfully', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockCheckoutResponse),
      })

      const result = await createCheckoutSession('standard')

      expect(result.checkout_url).toBe('https://checkout.stripe.com/c/pay/cs_test_123')
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/stripe/create-checkout-session'),
        expect.objectContaining({
          method: 'POST',
          credentials: 'include',
        }),
      )
    })

    it('should include package_id in request body', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockCheckoutResponse),
      })

      await createCheckoutSession('premium')

      const callArgs = mockFetch.mock.calls[0]
      const body = JSON.parse(callArgs[1].body)
      expect(body.package_id).toBe('premium')
    })

    it('should include success_url and cancel_url in request body', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockCheckoutResponse),
      })

      await createCheckoutSession('basic')

      const callArgs = mockFetch.mock.calls[0]
      const body = JSON.parse(callArgs[1].body)
      expect(body.success_url).toBeDefined()
      expect(body.cancel_url).toBeDefined()
      expect(body.success_url).toContain('/tokens')
      expect(body.cancel_url).toContain('/tokens')
    })

    it('should include auth token in header when available', async () => {
      const mockToken = 'test-auth-token'
      mockLocalStorage.getItem.mockReturnValue(mockToken)

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockCheckoutResponse),
      })

      await createCheckoutSession('standard')

      const init = mockFetch.mock.calls[0][1] as RequestInit
      expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${mockToken}`)
    })

    it('should throw ApiError on failure', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        text: () => Promise.resolve('Invalid package'),
      })

      await expect(createCheckoutSession('invalid')).rejects.toThrow(ApiError)
    })

    it('should throw ApiError with correct status code on 402', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 402,
        statusText: 'Payment Required',
        text: () => Promise.resolve('Insufficient balance'),
      })

      try {
        await createCheckoutSession('basic')
        expect.fail('Should have thrown an error')
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError)
        expect((error as ApiError).statusCode).toBe(402)
      }
    })

    it('should accept valid Stripe checkout URLs', async () => {
      const validUrls = ['https://checkout.stripe.com/c/pay/cs_test_123', 'https://pay.stripe.com/session/abc']

      for (const url of validUrls) {
        mockFetch.mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ checkout_url: url }),
        })

        const result = await createCheckoutSession('standard')
        expect(result.checkout_url).toBe(url)
      }
    })

    it('should reject invalid checkout URLs', async () => {
      const invalidUrls = [
        'https://phishing-stripe.com/checkout',
        'https://evil.com/stripe/checkout',
        'https://stripe.com.attacker.com/checkout',
        'http://checkout.stripe.com/session', // HTTP not HTTPS
        'javascript:alert(1)',
      ]

      for (const url of invalidUrls) {
        mockFetch.mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ checkout_url: url }),
        })

        await expect(createCheckoutSession('standard')).rejects.toThrow('Invalid checkout URL')
      }
    })
  })

  describe('getTransactions', () => {
    it('sends only the filters the caller set', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ items: [], total: 0 }) })

      await getTransactions({ page: 2, limit: 10, transaction_type: 'note_generation', model: undefined })

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/tokens/transactions?page=2&limit=10&transaction_type=note_generation'),
        expect.anything(),
      )
    })

    it('omits the query string when no filter is given', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ items: [], total: 0 }) })

      await getTransactions()

      expect(mockFetch).toHaveBeenCalledWith(expect.stringMatching(/\/tokens\/transactions$/), expect.anything())
    })

    it('keeps an empty model so the unattributed bucket can be filtered', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ items: [], total: 0 }) })

      await getTransactions({ page: 1, limit: 10, model: '' })

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/tokens/transactions?page=1&limit=10&model='),
        expect.anything(),
      )
    })
  })

  describe('getUsageSummary', () => {
    it('asks for the requested day window', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ days: 7, by_day: [] }) })

      await getUsageSummary(7)

      expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining('/tokens/usage-summary?days=7'), expect.anything())
    })
  })
})
