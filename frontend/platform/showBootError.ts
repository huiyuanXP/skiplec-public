import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { AppErrorFallback } from '../components/AppErrorFallback'

/** Render the visible boot failure page when the client cannot start. */
export function showBootError(target: HTMLElement, error: unknown): void {
  console.error('Failed to start the Skiplec client', error)
  createRoot(target).render(createElement(AppErrorFallback))
}
