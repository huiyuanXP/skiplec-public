import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { settingsSectionUrl } from '@/pages/Settings/settingsRouting'
import { cn } from '@/lib/utils'
import type { TranscriptionIssue } from '@/services/api'

interface TranscriptionNoticeProps {
  issue: TranscriptionIssue
  detail?: ReactNode
  alert?: boolean
  className?: string
}

export function TranscriptionNotice({
  issue,
  detail,
  alert = false,
  className,
}: TranscriptionNoticeProps): JSX.Element {
  const { t } = useTranslation()
  return (
    <p
      role={alert ? 'alert' : undefined}
      className={cn('text-xs text-muted-foreground', className)}
    >
      {explainError(issue.message, t)}
      {detail && <> {detail}</>}{' '}
      <a
        href={settingsSectionUrl('models', 'transcription')}
        target="_blank"
        rel="noopener noreferrer"
        className="underline decoration-foreground/20 underline-offset-2 hover:text-foreground"
      >
        {t('Set up transcription')}
      </a>
    </p>
  )
}
