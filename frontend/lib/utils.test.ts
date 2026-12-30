import { expect, it } from 'vitest'
import { cn } from './utils'

it.each(['tight', 'row', 'block', 'section'])('merges %s spacing with numeric utilities in either order', (name) => {
  expect(cn(`gap-${name}`, 'gap-4')).toBe('gap-4')
  expect(cn('py-4', `py-${name}`)).toBe(`py-${name}`)
})
