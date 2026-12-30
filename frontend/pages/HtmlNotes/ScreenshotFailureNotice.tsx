import { useTranslation } from 'react-i18next'
import { FolderOpen, RotateCcw } from 'lucide-react'
import { controlButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import type { ScreenshotFailure } from '@/services/api'
import { screenshotFailure } from './screenshotFailure'

interface ScreenshotFailureNoticeProps {
  failure: ScreenshotFailure
  onOpenMaterials: () => void
  onRegenerate: () => void
}

export function ScreenshotFailureNotice({
  failure,
  onOpenMaterials,
  onRegenerate,
}: ScreenshotFailureNoticeProps): JSX.Element {
  const { t } = useTranslation()
  const { key, values, replaceRecording } = screenshotFailure(failure)
  const Icon = replaceRecording ? FolderOpen : RotateCcw

  return (
    <section
      aria-label={t('Recording screenshots are missing')}
      className="rounded-md bg-foreground/[0.06] px-row py-2 text-sm"
    >
      <p className="text-foreground">
        {t('{{reason}} {{step}}', { reason: t(key, values), step: t('Everything else in the note works as usual.') })}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-auto basis-48 text-xs text-muted-foreground">
          {replaceRecording
            ? t('To add them, replace the recording in Source materials with a file that plays normally, then regenerate the note.')
            : t('To add them, regenerate the recording screenshots.')}
        </p>
        <Tooltip>
          <button
            type="button"
            onClick={replaceRecording ? onOpenMaterials : onRegenerate}
            className={controlButton}
          >
            <Icon aria-hidden="true" />
            {replaceRecording ? t('Open source materials') : t('Regenerate screenshots')}
          </button>
        </Tooltip>
      </div>
    </section>
  )
}
