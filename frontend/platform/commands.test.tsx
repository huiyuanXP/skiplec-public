import { describe, expect, it } from 'vitest'
import { CORE_COMMANDS, commandForPath, navigationCommands } from './commands'

const ids = (entries: readonly { id: string }[]) => entries.map((entry) => entry.id)

describe('command catalog', () => {
  it('orders destinations from the largest scope to the smallest, whatever order they register in', () => {
    const shuffled = [...CORE_COMMANDS].reverse()
    expect(ids(navigationCommands(shuffled, 'start'))).toEqual(['courses', 'knowledge', 'html-notes', 'paper-reader'])
    expect(ids(navigationCommands(shuffled, 'end'))).toEqual(['setting'])
    expect(ids(navigationCommands(shuffled))).toEqual(['courses', 'knowledge', 'html-notes', 'paper-reader', 'setting'])
  })

  it('leaves room above courses for resource management', () => {
    expect(Math.min(...CORE_COMMANDS.map((entry) => entry.order))).toBeGreaterThan(0)
  })

  it('opens the notes workspace for the root path', () => {
    expect(commandForPath(CORE_COMMANDS, '/')?.id).toBe('html-notes')
    expect(commandForPath(CORE_COMMANDS, '/setting')?.id).toBe('setting')
  })
})
