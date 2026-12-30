import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useOnboarding } from './useOnboarding'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

describe('useOnboarding', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('does not schedule the generic tour while another guide owns the overlay', () => {
    const timeoutSpy = vi.spyOn(window, 'setTimeout')

    renderHook(() => useOnboarding(true))

    expect(timeoutSpy).not.toHaveBeenCalled()
  })

  it('keeps the normal delayed tour behavior when it is not disabled', () => {
    const timeoutSpy = vi.spyOn(window, 'setTimeout')

    const { unmount } = renderHook(() => useOnboarding(false))

    expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 800)
    unmount()
  })
})
