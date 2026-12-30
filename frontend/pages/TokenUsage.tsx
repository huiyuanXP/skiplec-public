import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { explainError } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'
import {
  controlButton,
  controlField,
  controlPrimaryButton,
  controlSegmentButton,
  controlSegmentTrack,
  rowList,
} from '@/components/ui/controls'
import { EmptyState } from '@/components/ui/EmptyState'
import { PageSection } from '@/components/ui/PageSection'
import { Tooltip } from '@/components/ui/Tooltip'
import { IS_LOCAL_AUTH_MODE } from '../contexts/AuthContext'
import { captureError } from '../lib/errors'
import {
  formatDayBucket,
  formatTokenAmount,
  transactionTypeLabel,
  usageBucketLabel,
  TRANSACTION_TYPES,
  UNATTRIBUTED_MODEL,
  USAGE_DIMENSIONS,
  UsageDimension,
} from '../lib/tokenUsage'
import {
  getTransactions,
  getUsageSummary,
  TokenTransaction,
  TokenTransactionPage,
  UsageBucket,
  UsageSummary,
} from '../services/tokenService'

const PAGE_SIZE = 10
const SUMMARY_DAYS = 30

/** What the headline and bar lengths measure: credits, or model tokens when nothing was charged. */
type UsageMetric = 'cost' | 'tokens'

function bucketMetric(bucket: UsageBucket, metric: UsageMetric): number | null {
  return metric === 'cost' ? bucket.cost : bucket.tokens
}

function formatMetric(value: number | null): string {
  return value === null ? '—' : formatTokenAmount(value)
}

const DIMENSION_LABEL_KEYS: Record<UsageDimension, string> = {
  purpose: 'token_usage_group_purpose',
  model: 'token_usage_group_model',
  plugin: 'token_usage_group_plugin',
  provider: 'token_usage_group_provider',
  capability: 'token_usage_group_capability',
}

const METRIC_COPY_KEYS: Record<UsageMetric, { unit: string; line: string; busiest: string }> = {
  cost: {
    unit: 'token_usage_unit_credits',
    line: 'token_usage_day_line',
    busiest: 'token_usage_busiest_day',
  },
  tokens: {
    unit: 'token_usage_unit_tokens',
    line: 'token_usage_day_tokens_line',
    busiest: 'token_usage_busiest_day_tokens',
  },
}

function LoadingLine() {
  const { t } = useTranslation()
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {t('Loading')}
    </p>
  )
}

function SectionError({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-row">
      <span className="text-sm text-destructive">{explainError(message, t)}</span>
      <Tooltip>
        <button type="button" onClick={onRetry} className={controlButton}>
          {t('Retry')}
        </button>
      </Tooltip>
    </div>
  )
}

function useUsageSummary() {
  const [summary, setSummary] = useState<UsageSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let active = true
    setLoading(true)
    setError(null)
    getUsageSummary(SUMMARY_DAYS)
      .then((data) => {
        if (active) setSummary(data)
      })
      .catch((failure: unknown) => {
        if (active) setError(captureError(failure, 'token-usage-summary'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [reload])

  const retry = useCallback(() => setReload((count) => count + 1), [])
  return { summary, loading, error, retry }
}

function UsageHeadline({ summary, metric }: { summary: UsageSummary; metric: UsageMetric }) {
  const { t } = useTranslation()
  const headline = metric === 'cost' ? summary.total_cost : summary.total_tokens
  const purpose = summary.by_purpose.find((bucket) => bucket.key)
  const model = summary.by_model.find((bucket) => bucket.key)
  const details = [
    t('token_usage_call_count', { count: summary.total_count, times: formatTokenAmount(summary.total_count) }),
    metric === 'cost' && t('token_usage_breakdown_tokens', { tokens: formatMetric(summary.total_tokens) }),
    purpose && t('token_usage_top_purpose', { purpose: usageBucketLabel(t, 'purpose', purpose.key) }),
    model && t('token_usage_top_model', { model: model.key }),
  ]

  return (
    <div className="grid gap-tight">
      <p className="flex flex-wrap items-baseline gap-1.5">
        <span className="font-serif text-4xl font-medium tabular-nums text-foreground">
          {formatMetric(headline)}
        </span>
        <span className="text-sm text-muted-foreground">
          {t(METRIC_COPY_KEYS[metric].unit, { count: headline ?? 0 })}
        </span>
      </p>
      <p className="break-words text-sm text-muted-foreground">{details.filter(Boolean).join(' · ')}</p>
    </div>
  )
}

function DailyUsageChart({ summary, metric }: { summary: UsageSummary; metric: UsageMetric }) {
  const { t } = useTranslation()
  const [activeDay, setActiveDay] = useState<string | null>(null)
  const barsRef = useRef<HTMLDivElement>(null)
  const buckets = summary.by_day
  const copy = METRIC_COPY_KEYS[metric]
  // Each translation names its number after the metric: `{{cost}}` or `{{tokens}}`.
  const day = (key: string, value: number | null) => ({ date: key, [metric]: formatMetric(value) })
  const max = buckets.reduce((highest, bucket) => Math.max(highest, bucketMetric(bucket, metric) ?? 0), 0)
  const first = buckets[0]
  const last = buckets[buckets.length - 1]
  const busiest = buckets.find((bucket) => max > 0 && bucketMetric(bucket, metric) === max)
  const active = buckets.find((bucket) => bucket.key === activeDay)

  // A touch pointer leaves as soon as the finger lifts, so a tapped day holds until a press elsewhere.
  useEffect(() => {
    if (activeDay === null) return
    const release = (event: PointerEvent) => {
      if (!barsRef.current?.contains(event.target as Node)) setActiveDay(null)
    }
    document.addEventListener('pointerdown', release)
    return () => document.removeEventListener('pointerdown', release)
  }, [activeDay])

  return (
    <figure aria-label={t('token_usage_daily_title')} className="flex flex-col gap-tight">
      <p data-testid="usage-reading" className="h-5 truncate text-sm tabular-nums text-muted-foreground">
        {active
          ? t(copy.line, day(active.key, bucketMetric(active, metric)))
          : busiest && t(copy.busiest, day(busiest.key, bucketMetric(busiest, metric)))}
      </p>
      <div
        ref={barsRef}
        className="flex h-28 gap-0.5 border-b border-border"
        aria-hidden="true"
        onPointerLeave={(event) => {
          if (event.pointerType !== 'touch') setActiveDay(null)
        }}
      >
        {buckets.map((bucket) => {
          const value = bucketMetric(bucket, metric) ?? 0
          return (
            <div
              key={bucket.key}
              data-day={bucket.key}
              className="flex h-full flex-1 items-end justify-center"
              onPointerEnter={() => setActiveDay(bucket.key)}
              onPointerDown={() => setActiveDay(bucket.key)}
            >
              {value > 0 && (
                <div
                  className={cn('w-full max-w-6 rounded-t-sm', bucket === active ? 'bg-foreground' : 'bg-foreground/50')}
                  style={{ height: `${Math.max(4, Math.round((value / max) * 100))}%` }}
                />
              )}
            </div>
          )
        })}
      </div>
      <div className="flex justify-between gap-row text-xs tabular-nums text-muted-foreground">
        <span>{first ? formatDayBucket(first.key) : ''}</span>
        <span>{t('token_usage_utc_note')}</span>
        <span>{last ? formatDayBucket(last.key) : ''}</span>
      </div>
      <ul className="sr-only">
        {buckets
          .filter((bucket) => (bucketMetric(bucket, metric) ?? 0) > 0)
          .map((bucket) => (
            <li key={bucket.key}>{t(copy.line, day(bucket.key, bucketMetric(bucket, metric)))}</li>
          ))}
      </ul>
    </figure>
  )
}

function UsageBreakdown({ summary, metric }: { summary: UsageSummary; metric: UsageMetric }) {
  const { t } = useTranslation()
  const headingId = useId()
  const [dimension, setDimension] = useState<UsageDimension>('purpose')
  const buckets = summary[`by_${dimension}`]
  const max = buckets.reduce((highest, bucket) => Math.max(highest, bucketMetric(bucket, metric) ?? 0), 0)

  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-row">
      <div className="flex flex-wrap items-center justify-between gap-row">
        <h3 id={headingId} className="font-serif text-base font-medium text-foreground">
          {t('token_usage_breakdown_title')}
        </h3>
        <div
          role="group"
          aria-label={t('token_usage_breakdown_group')}
          className={cn(controlSegmentTrack, 'max-w-full overflow-x-auto')}
        >
          {USAGE_DIMENSIONS.map((value) => (
            <Tooltip key={value}>
              <button
                type="button"
                aria-pressed={dimension === value}
                onClick={() => setDimension(value)}
                className={cn(controlSegmentButton, 'shrink-0 whitespace-nowrap')}
              >
                {t(DIMENSION_LABEL_KEYS[value])}
              </button>
            </Tooltip>
          ))}
        </div>
      </div>
      <ul className="space-y-3">
        {buckets.map((bucket) => {
          const label = usageBucketLabel(t, dimension, bucket.key)
          const tokens = t('token_usage_breakdown_tokens', { tokens: formatMetric(bucket.tokens) })
          const calls = t('token_usage_call_count', { count: bucket.count, times: formatTokenAmount(bucket.count) })
          const value = bucketMetric(bucket, metric) ?? 0
          return (
            <li key={bucket.key}>
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="min-w-0 truncate text-sm text-foreground" title={label}>
                  {label}
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  <span className="text-sm text-foreground">
                    {metric === 'cost'
                      ? t('token_usage_breakdown_credits', { cost: formatTokenAmount(bucket.cost) })
                      : tokens}
                  </span>
                  {metric === 'cost' && ` · ${tokens}`}
                  {` · ${calls}`}
                </span>
              </div>
              <div
                className="mt-1 h-1.5 rounded-sm bg-foreground/50"
                style={{ width: `${max > 0 ? (value / max) * 100 : 0}%` }}
                aria-hidden="true"
              />
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function UsageEmpty() {
  const { t } = useTranslation()
  if (!IS_LOCAL_AUTH_MODE) return <p className="text-sm text-muted-foreground">{t('token_usage_empty_line')}</p>
  return (
    <EmptyState
      title={t('token_usage_empty_title', { days: SUMMARY_DAYS })}
      action={
        <Link to="/html-notes" className={controlPrimaryButton}>
          {t('token_usage_empty_action')}
        </Link>
      }
    >
      {t('token_usage_empty_body')}
    </EmptyState>
  )
}

/** 30-day headline, daily bars and breakdown, shared by both editions. */
function UsageOverview({ usage }: { usage: ReturnType<typeof useUsageSummary> }) {
  const { summary, loading, error, retry } = usage
  // Self-hosted installs never bill, so they always measure tokens.
  const metric: UsageMetric = !IS_LOCAL_AUTH_MODE && summary && summary.total_cost > 0 ? 'cost' : 'tokens'

  return (
    <>
      {error && <SectionError message={error} onRetry={retry} />}
      {!summary ? (
        loading && <LoadingLine />
      ) : summary.total_count === 0 ? (
        <UsageEmpty />
      ) : (
        <>
          <UsageHeadline summary={summary} metric={metric} />
          {/* Calls such as PDF parsing carry no tokens, which leaves nothing to chart. */}
          {summary.by_day.some((bucket) => (bucketMetric(bucket, metric) ?? 0) > 0) && (
            <DailyUsageChart summary={summary} metric={metric} />
          )}
          <UsageBreakdown summary={summary} metric={metric} />
        </>
      )}
    </>
  )
}

function TransactionTable({
  page,
  feature,
  model,
  features,
  models,
  history,
  loading,
  error,
  onFeatureChange,
  onModelChange,
  onPageChange,
  onClearFilters,
  onRetry,
}: {
  page: number
  feature: string
  model: string
  features: readonly string[]
  models: string[]
  history: TokenTransactionPage | null
  loading: boolean
  error: string | null
  onFeatureChange: (value: string) => void
  onModelChange: (value: string) => void
  onPageChange: (page: number) => void
  onClearFilters: () => void
  onRetry: () => void
}) {
  const { t, i18n } = useTranslation()
  const items: TokenTransaction[] = history?.items ?? []
  const total = history?.total ?? 0
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const locale = i18n.resolvedLanguage || i18n.language || undefined
  const formatTime = (iso: string) => new Date(iso).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })

  const filtered = feature !== '' || model !== ''
  // Filters belong to a ledger with rows; they stay put while a filter is set or a refresh runs.
  const showFilters = filtered || total > 0 || (loading && history !== null)
  const selectClass = cn(controlField, 'h-9 w-auto px-2')

  return (
    <PageSection
      title={t('token_usage_detail_title')}
      aria-busy={loading}
      actions={
        showFilters && (
          <>
            <label className="sr-only" htmlFor="token-usage-feature-filter">
              {t('token_usage_filter_feature')}
            </label>
            <select
              id="token-usage-feature-filter"
              className={selectClass}
              value={feature}
              onChange={(event) => onFeatureChange(event.target.value)}
            >
              <option value="">{t('token_usage_filter_all_features')}</option>
              {features.map((value) => (
                <option key={value} value={value}>
                  {transactionTypeLabel(t, value)}
                </option>
              ))}
            </select>
            <label className="sr-only" htmlFor="token-usage-model-filter">
              {t('token_usage_filter_model')}
            </label>
            <select
              id="token-usage-model-filter"
              className={cn(selectClass, 'max-w-48')}
              value={model}
              onChange={(event) => onModelChange(event.target.value)}
            >
              <option value="">{t('token_usage_filter_all_models')}</option>
              {models.map((value) => (
                <option key={value} value={value === '' ? UNATTRIBUTED_MODEL : value}>
                  {value === '' ? t('token_usage_model_unattributed') : value}
                </option>
              ))}
            </select>
          </>
        )
      }
    >
      {error ? (
        <SectionError message={error} onRetry={onRetry} />
      ) : loading && items.length === 0 ? (
        <LoadingLine />
      ) : items.length === 0 ? (
        <div className="flex flex-wrap items-center gap-row">
          <p className="text-sm text-muted-foreground">
            {t(filtered ? 'token_usage_detail_filtered_empty' : 'token_usage_detail_empty')}
          </p>
          {filtered && (
            <Tooltip>
              <button type="button" onClick={onClearFilters} className={controlButton}>
                {t('Clear filters')}
              </button>
            </Tooltip>
          )}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[34rem] border-collapse text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground/70">
                <th scope="col" className="border-b border-border py-2 pr-3 font-medium">
                  {t('token_usage_column_time')}
                </th>
                <th scope="col" className="border-b border-border py-2 pr-3 font-medium">
                  {t('token_usage_column_feature')}
                </th>
                <th scope="col" className="border-b border-border py-2 pr-3 font-medium">
                  {t('token_usage_column_model')}
                </th>
                <th scope="col" className="border-b border-border py-2 pr-3 text-right font-medium">
                  {t('token_usage_column_tokens')}
                </th>
                <th scope="col" className="border-b border-border py-2 text-right font-medium">
                  {t('token_usage_column_amount')}
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id} className="align-baseline">
                  <td className="border-b border-border/60 py-2 pr-3 text-xs tabular-nums text-muted-foreground">
                    {formatTime(item.created_at)}
                  </td>
                  <td className="border-b border-border/60 py-2 pr-3 text-foreground">
                    {transactionTypeLabel(t, item.transaction_type)}
                  </td>
                  <td
                    className="max-w-40 truncate border-b border-border/60 py-2 pr-3 text-xs text-muted-foreground"
                    title={item.model ?? undefined}
                  >
                    {item.model ?? '—'}
                  </td>
                  <td className="border-b border-border/60 py-2 pr-3 text-right text-xs tabular-nums text-muted-foreground">
                    {item.total_tokens === null ? '—' : formatTokenAmount(item.total_tokens)}
                  </td>
                  <td
                    className={cn(
                      'border-b border-border/60 py-2 text-right text-xs tabular-nums',
                      item.kind === 'credit' ? 'text-foreground/70' : 'text-foreground',
                    )}
                  >
                    {item.kind === 'credit' ? '+' : ''}
                    {formatTokenAmount(item.amount)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!error && (pages > 1 || page > 1) && (
        <div className="flex items-center justify-between gap-row text-xs text-muted-foreground">
          <span>{t('token_usage_total_rows', { total })}</span>
          <div className="flex items-center gap-2">
            <Tooltip>
              <button
                type="button"
                onClick={() => onPageChange(page - 1)}
                disabled={loading || page <= 1}
                className={controlButton}
              >
                {t('token_usage_prev_page')}
              </button>
            </Tooltip>
            <span aria-live="polite">{t('token_usage_page_of', { page, pages })}</span>
            <Tooltip>
              <button
                type="button"
                onClick={() => onPageChange(page + 1)}
                disabled={loading || !history?.has_more}
                className={controlButton}
              >
                {t('token_usage_next_page')}
              </button>
            </Tooltip>
          </div>
        </div>
      )}
    </PageSection>
  )
}

function PurchaseHistory({
  purchases,
  loading,
  error,
  stripeEnabled,
  onRetry,
}: {
  purchases: TokenTransactionPage | null
  loading: boolean
  error: string | null
  stripeEnabled: boolean
  onRetry: () => void
}) {
  const { t } = useTranslation()
  const items = purchases?.items ?? []

  return (
    <PageSection title={t('token_usage_purchases_title')}>
      {error ? (
        <SectionError message={error} onRetry={onRetry} />
      ) : loading && !purchases ? (
        <LoadingLine />
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {stripeEnabled ? t('token_usage_purchases_empty') : t('token_usage_purchases_stripe_disabled')}
        </p>
      ) : (
        <ul className={rowList}>
          {items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-baseline justify-between gap-2 py-3 text-sm">
              <span className="text-foreground">{item.description || t('token_usage_type_stripe_payment')}</span>
              <span className="flex items-center gap-3 text-xs text-muted-foreground">
                <span className="tabular-nums">{new Date(item.created_at).toLocaleDateString()}</span>
                <span className="tabular-nums text-foreground">+{formatTokenAmount(item.amount)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </PageSection>
  )
}

/**
 * The self-hosted `/tokens` content: recorded usage only. `header` receives the
 * note naming the window, which shows once there are calls to report.
 */
export function LocalUsage({ header }: { header: (note: ReactNode) => ReactNode }) {
  const { t } = useTranslation()
  const usage = useUsageSummary()
  const days = usage.summary?.days ?? SUMMARY_DAYS

  return (
    <>
      {header(
        usage.summary && usage.summary.total_count > 0 ? (
          <span className="text-sm text-muted-foreground">{t('token_usage_recent_days', { days })}</span>
        ) : null,
      )}
      <PageSection title={t('token_usage_summary_title')} titleHidden>
        <UsageOverview usage={usage} />
      </PageSection>
    </>
  )
}

/**
 * The usage sections of the hosted `/tokens`: the 30-day overview, the paginated
 * ledger with feature and model filters, and the Stripe purchase list.
 */
export function TokenUsage({ stripeEnabled }: { stripeEnabled: boolean }) {
  const { t } = useTranslation()
  const usage = useUsageSummary()

  const [page, setPage] = useState(1)
  const [feature, setFeature] = useState('')
  const [model, setModel] = useState('')
  const [history, setHistory] = useState<TokenTransactionPage | null>(null)
  const [historyLoading, setHistoryLoading] = useState(true)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [historyReload, setHistoryReload] = useState(0)

  const [purchases, setPurchases] = useState<TokenTransactionPage | null>(null)
  const [purchasesLoading, setPurchasesLoading] = useState(true)
  const [purchasesError, setPurchasesError] = useState<string | null>(null)
  const [purchasesReload, setPurchasesReload] = useState(0)

  useEffect(() => {
    let active = true
    setHistoryLoading(true)
    setHistoryError(null)
    getTransactions({
      page,
      limit: PAGE_SIZE,
      kind: model ? 'charge' : undefined,
      transaction_type: feature || undefined,
      model: model === UNATTRIBUTED_MODEL ? '' : model || undefined,
    })
      .then((data) => {
        if (active) setHistory(data)
      })
      .catch((error: unknown) => {
        if (active) setHistoryError(captureError(error, 'token-usage-history'))
      })
      .finally(() => {
        if (active) setHistoryLoading(false)
      })
    return () => {
      active = false
    }
  }, [page, feature, model, historyReload])

  useEffect(() => {
    let active = true
    setPurchasesLoading(true)
    setPurchasesError(null)
    getTransactions({ limit: 5, kind: 'credit', transaction_type: 'stripe_payment' })
      .then((data) => {
        if (active) setPurchases(data)
      })
      .catch((error: unknown) => {
        if (active) setPurchasesError(captureError(error, 'token-usage-purchases'))
      })
      .finally(() => {
        if (active) setPurchasesLoading(false)
      })
    return () => {
      active = false
    }
  }, [purchasesReload])

  const handleFeatureChange = useCallback((value: string) => {
    setFeature(value)
    setPage(1)
  }, [])

  const handleModelChange = useCallback((value: string) => {
    setModel(value)
    setPage(1)
  }, [])

  const handleClearFilters = useCallback(() => {
    setFeature('')
    setModel('')
    setPage(1)
  }, [])

  const models = usage.summary?.by_model.map((bucket) => bucket.key) ?? []

  return (
    <>
      <PageSection title={t('token_usage_recent_title', { days: usage.summary?.days ?? SUMMARY_DAYS })}>
        <UsageOverview usage={usage} />
      </PageSection>

      <TransactionTable
        page={page}
        feature={feature}
        model={model}
        features={TRANSACTION_TYPES}
        models={models}
        history={history}
        loading={historyLoading}
        error={historyError}
        onFeatureChange={handleFeatureChange}
        onModelChange={handleModelChange}
        onPageChange={setPage}
        onClearFilters={handleClearFilters}
        onRetry={() => setHistoryReload((count) => count + 1)}
      />

      <PurchaseHistory
        purchases={purchases}
        loading={purchasesLoading}
        error={purchasesError}
        stripeEnabled={stripeEnabled}
        onRetry={() => setPurchasesReload((count) => count + 1)}
      />
    </>
  )
}
