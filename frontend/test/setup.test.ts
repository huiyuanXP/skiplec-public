import { describe, expect, it, vi } from 'vitest'

describe('test console filtering', () => {
  it('suppresses React act warnings without hiding other console errors', () => {
    const consoleWithStderr = console as typeof console & {
      _stderr?: { write: (chunk: string | Uint8Array) => boolean }
    }
    const stderrWrite = vi.spyOn(consoleWithStderr._stderr ?? process.stderr, 'write').mockImplementation(() => true)

    console.error('Warning: An update to ChatInterface inside a test was not wrapped in act(...).')
    console.error('A real console error')

    const output = stderrWrite.mock.calls.map((call) => String(call[0])).join('')
    expect(output).not.toContain('not wrapped in act')
    expect(output).toContain('A real console error')

    stderrWrite.mockRestore()
  })
})
