import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { useAuth } from '../contexts/AuthContext'
import { apiService } from '../services/api'
import { ApiError } from '../services/api/client'
import { cn } from '@/lib/utils'
import { controlButton } from './ui/controls'
import { Tooltip } from './ui/Tooltip'

function formatPurgeDate(value: string): string | null {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

/** Global reminder for a signed-in account whose deletion grace period is running. */
export function DeletionBanner(): JSX.Element | null {
  const { t } = useTranslation()
  const { user, setDeletionPurgeAfter } = useAuth()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const actionRef = useRef(0)
  const purgeAfter = user?.deletionPurgeAfter ?? null

  useEffect(
    () => () => {
      actionRef.current += 1
    },
    [],
  )

  useEffect(() => {
    setError(null)
  }, [purgeAfter])

  const handleCancel = useCallback(async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    const runId = ++actionRef.current
    try {
      await apiService.cancelAccountDeletion()
      if (runId !== actionRef.current) return
      setDeletionPurgeAfter(null)
    } catch (err) {
      if (runId !== actionRef.current) return
      setError(
        err instanceof ApiError && err.statusCode === 401
          ? t('Your session ended. Sign in again to cancel the deletion.')
          : t('Could not cancel the deletion.'),
      )
    } finally {
      if (runId === actionRef.current) setBusy(false)
    }
  }, [busy, setDeletionPurgeAfter, t])

  if (!user || !purgeAfter) return null
  const date = formatPurgeDate(purgeAfter)

  return (
    <section
      aria-label={t('Account deletion scheduled')}
      className="shrink-0 border-b border-destructive/20 bg-destructive/10 px-4 py-2.5 text-sm text-foreground"
    >
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 gap-y-2">
        <span>
          {date
            ? t('Account deletion is scheduled for {{date}}. Cancel it before then to keep your account.', {
                date,
              })
            : t('Account deletion is scheduled. Cancel it before the purge date to keep your account.')}
        </span>
        <Tooltip>
          <button
            type="button"
            onClick={() => void handleCancel()}
            disabled={busy}
            aria-busy={busy}
            className={cn(controlButton, 'h-8 px-3')}
          >
            {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
            {t('Cancel deletion')}
          </button>
        </Tooltip>
        {error && (
          <p role="alert" className="w-full text-destructive">
            {error}
          </p>
        )}
      </div>
    </section>
  )
}
