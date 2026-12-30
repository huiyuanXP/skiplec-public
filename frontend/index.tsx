import { initPostHog, createPostHogSentryIntegration } from './lib/posthog'
import { initSentry } from './lib/sentry'
const shareEntry = document.documentElement.hasAttribute('data-share-entry')
const posthog = shareEntry ? null : initPostHog()
if (!shareEntry) initSentry(posthog ? createPostHogSentryIntegration() : null)

import './styles/fontFaces.css'
import './index.css'
import { i18nReady } from './i18n'
import { bootClient } from './platform/boot'
import { showBootError } from './platform/showBootError'
import { apiService } from './services/api'

const CLERK_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string
const IS_DEVELOPER_MODE = import.meta.env.VITE_DEVELOPER_MODE === 'true'
const IS_LOCAL_AUTH_MODE = import.meta.env.VITE_AUTH_MODE === 'local'

if (!CLERK_KEY && !IS_DEVELOPER_MODE && !IS_LOCAL_AUTH_MODE) throw new Error('Missing VITE_CLERK_PUBLISHABLE_KEY')

// Start Aurora resume alongside the public page and Clerk, never on a timer.
if (!IS_LOCAL_AUTH_MODE && !IS_DEVELOPER_MODE && ['/', '/login', '/sign-up'].includes(window.location.pathname)) {
  void apiService.warmDatabase().catch(() => undefined)
}

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Missing root element')

void i18nReady
  .then(() => bootClient(rootElement, { posthog }))
  .catch((error) => showBootError(rootElement, error))
