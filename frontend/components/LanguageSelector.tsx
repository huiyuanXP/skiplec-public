import { useTranslation } from 'react-i18next'
import { LanguagesIcon } from 'lucide-react'
import { controlButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'

export function LanguageSelector(): JSX.Element {
  const { t, i18n } = useTranslation()

  const currentLang = (i18n.resolvedLanguage || i18n.language || 'en').toLowerCase()
  const isEnglish = currentLang === 'en' || currentLang.startsWith('en-')

  function toggleLanguage(): void {
    i18n.changeLanguage(isEnglish ? 'zh' : 'en')
  }

  const label = isEnglish ? t('Switch to Chinese') : t('Switch to English')

  return (
    <Tooltip>
      <button
        onClick={toggleLanguage}
        className={cn(controlButton, 'h-9 px-3')}
        aria-label={label}
      >
        <LanguagesIcon />
        <span className="text-sm font-medium">{isEnglish ? 'EN' : '中'}</span>
      </button>
    </Tooltip>
  )
}
