import { useTranslation } from 'react-i18next'
import { controlButton } from '../../components/ui/controls'

interface ThemeLangControlsProps {
  theme: 'light' | 'dark'
  showLangMenu: boolean
  onToggleTheme: () => void
  onToggleLangMenu: () => void
  onCloseLangMenu: () => void
  onLanguageChange: (lang: string) => void
}

export function ThemeLangControls({ theme, onToggleTheme, onLanguageChange }: ThemeLangControlsProps): JSX.Element {
  const { t, i18n } = useTranslation()

  const currentLang = (i18n.resolvedLanguage || i18n.language || 'en').toLowerCase()
  const isEnglish = currentLang === 'en' || currentLang.startsWith('en-')

  return (
    <div className="absolute right-6 top-6 z-10 flex gap-2">
      <button type="button" onClick={onToggleTheme} className={controlButton}>
        {theme === 'dark' ? t('Light') : t('Dark')}
      </button>

      <button type="button" onClick={() => onLanguageChange(isEnglish ? 'zh' : 'en')} className={controlButton}>
        {isEnglish ? '\u4E2D\u6587' : 'EN'}
      </button>
    </div>
  )
}
