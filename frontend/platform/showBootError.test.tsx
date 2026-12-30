import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { showBootError } from './showBootError'

describe('showBootError', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('renders a visible error page with a refresh action', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const target = document.createElement('div')
    document.body.appendChild(target)

    await act(async () => {
      showBootError(target, new Error('boot failed'))
    })

    expect(target.textContent).toContain('Something went wrong. Please refresh the page.')
    expect(target.querySelector('button')?.textContent).toBe('Refresh')
    expect(error).toHaveBeenCalledWith('Failed to start the Skiplec client', expect.any(Error))
    error.mockRestore()
  })
})
