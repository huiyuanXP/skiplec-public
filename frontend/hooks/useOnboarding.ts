import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { DriveStep } from 'driver.js'
import { IS_LOCAL_AUTH_MODE } from '../contexts/AuthContext'

const STORAGE_KEY = 'onboarding_completed'
const MOBILE_BREAKPOINT = 1024

export function useOnboarding(disabled = false) {
  const { t } = useTranslation()
  const driverRef = useRef<ReturnType<(typeof import('driver.js'))['driver']> | null>(null)

  const startOnboarding = useCallback(async () => {
    const [{ driver }] = await Promise.all([
      import('driver.js'),
      import('driver.js/dist/driver.css'),
      import('../styles/onboarding.css'),
    ])

    const isMobile = window.innerWidth < MOBILE_BREAKPOINT

    const desktopSteps: DriveStep[] = [
      {
        popover: {
          title: t('onboarding_welcome_title'),
          description: t('onboarding_welcome_desc'),
        },
      },
      {
        element: '[data-onboarding="sidebar"]',
        popover: {
          title: t('onboarding_sidebar_title'),
          description: t('onboarding_sidebar_desc'),
        },
      },
      {
        element: '[data-onboarding="new-note"]',
        popover: {
          title: t('onboarding_new_note_title'),
          description: t('onboarding_new_note_desc'),
        },
      },
      {
        element: '[data-onboarding="note-panel"]',
        popover: {
          title: t('onboarding_note_panel_title'),
          description: t('onboarding_note_panel_desc'),
        },
      },
      {
        element: '[data-onboarding="chat-panel"]',
        popover: {
          title: t('onboarding_chat_title'),
          description: t('onboarding_chat_desc'),
        },
      },
    ]
    // Only the hosted edition has a balance to point at.
    if (!IS_LOCAL_AUTH_MODE) {
      desktopSteps.push({
        element: '[data-onboarding="header-tokens"]',
        popover: {
          title: t('onboarding_tokens_title'),
          description: t('onboarding_tokens_desc'),
        },
      })
    }

    const mobileSteps: DriveStep[] = [
      {
        popover: {
          title: t('onboarding_welcome_title'),
          description: t('onboarding_welcome_desc'),
        },
      },
      {
        element: '[data-onboarding="note-panel"]',
        popover: {
          title: t('onboarding_note_panel_title'),
          description: t('onboarding_note_panel_desc'),
        },
      },
      {
        element: '[data-onboarding="mobile-sidebar"]',
        popover: {
          title: t('onboarding_sidebar_title'),
          description: t('onboarding_mobile_sidebar_desc'),
        },
      },
      {
        element: '[data-onboarding="mobile-chat"]',
        popover: {
          title: t('onboarding_chat_title'),
          description: t('onboarding_mobile_chat_desc'),
        },
      },
    ]

    const driverInstance = driver({
      popoverClass: 'veil-onboarding-popover',
      stagePadding: 8,
      stageRadius: 8,
      showProgress: true,
      progressText: '{{current}} / {{total}}',
      nextBtnText: t('Next') || 'Next',
      prevBtnText: t('Back') || 'Back',
      doneBtnText: t('Done') || 'Done',
      onDestroyStarted: () => {
        localStorage.setItem(STORAGE_KEY, 'true')
        driverInstance.destroy()
      },
      steps: isMobile ? mobileSteps : desktopSteps,
    })

    driverRef.current = driverInstance
    driverInstance.drive()
  }, [t])

  useEffect(() => {
    if (disabled || localStorage.getItem(STORAGE_KEY) === 'true') return

    const timer = setTimeout(() => {
      startOnboarding()
    }, 800)

    return () => {
      clearTimeout(timer)
      if (driverRef.current) {
        driverRef.current.destroy()
      }
    }
  }, [disabled, startOnboarding])

  return { startOnboarding }
}
