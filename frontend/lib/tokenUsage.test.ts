import { describe, expect, it } from 'vitest'
import en from '../public/locales/en/translation.json'
import zh from '../public/locales/zh/translation.json'
import {
  LOW_TOKEN_BALANCE,
  formatDayBucket,
  formatTokenAmount,
  isLowTokenBalance,
  transactionTypeLabel,
  usageBucketLabel,
  TRANSACTION_TYPE_KEYS,
  TRANSACTION_TYPES,
} from './tokenUsage'

describe('token usage presentation', () => {
  it('warns at or below the threshold and stays quiet above it', () => {
    expect(isLowTokenBalance(LOW_TOKEN_BALANCE)).toBe(true)
    expect(isLowTokenBalance(LOW_TOKEN_BALANCE - 1)).toBe(true)
    expect(isLowTokenBalance(LOW_TOKEN_BALANCE + 0.01)).toBe(false)
    expect(isLowTokenBalance(0)).toBe(true)
  })

  it('has no warning while the balance is unknown', () => {
    expect(isLowTokenBalance(null)).toBe(false)
  })

  it('translates known ledger types and keeps unknown ones readable', () => {
    const translate = (key: string) => `t:${key}`

    expect(transactionTypeLabel(translate, 'note_generation')).toBe('t:token_usage_type_note_generation')
    expect(transactionTypeLabel(translate, 'stripe_payment')).toBe('t:token_usage_type_stripe_payment')
    expect(transactionTypeLabel(translate, 'gateway_compat')).toBe('t:token_usage_type_gateway_compat')
    expect(transactionTypeLabel(translate, 'gateway_compat_reserve')).toBe(
      't:token_usage_type_gateway_compat_reserve'
    )
    expect(transactionTypeLabel(translate, 'knowledge_suggestion')).toBe(
      't:token_usage_type_knowledge_suggestion',
    )
    expect(transactionTypeLabel(translate, 'term_extraction')).toBe('t:token_usage_type_term_extraction')
    expect(transactionTypeLabel(translate, 'future_type')).toBe('future_type')
  })

  it('has a label in both languages for every ledger type the filter offers', () => {
    for (const type of TRANSACTION_TYPES) {
      const key = TRANSACTION_TYPE_KEYS[type]
      expect(en, type).toHaveProperty([key])
      expect(zh, type).toHaveProperty([key])
    }
  })

  it('labels knowledge suggestion and term extraction usage in both languages', () => {
    expect(en.token_usage_type_knowledge_suggestion).toBe('Knowledge suggestions')
    expect(en.token_usage_type_term_extraction).toBe('Knowledge suggestions')
    expect(zh.token_usage_type_knowledge_suggestion).toBe('建议知识点')
    expect(zh.token_usage_type_term_extraction).toBe('建议知识点')
  })

  it('names usage buckets per dimension and keeps unknown ids readable', () => {
    const translate = (key: string) => `t:${key}`

    expect(usageBucketLabel(translate, 'purpose', 'vibe_study')).toBe('t:token_usage_type_vibe_study')
    expect(usageBucketLabel(translate, 'purpose', 'knowledge_suggestion')).toBe(
      't:token_usage_type_knowledge_suggestion',
    )
    expect(usageBucketLabel(translate, 'purpose', '')).toBe('t:token_usage_model_unattributed')
    expect(usageBucketLabel(translate, 'plugin', '')).toBe('t:token_usage_plugin_core')
    expect(usageBucketLabel(translate, 'plugin', 'third-party')).toBe('third-party')
    expect(usageBucketLabel(translate, 'provider', 'pi')).toBe('pi')
    expect(usageBucketLabel(translate, 'provider', '')).toBe('t:token_usage_model_unattributed')
    expect(usageBucketLabel(translate, 'capability', 'stt')).toBe('t:token_usage_capability_stt')
  })

  it('keeps a non-zero amount below two decimals visible', () => {
    expect(formatTokenAmount(0.004)).toBe('<0.01')
    expect(formatTokenAmount(0.009999)).toBe('<0.01')
    expect(formatTokenAmount(-0.000001)).toBe('-<0.01')
    expect(formatTokenAmount(0.01)).toBe('0.01')
    expect(formatTokenAmount(0)).toBe('0')
  })

  it('formats token amounts with grouping and at most two decimals', () => {
    expect(formatTokenAmount(1200)).toBe('1,200')
    expect(formatTokenAmount(62.6)).toBe('62.6')
    expect(formatTokenAmount(0.1)).toBe('0.1')
  })

  it('distinguishes model tokens from credits', () => {
    expect(en.token_usage_column_tokens).toBe('Model tokens')
    expect(en.token_usage_column_amount).toBe('Credits')
  })

  it('labels day buckets as month and day', () => {
    expect(formatDayBucket('2026-12-05')).toBe('12/5')
    expect(formatDayBucket('broken')).toBe('broken')
  })
})
