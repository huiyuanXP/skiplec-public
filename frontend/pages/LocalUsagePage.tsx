import type { ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ArrowLeft } from 'lucide-react'
import { controlIconButton, pageFrame, pageTitle } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { LocalUsage } from './TokenUsage'

/** Title row with the way back to the route that opened the page. */
export function UsagePageHeader({ title, aside }: { title: string; aside: ReactNode }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const location = useLocation()

  const handleGoBack = () => {
    const from = (location.state as { from?: unknown } | null)?.from
    if (typeof from === 'string' && from.startsWith('/') && from !== '/tokens') {
      navigate(from)
      return
    }
    if (window.history.length > 1) {
      navigate(-1)
      return
    }
    navigate('/paper-reader')
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-row">
      <div className="flex items-center gap-row">
        <Tooltip>
          <button type="button" onClick={handleGoBack} className={controlIconButton} aria-label={t('Go Back')}>
            <ArrowLeft className="size-5" aria-hidden="true" />
          </button>
        </Tooltip>
        <h1 className={pageTitle}>{title}</h1>
      </div>
      {aside}
    </div>
  )
}

export function LocalUsagePage() {
  const { t } = useTranslation()
  return (
    <div className={pageFrame}>
      <LocalUsage header={(note) => <UsagePageHeader title={t('token_usage_page_title')} aside={note} />} />
    </div>
  )
}
