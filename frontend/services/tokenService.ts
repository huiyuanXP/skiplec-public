/**
 * Token Service
 *
 * Provides functions for interacting with the token balance and Stripe payment APIs.
 */
import { API_BASE_URL, ApiError, authFetch } from './api'

/**
 * Response from the token balance endpoint.
 */
export interface TokenBalanceResponse {
  balance: number
}

/**
 * Token package available for purchase.
 */
export interface TokenPackage {
  id: string
  price_cents: number
  tokens: number
  name: string
}

/**
 * Response from the checkout session creation endpoint.
 */
export interface CheckoutSessionResponse {
  checkout_url: string
}

/** Model calls summed under one key of a usage grouping. */
export interface UsageBucket {
  key: string
  cost: number
  tokens: number | null
  count: number
}

/** Where the signed-in user's tokens went over the requested window. */
export interface UsageSummary {
  days: number
  total_cost: number
  total_tokens: number | null
  total_count: number
  by_day: UsageBucket[]
  by_model: UsageBucket[]
  by_purpose: UsageBucket[]
  /** The empty key stands for the core app. */
  by_plugin: UsageBucket[]
  by_provider: UsageBucket[]
  by_capability: UsageBucket[]
}

/** One row of the signed-in user's token ledger. */
export interface TokenTransaction {
  id: string
  created_at: string
  amount: number
  kind: 'charge' | 'credit'
  transaction_type: string
  model: string | null
  total_tokens: number | null
  description: string | null
}

/** One page of the signed-in user's token ledger. */
export interface TokenTransactionPage {
  items: TokenTransaction[]
  page: number
  limit: number
  total: number
  has_more: boolean
}

/** Filters accepted by the ledger endpoint. */
export interface TransactionQuery {
  page?: number
  limit?: number
  kind?: 'all' | 'charge' | 'credit'
  transaction_type?: string
  model?: string
}

/**
 * Get one page of the current user's token ledger.
 *
 * @throws ApiError if the request fails
 */
export async function getTransactions(query: TransactionQuery = {}): Promise<TokenTransactionPage> {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) params.set(key, String(value))
  }
  const suffix = params.toString()
  const response = await authFetch(`${API_BASE_URL}/tokens/transactions${suffix ? `?${suffix}` : ''}`)
  return response.json()
}

/**
 * Get the current user's usage totals by day, model, purpose, plugin, provider and capability.
 *
 * @throws ApiError if the request fails
 */
export async function getUsageSummary(days = 30): Promise<UsageSummary> {
  const response = await authFetch(`${API_BASE_URL}/tokens/usage-summary?days=${days}`)
  return response.json()
}

/**
 * Validates that a checkout URL is a legitimate Stripe URL.
 * This prevents redirect attacks where a compromised backend returns malicious URLs.
 *
 * @param url - The checkout URL to validate
 * @returns true if the URL is a valid Stripe checkout URL
 */
function isValidStripeCheckoutUrl(url: string): boolean {
  try {
    const urlObj = new URL(url)

    // Must be HTTPS for security
    if (urlObj.protocol !== 'https:') {
      return false
    }

    // Only allow Stripe checkout domains
    const allowedDomains = ['checkout.stripe.com', 'pay.stripe.com']

    return allowedDomains.some((domain) => urlObj.hostname === domain || urlObj.hostname.endsWith(`.${domain}`))
  } catch {
    return false
  }
}

/**
 * Get the current user's token balance.
 *
 * @returns Promise resolving to the token balance response
 * @throws ApiError if the request fails
 */
export async function getBalance(): Promise<TokenBalanceResponse> {
  const response = await authFetch(`${API_BASE_URL}/tokens/balance`)
  return response.json()
}

/**
 * Get available token packages for purchase.
 *
 * @returns Promise resolving to an array of token packages
 * @throws ApiError if the request fails
 */
export async function getPackages(): Promise<TokenPackage[]> {
  const response = await authFetch(`${API_BASE_URL}/stripe/packages`)
  return response.json()
}

/**
 * Create a Stripe checkout session for purchasing tokens.
 *
 * @param packageId - The ID of the package to purchase
 * @returns Promise resolving to the checkout session with redirect URL
 * @throws ApiError if the request fails
 */
export async function createCheckoutSession(packageId: string): Promise<CheckoutSessionResponse> {
  const response = await authFetch(`${API_BASE_URL}/stripe/create-checkout-session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      package_id: packageId,
      success_url: `${window.location.origin}/tokens?success=true`,
      cancel_url: `${window.location.origin}/tokens?canceled=true`,
    }),
  })
  const data: CheckoutSessionResponse = await response.json()

  // Validate the checkout URL to prevent redirect attacks
  if (!isValidStripeCheckoutUrl(data.checkout_url)) {
    throw new ApiError('Invalid checkout URL received from server', 500, 'INVALID_CHECKOUT_URL')
  }

  return data
}
