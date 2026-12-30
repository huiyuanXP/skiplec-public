import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { controlQuietButton } from '@/components/ui/controls'
import { settingsSectionUrl } from '@/pages/Settings/settingsRouting'
import { isDismissed, rememberDismissal } from '@/lib/dismissals'

export function TranscriptPrecisionNotice({ taskId, seconds }: { taskId: string; seconds: number }): JSX.Element | null {
  const { t } = useTranslation()
  const key = `skiplec.transcript-precision.dismissed:${taskId}:${seconds}`
  const [dismissed, setDismissed] = useState(() => isDismissed(key))
  if (dismissed) return null
  return (
    <div className="shrink-0 px-2 pt-2 lg:px-3">
      <p className="flex flex-wrap items-center gap-x-row gap-y-tight text-xs text-muted-foreground">
        <span>
          {t('This recording has no sentence timestamps, so jumps land within about {{seconds}} seconds.', {
            seconds,
          })}
        </span>
        <a
          href={settingsSectionUrl('models', 'transcription')}
          target="_blank"
          rel="noopener noreferrer"
          className="underline decoration-foreground/20 underline-offset-2 hover:text-foreground"
        >
          {t('Transcription settings')}
        </a>
        <button
          type="button"
          className={`${controlQuietButton} h-auto min-h-8 shrink whitespace-normal text-xs`}
          onClick={() => {
            rememberDismissal(key)
            setDismissed(true)
          }}
        >
          {t('Got it')}
        </button>
      </p>
    </div>
  )
}
