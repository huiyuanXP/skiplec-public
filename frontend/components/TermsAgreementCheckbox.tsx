import { useTranslation } from 'react-i18next'
import { hosted } from '../platform/routes'
import { cn } from '@/lib/utils'

interface TermsAgreementCheckboxProps {
  checked: boolean
  onChange: (checked: boolean) => void
  shake?: boolean
}

export function TermsAgreementCheckbox({ checked, onChange, shake }: TermsAgreementCheckboxProps) {
  const { t } = useTranslation()

  return (
    <label
      className={cn(
        'flex items-start gap-2 cursor-pointer rounded-lg px-2 py-1.5 -mx-2 transition-colors',
        shake && !checked && 'animate-shake bg-destructive/5',
      )}
    >
      <input
        type="checkbox"
        name="agreement"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className={cn('mt-0.5 size-4 shrink-0 accent-foreground', shake && !checked && 'ring-2 ring-destructive/40')}
      />
      <span className={cn('text-xs leading-relaxed', shake && !checked ? 'text-destructive' : 'text-muted-foreground')}>
        {hosted ? <hosted.Agreement /> : t('terms_agree_local')}
      </span>
    </label>
  )
}
