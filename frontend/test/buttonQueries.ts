import { buildQueries, isInaccessible } from '@testing-library/react'
import { expect } from 'vitest'

function hasAccessibleName(element: HTMLElement, name: string | RegExp): boolean {
  try {
    expect(element).toHaveAccessibleName(name)
    return true
  } catch {
    return false
  }
}

/**
 * Button queries for large pages. `*ByRole('button', { name })` computes an
 * accessible name for every button, hundreds of ms per query in jsdom. These
 * narrow by `aria-label` or text first, then require the real accessible name
 * and visibility of each match, so a wrongly named button still fails the test.
 */
export function queryAllButtons(container: HTMLElement, name: string | RegExp): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('button:not([role]), [role="button"]')).filter(
    (button) => {
      const label = (button.getAttribute('aria-label') ?? button.textContent ?? '').replace(/\s+/g, ' ').trim()
      return (
        (typeof name === 'string' ? label === name : name.test(label)) &&
        hasAccessibleName(button, name) &&
        !isInaccessible(button)
      )
    },
  )
}

export const [queryButton, getAllButtons, getButton, findAllButtons, findButton] = buildQueries(
  queryAllButtons,
  (_container, name: string | RegExp) => `Found multiple buttons named ${name}`,
  (_container, name: string | RegExp) => `Unable to find a button named ${name}`,
)
