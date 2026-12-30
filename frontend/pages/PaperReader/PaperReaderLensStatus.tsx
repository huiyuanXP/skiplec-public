import { AlertTriangle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { controlButton } from '@/components/ui/controls'

interface PaperReaderLensStatusProps {
  unsaved: boolean
  loadFailed: boolean
  otherUnsavedTitles: string[]
  onRetry: () => void
}

/** Shown only while the Lens workspace of the open paper is not in step with the server. */
export function PaperReaderLensStatus({
  unsaved,
  loadFailed,
  otherUnsavedTitles,
  onRetry,
}: PaperReaderLensStatusProps): JSX.Element | null {
  const { t } = useTranslation()
  if (!loadFailed && !unsaved && otherUnsavedTitles.length === 0) return null

  return (
    <div
      role="alert"
      data-testid="paper-reader-lens-status"
      className="flex items-center gap-2 border-b border-border bg-destructive/5 px-4 py-2 text-xs text-foreground"
    >
      <AlertTriangle className="size-4 shrink-0 text-destructive" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-0.5">
        {loadFailed && <p>{t('Your notes and highlights for this paper could not be loaded.')}</p>}
        {unsaved && (
          <p>
            {t(
              'Your latest notes and highlights could not be saved. They are kept while this tab stays open.',
            )}
          </p>
        )}
        {otherUnsavedTitles.length > 0 && (
          <p>{t('Notes and highlights not saved yet in: {{titles}}', { titles: otherUnsavedTitles.join(', ') })}</p>
        )}
      </div>
      <button type="button" onClick={onRetry} className={controlButton}>
        {t('Retry')}
      </button>
    </div>
  )
}
