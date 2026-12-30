import { describe, expect, it } from 'vitest'
import { isAimingAtSubmenu } from './menuAim'

const submenu = { left: 200, top: 100, right: 400, bottom: 200 }

describe('isAimingAtSubmenu', () => {
  it('accepts a diagonal ray that reaches the near edge between the submenu corners', () => {
    expect(isAimingAtSubmenu({ x: 10, y: 110 }, { x: 30, y: 120 }, submenu)).toBe(true)
  })

  it('rejects movement away from the submenu or without a previous point', () => {
    expect(isAimingAtSubmenu(null, { x: 30, y: 120 }, submenu)).toBe(false)
    expect(isAimingAtSubmenu({ x: 30, y: 120 }, { x: 30, y: 120 }, submenu)).toBe(false)
    expect(isAimingAtSubmenu({ x: 30, y: 120 }, { x: 10, y: 120 }, submenu)).toBe(false)
  })

  it('rejects a ray that misses the vertical span of the submenu', () => {
    expect(isAimingAtSubmenu({ x: 10, y: 10 }, { x: 30, y: 10 }, submenu)).toBe(false)
    expect(isAimingAtSubmenu({ x: 10, y: 260 }, { x: 30, y: 280 }, submenu)).toBe(false)
  })

  it('widens both corners of the near edge by 8px', () => {
    const edge = { ...submenu, left: 30 }
    expect(isAimingAtSubmenu({ x: 10, y: 80 }, { x: 20, y: 86 }, edge)).toBe(true)
    expect(isAimingAtSubmenu({ x: 10, y: 80 }, { x: 20, y: 85 }, edge)).toBe(false)
    expect(isAimingAtSubmenu({ x: 10, y: 240 }, { x: 20, y: 224 }, edge)).toBe(true)
    expect(isAimingAtSubmenu({ x: 10, y: 240 }, { x: 20, y: 225 }, edge)).toBe(false)
  })

  it('uses the near edge when the submenu sits to the left', () => {
    const leftSubmenu = { left: 10, top: 100, right: 100, bottom: 200 }
    expect(isAimingAtSubmenu({ x: 200, y: 150 }, { x: 180, y: 150 }, leftSubmenu)).toBe(true)
    expect(isAimingAtSubmenu({ x: 200, y: 150 }, { x: 220, y: 150 }, leftSubmenu)).toBe(false)
  })
})
