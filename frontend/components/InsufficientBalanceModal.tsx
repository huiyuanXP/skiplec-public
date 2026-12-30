import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { controlButton, controlIconButton, controlPrimaryButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'

export interface InsufficientBalanceDetails {
  required: number
  current: number
  action_type: string
}

interface InsufficientBalanceModalProps {
  isOpen: boolean
  onClose: () => void
  details?: InsufficientBalanceDetails
}

export function InsufficientBalanceModal({ isOpen, onClose, details }: InsufficientBalanceModalProps) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()

  if (!isOpen) {
    return null
  }

  const handleGetTokens = () => {
    navigate('/tokens')
    onClose()
  }

  const handleOverlayClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) {
      onClose()
    }
  }

  return (
    <div role="presentation"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      data-testid="modal-overlay"
      onClick={handleOverlayClick}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="insufficient-balance-title"
        className="relative mx-4 w-full max-w-md rounded-lg bg-popover p-6 shadow-lg ring-1 ring-border"
      >
        <Tooltip>
          <button
            type="button"
            onClick={onClose}
            className={cn(controlIconButton, 'absolute right-4 top-4')}
            aria-label={t('Close')}
          >
            <X aria-hidden="true" />
          </button>
        </Tooltip>

        <h2 id="insufficient-balance-title" className="mb-4 font-serif text-lg font-medium text-foreground">
          {t('Insufficient Balance')}
        </h2>

        <p className="mb-4 text-sm text-muted-foreground">{t('insufficient_balance_beta_desc')}</p>

        {details && (
          <div className="mb-6 rounded-lg bg-card p-4 ring-1 ring-border">
            <div className="mb-2">
              <span className="text-sm font-medium text-foreground">{t('Token Details')}</span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-sm">
              <div className="text-muted-foreground">{t('Required:', { nsSeparator: false })}</div>
              <div className="font-medium text-foreground">
                {t('{{amount}} tokens', { amount: details.required.toLocaleString(i18n.language) })}
              </div>
              <div className="text-muted-foreground">{t('Current:', { nsSeparator: false })}</div>
              <div className="font-medium text-foreground">
                {t('{{amount}} tokens', { amount: details.current.toLocaleString(i18n.language) })}
              </div>
            </div>
          </div>
        )}

        <div className="flex gap-3">
          <button type="button" onClick={onClose} className={cn(controlButton, 'flex-1')}>
            {t('Cancel')}
          </button>
          <button type="button" onClick={handleGetTokens} className={cn(controlPrimaryButton, 'flex-1')}>
            {t('insufficient_balance_get_tokens')}
          </button>
        </div>
      </div>
    </div>
  )
}
