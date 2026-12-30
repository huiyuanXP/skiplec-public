import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { Network } from 'lucide-react'
import { controlButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'

interface MapNoticeProps {
  title: string
  role?: 'alert' | 'status'
  children: ReactNode
}

/** The empty, loading and error states of a map: a centered icon, a title and one line of text. */
export function MapNotice({ title, role = 'status', children }: MapNoticeProps): JSX.Element {
  return (
    <div
      role={role}
      className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-6 text-center"
    >
      <Network aria-hidden="true" className="size-6 text-muted-foreground" />
      <h2 className="font-serif text-base font-medium text-foreground">{title}</h2>
      <p className="max-w-[40ch] text-sm text-muted-foreground">{children}</p>
    </div>
  )
}

/** A bar above a map that stays on screen after it could not be read again. */
export function MapRefreshAlert({ message, onRetry }: { message: string; onRetry: () => void }): JSX.Element {
  const { t } = useTranslation()
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-destructive/10 px-3 py-1 text-xs text-foreground"
    >
      <span className="min-w-0 break-words">
        {t('The map could not be updated. It may be out of date.')} {explainError(message, t)}
      </span>
      <Tooltip>
        <button type="button" className={cn(controlButton, 'h-7 px-2 text-xs')} onClick={onRetry}>
          {t('Retry')}
        </button>
      </Tooltip>
    </div>
  )
}
