import { useEffect, useState } from 'react'
import { Link, useNavigate, useSearchParams, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, Loader2 } from 'lucide-react'
import { SignIn, SignUp, useAuth as useClerkAuth } from '@clerk/clerk-react'
import { useAuth } from '../../contexts/AuthContext'
import { ThemeLangControls } from './ThemeLangControls'
import { hosted } from '../../platform/routes'
import { SkipLecLogo } from '../../components/SkipLecLogo'
import { DEFAULT_SIGNED_IN_PATH, loginUrl, parseLoginRedirect } from '../../lib/loginRedirect'
import { cn } from '../../lib/utils'
import {
  controlButton,
  controlPrimaryButton,
  controlSegmentButton,
  controlSegmentTrack,
} from '../../components/ui/controls'

const CLERK_APPEARANCE = {
  light: {
    colorBackground: '#ffffff',
    colorText: '#212121',
    colorPrimary: '#212121',
    colorInputBackground: '#ffffff',
    colorInputText: '#212121',
  },
  dark: {
    colorBackground: '#23201c',
    colorText: '#f1ece4',
    colorPrimary: '#d4b28a',
    colorInputBackground: '#171411',
    colorInputText: '#f1ece4',
  },
} as const

function clerkAppearance(theme: keyof typeof CLERK_APPEARANCE) {
  return {
    variables: CLERK_APPEARANCE[theme],
    elements: {
      rootBox: 'w-full',
      card: 'rounded-lg shadow-none ring-1 ring-border bg-popover text-popover-foreground p-8',
      formButtonPrimary: 'rounded-md',
    },
  }
}

const IS_LOCAL_AUTH_MODE = import.meta.env.VITE_AUTH_MODE === 'local'

export interface LoginProps {
  initialMode?: 'signin' | 'signup'
}

export function Login({ initialMode }: LoginProps = {}): JSX.Element {
  if (IS_LOCAL_AUTH_MODE) {
    return <LocalLoginRedirect />
  }

  return <ClerkLogin initialMode={initialMode} />
}

function LocalLoginRedirect(): JSX.Element {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const redirect = parseLoginRedirect(searchParams.get('redirect'))
  const redirectTarget = redirect ?? DEFAULT_SIGNED_IN_PATH

  useEffect(() => {
    navigate(redirectTarget, { replace: true })
  }, [navigate, redirectTarget])

  return (
    <div className="min-h-screen bg-background flex items-center justify-center">
      <div className="size-10 rounded-md bg-foreground flex items-center justify-center">
        <span className="font-serif text-sm font-medium text-background">sl</span>
      </div>
    </div>
  )
}

function ClerkLogin({ initialMode }: LoginProps): JSX.Element {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const { user, isLoading, needsSetup } = useAuth()
  const { isSignedIn, isLoaded: clerkLoaded } = useClerkAuth()
  const redirect = parseLoginRedirect(searchParams.get('redirect'))
  const redirectTarget = redirect ?? DEFAULT_SIGNED_IN_PATH

  const modeParam = searchParams.get('mode')
  const isSignUp =
    modeParam === 'signup' || modeParam === 'sign-up' || location.pathname === '/sign-up' || initialMode === 'signup'
  const mode: 'signin' | 'signup' = isSignUp ? 'signup' : 'signin'
  const signInUrl = loginUrl(redirect)
  const signUpUrl = loginUrl(redirect, 'signup')

  const setAuthMode = (newMode: 'signin' | 'signup'): void => {
    if (location.pathname === '/sign-up') {
      navigate(newMode === 'signup' ? signUpUrl : signInUrl, { replace: true })
      return
    }

    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (newMode === 'signup') {
        next.set('mode', 'signup')
      } else {
        next.delete('mode')
      }
      return next
    })
  }

  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window === 'undefined') return 'light'
    const stored = localStorage.getItem('theme')
    if (stored === 'dark' || stored === 'light') return stored
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  })
  const [showLangMenu, setShowLangMenu] = useState(false)

  useEffect(() => {
    const root = document.documentElement
    if (theme === 'dark') {
      root.classList.add('dark')
    } else {
      root.classList.remove('dark')
    }
    localStorage.setItem('theme', theme)
  }, [theme])

  // Redirect if already authenticated or needs first-login setup
  useEffect(() => {
    if (!isLoading && (user || needsSetup)) {
      navigate(redirectTarget, { replace: true })
    }
  }, [isLoading, user, needsSetup, navigate, redirectTarget])

  const toggleTheme = (): void => {
    setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))
  }

  const handleLanguageChange = (lang: string): void => {
    i18n.changeLanguage(lang)
    setShowLangMenu(false)
  }

  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center bg-background px-6 py-12 font-sans">
      <Link to="/" className={cn(controlButton, 'absolute left-6 top-6')}>
        <ArrowLeft className="size-4" />
        <span>{t('Back to home')}</span>
      </Link>

      <ThemeLangControls
        theme={theme}
        showLangMenu={showLangMenu}
        onToggleTheme={toggleTheme}
        onToggleLangMenu={() => setShowLangMenu(!showLangMenu)}
        onCloseLangMenu={() => setShowLangMenu(false)}
        onLanguageChange={handleLanguageChange}
      />

      <div className="w-full max-w-sm">
        <div className="mb-block text-center">
          <Link to="/" className="inline-flex">
            <SkipLecLogo className="justify-center text-foreground" />
          </Link>
          <h1 className="sr-only">{mode === 'signup' ? t('login_create_account') : t('login_welcome_back')}</h1>
        </div>

        {clerkLoaded && isSignedIn && (isLoading || needsSetup || user) ? (
          <div role="status" aria-label={t('Loading...')} className="flex justify-center py-8">
            <Loader2 aria-hidden="true" className="size-6 animate-spin text-muted-foreground" />
          </div>
        ) : clerkLoaded && isSignedIn && !user && !isLoading ? (
          /* Clerk session is active but backend sync failed (e.g. backend down / 502).
             Show error instead of <SignIn> which would auto-redirect and cause an infinite loop. */
          <div className="space-y-row rounded-lg bg-popover p-8 text-center ring-1 ring-border">
            <p className="text-sm text-foreground">
              {t('You are signed in, but the server is temporarily unavailable.')}
            </p>
            <button onClick={() => window.location.reload()} className={cn(controlPrimaryButton, 'px-5')}>
              {t('Retry')}
            </button>
          </div>
        ) : (
          <div data-theme={theme} className="space-y-4">
            {/* Mode switch tabs */}
            <div className={controlSegmentTrack}>
              <button
                type="button"
                aria-pressed={mode === 'signin'}
                onClick={() => setAuthMode('signin')}
                className={cn(controlSegmentButton, 'flex-1')}
              >
                {t('Sign in')}
              </button>
              <button
                type="button"
                aria-pressed={mode === 'signup'}
                onClick={() => setAuthMode('signup')}
                className={cn(controlSegmentButton, 'flex-1')}
              >
                {t('Sign up')}
              </button>
            </div>

            {/* Social sign-in can turn into sign-up and back, and Clerk then follows the other flow's
                redirect, so both flows get the same target. */}
            {mode === 'signup' ? (
              <SignUp
                appearance={clerkAppearance(theme)}
                fallbackRedirectUrl={redirectTarget}
                signInFallbackRedirectUrl={redirectTarget}
                signInUrl={signInUrl}
              />
            ) : (
              <SignIn
                appearance={clerkAppearance(theme)}
                fallbackRedirectUrl={redirectTarget}
                signUpFallbackRedirectUrl={redirectTarget}
                signUpUrl={signUpUrl}
              />
            )}
          </div>
        )}

        {hosted && <hosted.LoginNotice />}
      </div>
    </div>
  )
}
