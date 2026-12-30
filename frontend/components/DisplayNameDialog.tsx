import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import { explainError } from '@/lib/providerErrors'
import { useAuth } from '../contexts/AuthContext'
import { captureError } from '../lib/errors'
import { controlField, controlPrimaryButton } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import { TermsAgreementCheckbox } from './TermsAgreementCheckbox'

/**
 * Modal dialog shown on first Clerk login when the user
 * hasn't chosen a display name yet (needsSetup = true).
 * Cannot be dismissed without entering a name.
 */
export function DisplayNameDialog() {
  const { t } = useTranslation()
  const { needsSetup, submitDisplayName } = useAuth()
  const [name, setName] = useState('')
  const [termsAccepted, setTermsAccepted] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!needsSetup) return null

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const trimmed = name.trim()
    if (!trimmed || !termsAccepted) return

    setLoading(true)
    setError(null)
    try {
      await submitDisplayName(trimmed)
    } catch (err) {
      setError(captureError(err, 'auth-display-name-setup'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      {/* Backdrop -- cannot be dismissed */}
      <div className="fixed inset-0 z-50 bg-black/50" />

      {/* Dialog */}
      <div className="fixed left-1/2 top-1/2 z-50 w-full max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-lg bg-popover p-8 shadow-lg ring-1 ring-border">
        <h2 className="font-serif text-xl font-medium text-foreground">{t('Choose your display name')}</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {t('This is how other users will see you. You can change it later.')}
        </p>

        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          <input
            {...contentLabel(name)}
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Alice"
            maxLength={64}
            autoFocus
            className={cn(controlField, 'h-9')}
          />

          <TermsAgreementCheckbox checked={termsAccepted} onChange={setTermsAccepted} />

          {error && (
            <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive ring-1 ring-destructive/20">
              {explainError(error, t)}
            </div>
          )}

          <button
            type="submit"
            disabled={loading || !name.trim() || !termsAccepted}
            className={cn(controlPrimaryButton, 'h-9 w-full')}
          >
            {loading ? (
              <span className="flex items-center justify-center gap-1">
                <span className="size-1.5 rounded-full bg-current animate-bounce [animation-delay:-0.3s]" />
                <span className="size-1.5 rounded-full bg-current animate-bounce [animation-delay:-0.15s]" />
                <span className="size-1.5 rounded-full bg-current animate-bounce" />
              </span>
            ) : (
              t('Continue')
            )}
          </button>
        </form>
      </div>
    </>
  )
}
