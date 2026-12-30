import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '../../lib/providerErrors'
import { ApiError, apiService, type SourceChangeState } from '../../services/api'
import { clientErrorMessage } from '../../lib/describeApiError'
import { captureError } from '../../lib/errors'
import { useWorkspaceNavigation } from '@/contexts/WorkspaceExitContext'
import { controlButton, controlQuietButton } from '@/components/ui/controls'

interface SourceChangeBannerProps {
  taskId: string | null
}

/** Persisted prompt shown on a note whose source materials were replaced or deleted. */
export function SourceChangeBanner({ taskId }: SourceChangeBannerProps): JSX.Element | null {
  const { t } = useTranslation()
  const { navigate } = useWorkspaceNavigation()
  const [state, setState] = useState<SourceChangeState | null>(null)
  const [dismissing, setDismissing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestRef = useRef(0)

  useEffect(() => {
    const requestId = ++requestRef.current
    setState(null)
    setDismissing(false)
    setError(null)
    if (!taskId) return
    apiService
      .getSourceChange(taskId)
      .then((result) => {
        if (requestId === requestRef.current) setState(result)
      })
      .catch((loadError: unknown) => {
        if (requestId !== requestRef.current) return
        if (loadError instanceof ApiError && loadError.statusCode === 404) return
        captureError(loadError, 'source-change-load')
      })
    return () => {
      requestRef.current += 1
    }
  }, [taskId])

  const dismiss = useCallback(async () => {
    if (!taskId || dismissing) return
    const requestId = requestRef.current
    setDismissing(true)
    setError(null)
    try {
      await apiService.dismissSourceChange(taskId)
      if (requestId === requestRef.current) setState({ changed: false, kinds: [], changed_at: null })
    } catch (dismissError) {
      if (requestId !== requestRef.current) return
      setError(clientErrorMessage(dismissError) ?? captureError(dismissError, 'source-change-dismiss'))
    } finally {
      if (requestId === requestRef.current) setDismissing(false)
    }
  }, [dismissing, taskId])

  if (!taskId || !state?.changed) return null

  const regenerate = () => {
    const changed = state.kinds.map(encodeURIComponent).join(',')
    navigate(`/notes/${encodeURIComponent(taskId)}/regenerate?changed=${changed}`)
  }

  return (
    <section
      aria-label={t('Source materials changed')}
      className="shrink-0 bg-foreground/[0.06] px-2 py-2 text-sm lg:px-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-auto basis-48 text-foreground">{t('Source materials changed. Regenerate the note?')}</span>
        <div className="flex items-center gap-tight">
          <button type="button" className={controlQuietButton} disabled={dismissing} onClick={() => void dismiss()}>
            {t("Don't regenerate")}
          </button>
          <button type="button" className={controlButton} onClick={regenerate}>
            {t('Regenerate')}
          </button>
        </div>
      </div>
      {error && (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {explainError(error, t)}
        </p>
      )}
    </section>
  )
}
